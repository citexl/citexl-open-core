import { z } from "zod";
import { defineRoute } from "../core/registry.js";
import { ApiError, unavailable, conflict, badRequest } from "../core/errors.js";
import { getOrgCap, totalSpend } from "../core/usage.js";
import { billingConfig, isExempt, isLowCredit, periodBounds, periodKey, validateTopup, listPlanCatalog, resolveSubscriptionPlan } from "../billing/pricing.js";
import { ensureCustomer, ensureMonthlyGrant, reconcileUsage, creditBalance, freeCreditRemaining, getPlan, listInvoices, usageByDay, updateCustomer } from "../billing/credits.js";
import { stripeConfigured, createCustomer, createCheckoutSession, createSubscriptionCheckoutSession, createPortalSession } from "../billing/stripe.js";
import { requireAction } from "../billing/org.js";
import { appUrl } from "../billing/emails.js";
import { query, one } from "../../db/index.js";

/**
 * Billing routes (org-scoped; owner and admin read, only the owner starts a payment):
 *   GET  /billing/summary    get_billing_summary
 *   GET  /billing/usage      get_billing_usage      ?days=30
 *   GET  /billing/invoices   list_invoices
 *   POST /billing/checkout   create_checkout       {amount_usd, return_path?} -> {url}
 *   POST /billing/portal     create_billing_portal -> {url}
 * The Stripe webhook is not here: it needs the raw body, see billing/webhook-router.js (mounted in server.js).
 * With BILLING_ENABLED off, summary and usage still answer (enabled:false) and checkout and portal return 501 billing_disabled.
 */

const billingActive = (ctx, cfg = billingConfig()) => cfg.enabled && !isExempt(ctx.orgId, cfg);

const disabled = () => unavailable("billing_disabled", "Billing is not switched on for this server.");

/** Maps an adapter result to data, or throws a typed error. */
function stripeData(result) {
  if (result.status === "ok") return result.data;
  if (result.status === "not_configured") throw unavailable("not_configured", "Payments are not set up on this server yet (Stripe is not configured).", { requires: result.requires });
  throw new ApiError(502, "stripe_error", result.error || "Stripe could not complete the request.", { code: result.code });
}

const safePath = (p) => (typeof p === "string" && /^\/(?!\/)[A-Za-z0-9\-._~/]*$/.test(p) ? p : "/app/billing");

defineRoute({
  path: "/billing/summary",
  tool: "get_billing_summary",
  group: "Billing",
  summary: "Credit balance, free credit left this month, plan, period and standing. enabled is false when billing is off (balances are then null).",
  entity: "billing",
  input: z.object({}),
  async handler(ctx) {
    await requireAction(ctx, "billing.read");
    const cfg = billingConfig();
    const cap = await getOrgCap(ctx.orgId);
    const topup = { configured: stripeConfigured(), min_usd: cfg.minTopupUsd, max_usd: cfg.maxTopupUsd };
    const pricing = { markup_pct: cfg.markupPct, free_credit_usd: cfg.freeCreditUsd, low_credit_usd: cfg.lowCreditUsd };
    if (!billingActive(ctx, cfg)) {
      return { enabled: false, plan: null, credit_balance_usd: null, free_credit_remaining_usd: null, period: periodBounds(), monthly_cap_usd: cap, status: "disabled", low_credit: false, spent_this_period_usd: null, pricing, topup, portal_available: false, cancel_at_period_end: false };
    }
    await ensureCustomer(ctx.orgId);
    await ensureMonthlyGrant(ctx.orgId, { cfg });
    await reconcileUsage(ctx.orgId, { cfg });
    const customer = await one("SELECT * FROM customers WHERE org_id = $1", [ctx.orgId]);
    const plan = await getPlan(customer.plan_id);
    const [balance, free, spent] = await Promise.all([creditBalance(ctx.orgId), freeCreditRemaining(ctx.orgId), totalSpend(ctx.orgId)]);
    return {
      enabled: true,
      plan: plan && { id: plan.id, name: plan.name, description: plan.description, monthly_price_usd: Number(plan.monthly_price_usd || 0), yearly_price_usd: Number(plan.yearly_price_usd || 0), limits: plan.limits || {} },
      credit_balance_usd: balance,
      free_credit_remaining_usd: free,
      period: periodBounds(periodKey()),
      monthly_cap_usd: cap,
      status: customer.status,
      low_credit: isLowCredit(balance, cfg),
      spent_this_period_usd: Math.round(spent * 1e6) / 1e6,
      pricing,
      topup,
      portal_available: Boolean(customer.provider_customer_id),
      cancel_at_period_end: customer.cancel_at_period_end,
    };
  },
});

defineRoute({
  path: "/billing/plans",
  tool: "list_plans",
  group: "Billing",
  summary: "Available CiteXL subscription plans, monthly and yearly prices, and included limits.",
  entity: "billing",
  input: z.object({}),
  async handler(ctx) {
    await requireAction(ctx, "billing.read");
    const dbPlans = await query("SELECT id, name, description, monthly_price_usd, yearly_price_usd, monthly_free_credit_usd, monthly_cap_usd, limits FROM plans WHERE active = true ORDER BY sort_order, id").catch(() => []);
    const catalog = listPlanCatalog();
    const byId = new Map(dbPlans.map((r) => [r.id, r]));
    const plans = catalog.map((c) => {
      const db = byId.get(c.id);
      return {
        id: c.id,
        name: db?.name || c.name,
        description: db?.description || c.description,
        monthly_price_usd: Number(db?.monthly_price_usd || 0) > 0 ? Number(db.monthly_price_usd) : c.monthly_price_usd,
        yearly_price_usd: Number(db?.yearly_price_usd || 0) > 0 ? Number(db.yearly_price_usd) : c.yearly_price_usd,
        monthly_free_credit_usd: db?.monthly_free_credit_usd != null ? Number(db.monthly_free_credit_usd) : c.monthly_free_credit_usd,
        monthly_cap_usd: db?.monthly_cap_usd != null ? Number(db.monthly_cap_usd) : c.monthly_cap_usd,
        limits: db?.limits && Object.keys(db.limits).length ? db.limits : c.limits,
      };
    });
    return { configured: stripeConfigured(), plans };
  },
});

defineRoute({
  path: "/billing/usage",
  tool: "get_billing_usage",
  group: "Billing",
  summary: "Spend per day and connector for the last N days: the vendor's cost and what was billed (estimate:true when billing is off).",
  entity: "billing",
  input: z.object({ days: z.coerce.number().int().min(1).max(366).default(30) }),
  async handler(ctx, { days }) {
    await requireAction(ctx, "billing.read");
    const cfg = billingConfig();
    const out = await usageByDay(ctx.orgId, days, { ...cfg, enabled: billingActive(ctx, cfg) });
    const totals = out.rows.reduce((t, r) => ({ vendor_cost_usd: t.vendor_cost_usd + r.vendor_cost_usd, billed_usd: t.billed_usd + r.billed_usd }), { vendor_cost_usd: 0, billed_usd: 0 });
    return { ...out, totals: { vendor_cost_usd: Math.round(totals.vendor_cost_usd * 1e6) / 1e6, billed_usd: Math.round(totals.billed_usd * 1e6) / 1e6 } };
  },
});

defineRoute({
  path: "/billing/invoices",
  tool: "list_invoices",
  group: "Billing",
  summary: "Invoices and receipts for credit top-ups, newest first, with links to the hosted invoice and the PDF.",
  entity: "billing",
  input: z.object({}),
  async handler(ctx) {
    await requireAction(ctx, "billing.read");
    return { invoices: await listInvoices(ctx.orgId) };
  },
});

defineRoute({
  method: "post",
  path: "/billing/checkout",
  tool: "create_checkout",
  group: "Billing",
  summary: "Start a payment that adds credit: returns the Stripe Checkout url to open. Owner only. Credit arrives when Stripe confirms the payment (webhook).",
  entity: "billing",
  input: z.object({ amount_usd: z.coerce.number(), return_path: z.string().max(200).optional() }),
  async handler(ctx, { amount_usd, return_path }) {
    const who = await requireAction(ctx, "billing.pay");
    const cfg = billingConfig();
    if (!billingActive(ctx, cfg)) throw disabled();
    const check = validateTopup(amount_usd, cfg);
    if (!check.ok) throw badRequest(check.error);
    if (!stripeConfigured()) stripeData({ status: "not_configured", requires: ["STRIPE_SECRET_KEY"] });

    let customer = await ensureCustomer(ctx.orgId);
    const user = who.userId ? await one("SELECT email, name FROM users WHERE id = $1", [who.userId]) : null;
    if (!customer.provider_customer_id) {
      const created = stripeData(await createCustomer({ orgId: ctx.orgId, email: user?.email, name: ctx.orgName || undefined }));
      customer = await updateCustomer(ctx.orgId, { provider_customer_id: created.id, billing_email: user?.email });
    }
    const path = safePath(return_path);
    const sep = path.includes("?") ? "&" : "?";
    const session = stripeData(
      await createCheckoutSession({
        orgId: ctx.orgId, customerId: customer.provider_customer_id, amountUsd: check.amount,
        successUrl: appUrl(`${path}${sep}checkout=success`), cancelUrl: appUrl(`${path}${sep}checkout=cancelled`),
      })
    );
    await ctx.audit({ action: "billing.checkout_started", entityType: "billing", entityId: session.id, after: { amount_usd: check.amount } });
    return { url: session.url };
  },
});

defineRoute({
  method: "post",
  path: "/billing/subscribe",
  tool: "create_subscription_checkout",
  group: "Billing",
  summary: "Start a Stripe subscription Checkout for a CiteXL plan (starter, growth or scale, monthly or yearly). Owner only.",
  entity: "billing",
  input: z.object({
    plan_id: z.enum(["starter", "growth", "scale"]),
    interval: z.enum(["month", "year"]).default("month"),
    return_path: z.string().max(200).optional(),
  }),
  async handler(ctx, { plan_id, interval, return_path }) {
    const who = await requireAction(ctx, "billing.pay");
    const cfg = billingConfig();
    if (!billingActive(ctx, cfg)) throw disabled();
    const resolved = resolveSubscriptionPlan(plan_id, interval);
    if (!resolved.ok) throw badRequest(resolved.error);
    if (!stripeConfigured()) stripeData({ status: "not_configured", requires: ["STRIPE_SECRET_KEY"] });

    let customer = await ensureCustomer(ctx.orgId);
    const user = who.userId ? await one("SELECT email, name FROM users WHERE id = $1", [who.userId]) : null;
    if (!customer.provider_customer_id) {
      const created = stripeData(await createCustomer({ orgId: ctx.orgId, email: user?.email, name: ctx.orgName || undefined }));
      customer = await updateCustomer(ctx.orgId, { provider_customer_id: created.id, billing_email: user?.email });
    }
    const path = safePath(return_path);
    const sep = path.includes("?") ? "&" : "?";
    const session = stripeData(
      await createSubscriptionCheckoutSession({
        orgId: ctx.orgId,
        customerId: customer.provider_customer_id,
        email: user?.email,
        planId: resolved.plan.id,
        planName: resolved.plan.name,
        interval: resolved.interval,
        unitAmountCents: resolved.unitAmountCents,
        priceId: resolved.priceId,
        successUrl: appUrl(`${path}${sep}checkout=success&plan=${resolved.plan.id}`),
        cancelUrl: appUrl(`${path}${sep}checkout=cancelled`),
      })
    );
    await ctx.audit({ action: "billing.subscription_checkout_started", entityType: "billing", entityId: session.id, after: { plan_id: resolved.plan.id, interval: resolved.interval } });
    return { url: session.url };
  },
});

defineRoute({
  method: "post",
  path: "/billing/portal",
  tool: "create_billing_portal",
  group: "Billing",
  summary: "Open the Stripe customer portal (payment methods, receipts): returns the url. Owner only; needs at least one payment made.",
  entity: "billing",
  input: z.object({ return_path: z.string().max(200).optional() }),
  async handler(ctx, { return_path }) {
    await requireAction(ctx, "billing.pay");
    if (!billingActive(ctx)) throw disabled();
    if (!stripeConfigured()) stripeData({ status: "not_configured", requires: ["STRIPE_SECRET_KEY"] });
    const customer = await one("SELECT provider_customer_id FROM customers WHERE org_id = $1", [ctx.orgId]);
    if (!customer?.provider_customer_id) throw conflict("There is no billing account yet. It is created with your first payment.", { code: "no_billing_account" });
    const session = stripeData(await createPortalSession({ customerId: customer.provider_customer_id, returnUrl: appUrl(safePath(return_path)) }));
    await ctx.audit({ action: "billing.portal_opened", entityType: "billing", after: {} });
    return { url: session.url };
  },
});

