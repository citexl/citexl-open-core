import { z } from "zod";
import { defineRoute } from "../core/registry.js";
import { ApiError, unavailable, conflict, badRequest } from "../core/errors.js";
import { getOrgCap, totalSpend } from "../core/usage.js";
import { billingConfig, isLowCredit, periodBounds, periodKey, validateTopup, listPlanCatalog, resolveSubscriptionPlan } from "../billing/pricing.js";
import { ensureCustomer, ensureMonthlyGrant, reconcileUsage, creditBalance, freeCreditRemaining, getPlan, listInvoices, usageByDay, updateCustomer } from "../billing/credits.js";
import { stripeConfigured, createCustomer, createCheckoutSession, createSubscriptionCheckoutSession, createPortalSession } from "../billing/stripe.js";
import { requireAction } from "../billing/org.js";
import { appUrl, invoiceRecipients } from "../billing/emails.js";
import { autoReloadView, reloadedThisMonth, saveAutoReload } from "../billing/auto-reload.js";
import { getEntitlements } from "../billing/entitlements.js";
import { listPlans, resolvePlanForCheckout, validateCoupon, describeCoupon, offersFor } from "../billing/plans-db.js";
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

import { orgIsExempt } from "../billing/exempt.js";
const billingActive = async (ctx, cfg = billingConfig()) => cfg.enabled && !(await orgIsExempt(ctx.orgId, cfg));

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
    if (!(await billingActive(ctx, cfg))) {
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
      entitlements: await getEntitlements(ctx.orgId),
    };
  },
});

defineRoute({
  path: "/billing/entitlements",
  tool: "get_entitlements",
  group: "Billing",
  summary: "What the organisation's plan allows and how much is used: websites, people, tracked keywords, AI answers and email lookups, with a limit of null where the plan does not limit it. enforced is false while billing is off. Readable by every member, so the app can disable what the plan does not allow.",
  entity: "billing",
  input: z.object({}),
  async handler(ctx) {
    const e = await getEntitlements(ctx.orgId);
    return { ...e, can_manage_billing: Boolean(await requireAction(ctx, "billing.pay").then(() => true).catch(() => false)) };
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
    // The plans an admin has made visible, as they are edited in the admin pages (price, trial, badge, features, limits).
    // Free and pay as you go are not for sale here: they are where an organisation starts or tops up.
    const plans = (await listPlans({ publicOnly: true })).filter((p) => !["free", "payg"].includes(p.id)).map((p) => ({
      id: p.id, name: p.name, description: p.description, monthly_price_usd: p.monthly_price_usd, yearly_price_usd: p.yearly_price_usd,
      monthly_free_credit_usd: p.monthly_free_credit_usd, monthly_cap_usd: p.monthly_cap_usd, limits: p.limits, trial_days: p.trial_days,
      badge: p.badge, features: p.features, contact_sales: p.contact_sales, cta_href: p.cta_href, sort_order: p.sort_order,
    }));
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
    const out = await usageByDay(ctx.orgId, days, { ...cfg, enabled: await billingActive(ctx, cfg) });
    const totals = out.rows.reduce((t, r) => ({ vendor_cost_usd: t.vendor_cost_usd + r.vendor_cost_usd, billed_usd: t.billed_usd + r.billed_usd }), { vendor_cost_usd: 0, billed_usd: 0 });
    return { ...out, totals: { vendor_cost_usd: Math.round(totals.vendor_cost_usd * 1e6) / 1e6, billed_usd: Math.round(totals.billed_usd * 1e6) / 1e6 } };
  },
});

defineRoute({
  path: "/billing/settings",
  tool: "get_billing_settings",
  group: "Billing",
  summary: "Automatic top-up (when it tops up, by how much, the monthly limit, what it has spent this month) and invoice emails (on or off, one extra address). Owners and admins read it.",
  entity: "billing",
  input: z.object({}),
  async handler(ctx) {
    await requireAction(ctx, "billing.read");
    await ensureCustomer(ctx.orgId);
    const c = await one("SELECT * FROM customers WHERE org_id = $1", [ctx.orgId]);
    const paid = Boolean(c?.provider_subscription_id) && ["active", "past_due"].includes(c?.status);
    return {
      auto_reload: { ...autoReloadView(c, await reloadedThisMonth(ctx.orgId)), available: paid },
      invoice_emails: { enabled: c?.invoice_emails_enabled !== false, extra_email: c?.invoice_email_extra || "", recipients: await invoiceRecipients(ctx.orgId) },
    };
  },
});

defineRoute({
  method: "post",
  path: "/billing/settings",
  tool: "update_billing_settings",
  group: "Billing",
  summary: "Change automatic top-up and invoice emails. Owner only. Auto-reload charges the card on the paid plan when the balance falls below the chosen level, up to a monthly limit.",
  entity: "billing",
  input: z.object({
    auto_reload: z.object({
      enabled: z.boolean().optional(),
      below_usd: z.coerce.number().optional(),
      amount_usd: z.coerce.number().optional(),
      monthly_cap_usd: z.coerce.number().optional(),
    }).optional(),
    invoice_emails: z.object({ enabled: z.boolean().optional(), extra_email: z.string().max(200).optional() }).optional(),
  }),
  async handler(ctx, { auto_reload, invoice_emails }) {
    await requireAction(ctx, "billing.pay");
    await ensureCustomer(ctx.orgId);
    if (invoice_emails) {
      const extra = invoice_emails.extra_email === undefined ? undefined : String(invoice_emails.extra_email).trim().toLowerCase();
      if (extra && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(extra)) throw badRequest("That does not look like an email address.");
      await updateCustomer(ctx.orgId, { invoice_emails_enabled: invoice_emails.enabled, invoice_email_extra: extra === undefined ? undefined : extra || null });
    }
    if (auto_reload) await saveAutoReload(ctx.orgId, auto_reload, billingConfig());
    await ctx.audit({ action: "billing.settings_changed", entityType: "billing", entityId: ctx.orgId, after: { auto_reload: auto_reload || null, invoice_emails: invoice_emails || null } });
    return { saved: true };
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
    if (!(await billingActive(ctx, cfg))) throw disabled();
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
  summary: "Start a Stripe subscription Checkout for a CiteXL plan, monthly or yearly, from the plans an admin has set up. Applies the plan's free trial to an organisation that has not had one, and a coupon code when given. Owner only.",
  entity: "billing",
  input: z.object({
    plan_id: z.string().min(2).max(31),
    interval: z.enum(["month", "year"]).default("month"),
    coupon_code: z.string().max(40).optional(),
    return_path: z.string().max(200).optional(),
  }),
  async handler(ctx, { plan_id, interval, coupon_code, return_path }) {
    const who = await requireAction(ctx, "billing.pay");
    const cfg = billingConfig();
    if (!(await billingActive(ctx, cfg))) throw disabled();
    const resolved = await resolvePlanForCheckout(plan_id, interval);
    if (!resolved.ok) throw resolved.contact_sales ? conflict(resolved.error, { code: "contact_sales", cta_href: resolved.plan?.cta_href || null }) : badRequest(resolved.error);
    // A code the customer typed must be valid for this organisation and plan; the reason is told back in words.
    let coupon = null;
    if (String(coupon_code || "").trim()) {
      const checked = await validateCoupon(coupon_code, { orgId: ctx.orgId, planId: resolved.plan.id });
      if (!checked.ok) throw badRequest(checked.error, { code: "coupon_invalid" });
      coupon = checked.coupon;
    }
    if (!stripeConfigured()) stripeData({ status: "not_configured", requires: ["STRIPE_SECRET_KEY"] });

    let customer = await ensureCustomer(ctx.orgId);
    // One subscription per organisation. A second Checkout would bill twice, so a subscriber changes plan or cancels in the Stripe portal.
    if (customer.provider_subscription_id && ["active", "past_due"].includes(customer.status)) {
      throw conflict("This organisation already has a plan. Use Manage plan to change it or to update the payment method.", { code: "already_subscribed", use_portal: true, plan: customer.plan_id });
    }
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
        // One free trial per organisation, and not on top of a plan it already pays for.
        trialDays: resolved.plan.trial_days > 0 && !customer.trial_used && !customer.provider_subscription_id ? resolved.plan.trial_days : 0,
        promotionCodeId: coupon?.stripe_promotion_code_id || null,
        couponId: coupon?.id || null,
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
    if (!(await billingActive(ctx))) throw disabled();
    if (!stripeConfigured()) stripeData({ status: "not_configured", requires: ["STRIPE_SECRET_KEY"] });
    const customer = await one("SELECT provider_customer_id FROM customers WHERE org_id = $1", [ctx.orgId]);
    if (!customer?.provider_customer_id) throw conflict("There is no billing account yet. It is created with your first payment.", { code: "no_billing_account" });
    const session = stripeData(await createPortalSession({ customerId: customer.provider_customer_id, returnUrl: appUrl(safePath(return_path)) }));
    await ctx.audit({ action: "billing.portal_opened", entityType: "billing", after: {} });
    return { url: session.url };
  },
});


defineRoute({
  path: "/billing/offers",
  tool: "list_offers",
  group: "Billing",
  summary: "The banners, pop-ups and limit prompts an admin has set up that apply to this organisation's plan right now. Readable by every member. Empty while billing is off.",
  entity: "billing",
  input: z.object({ kind: z.enum(["banner", "popup", "limit_prompt"]).optional(), limit_key: z.enum(["websites", "members", "keywords", "ai_answers", "email_reveals"]).optional() }),
  async handler(ctx, { kind, limit_key }) {
    const e = await getEntitlements(ctx.orgId);
    if (!e.enforced) return { offers: [] };
    return { offers: await offersFor(ctx.orgId, { kind: kind || null, limitKey: limit_key || null, planId: e.plan.id }) };
  },
});

defineRoute({
  method: "post",
  path: "/billing/coupon-check",
  tool: "check_coupon",
  group: "Billing",
  summary: "Is a coupon code usable by this organisation for a plan, and what does it give? Owner only. Nothing is redeemed: that happens when Checkout completes.",
  entity: "billing",
  input: z.object({ code: z.string().min(1).max(40), plan_id: z.string().min(2).max(31) }),
  async handler(ctx, { code, plan_id }) {
    await requireAction(ctx, "billing.pay");
    const checked = await validateCoupon(code, { orgId: ctx.orgId, planId: String(plan_id).toLowerCase() });
    if (!checked.ok) return { valid: false, message: checked.error };
    return { valid: true, code: checked.coupon.code, gives: describeCoupon(checked.coupon) };
  },
});
