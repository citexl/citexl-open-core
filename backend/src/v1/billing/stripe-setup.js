import { listPlans, syncPlanToStripe } from "./plans-db.js";
import { stripeCall } from "./stripe.js";

/**
 * One-time (and safe to repeat) Stripe setup: syncs every sellable plan in the plans table (product, monthly and yearly price by lookup
 * key; ids are stored on the plan), creates or updates the customer-portal configuration so customers can change plan, update the card
 * and cancel, and optionally creates the webhook endpoint. Run with `npm run stripe:setup`. Afterwards plans are edited in the admin
 * pages and synced there; this script is only for the first connection.
 */

export const WEBHOOK_EVENTS = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "invoice.paid",
  "invoice.payment_failed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "charge.refunded",
];

const ok = (r, what) => {
  if (r.status === "ok") return r.data;
  if (r.status === "not_configured") throw new Error("STRIPE_SECRET_KEY is not set.");
  throw new Error(`${what}: ${r.error || r.code || "Stripe did not accept the request"}`);
};

async function ensurePortal(products, deps) {
  const features = {
    customer_update: { enabled: true, allowed_updates: ["email", "name", "address", "tax_id"] },
    invoice_history: { enabled: true },
    payment_method_update: { enabled: true },
    subscription_cancel: { enabled: true, mode: "at_period_end", cancellation_reason: { enabled: true, options: ["too_expensive", "missing_features", "switched_service", "unused", "other"] } },
    subscription_update: { enabled: true, default_allowed_updates: ["price"], proration_behavior: "create_prorations", products },
  };
  const existing = String(deps.env?.STRIPE_PORTAL_CONFIGURATION || "").trim();
  if (existing) {
    const updated = await stripeCall("POST", `/billing_portal/configurations/${existing}`, { features, business_profile: { headline: "Manage your CiteXL plan" } }, deps);
    if (updated.status === "ok") return updated.data;
  }
  return ok(await stripeCall("POST", "/billing_portal/configurations", { features, business_profile: { headline: "Manage your CiteXL plan" } }, deps), "customer portal");
}

async function ensureWebhook(url, deps) {
  const list = ok(await stripeCall("GET", "/webhook_endpoints", { limit: 100 }, deps), "webhook endpoints");
  const found = (list.data || []).find((e) => e.url === url);
  if (found) {
    const updated = await stripeCall("POST", `/webhook_endpoints/${found.id}`, { enabled_events: WEBHOOK_EVENTS }, deps);
    return { id: found.id, secret: null, created: false, updated: updated.status === "ok" };
  }
  const made = ok(await stripeCall("POST", "/webhook_endpoints", { url, enabled_events: WEBHOOK_EVENTS, description: "CiteXL billing" }, deps), "webhook endpoint");
  return { id: made.id, secret: made.secret || null, created: true };
}

/** deps: {fetch, env}. Returns what to set in the environment, and what was created or reused. */
export async function setupStripe({ webhookUrl = null, actorId = null, deps = {} } = {}) {
  const d = { ...deps, env: deps.env || process.env };
  const sellable = (await listPlans()).filter((p) => !p.contact_sales && p.monthly_price_usd > 0);
  const env = {};
  const report = { plans: [], prices: [], webhook: null, portal: null };
  const portalProducts = [];
  for (const plan of sellable) {
    const synced = await syncPlanToStripe(plan.id, actorId, d);
    report.plans.push({ plan: plan.id, product: synced.product });
    report.prices.push({ plan: plan.id, interval: "month", price: synced.month, amount_usd: plan.monthly_price_usd, created: synced.created.month });
    const prices = [synced.month];
    if (synced.year) { prices.push(synced.year); report.prices.push({ plan: plan.id, interval: "year", price: synced.year, amount_usd: plan.yearly_price_usd, created: synced.created.year }); }
    portalProducts.push({ product: synced.product, prices });
  }
  const portal = await ensurePortal(portalProducts, d);
  env.STRIPE_PORTAL_CONFIGURATION = portal.id;
  report.portal = { id: portal.id };
  if (webhookUrl) {
    report.webhook = await ensureWebhook(webhookUrl, d);
    if (report.webhook.secret) env.STRIPE_WEBHOOK_SECRET = report.webhook.secret;
  }
  return { env, report };
}
