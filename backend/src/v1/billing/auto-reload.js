import { one, query } from "../../db/index.js";
import { logger } from "../core/logger.js";
import { badRequest, conflict } from "../core/errors.js";
import { billingConfig, periodKey, validateTopup } from "./pricing.js";
import { postLedger, updateCustomer, creditBalance } from "./credits.js";
import { stripeCall, stripeConfigured } from "./stripe.js";
import { appUrl, sendLifecycleToOwners, sendInvoiceEmail } from "./emails.js";

/**
 * Auto-reload: when the credit balance falls below the level an owner chose, charge the card on the subscription for the amount they chose,
 * up to a monthly cap. Needs a paid plan (that is where the card on file comes from). One failure switches it off and tells the owners, so
 * a bad card is never charged again and again. The charge is one Stripe PaymentIntent confirmed off-session; the ledger entry is keyed to it,
 * so a repeat can never add credit twice.
 */

const num = (v) => (v == null ? v : Number(v));

export const autoReloadView = (c, spentThisMonth = 0) => ({
  enabled: Boolean(c?.auto_reload_enabled),
  below_usd: num(c?.auto_reload_below_usd ?? 5),
  amount_usd: num(c?.auto_reload_amount_usd ?? 20),
  monthly_cap_usd: num(c?.auto_reload_monthly_cap_usd ?? 100),
  spent_this_month_usd: Math.round(spentThisMonth * 100) / 100,
  last_at: c?.auto_reload_last_at || null,
  last_error: c?.auto_reload_last_error || null,
});

export async function reloadedThisMonth(orgId, period = periodKey()) {
  const r = await one("SELECT COALESCE(SUM(amount_usd), 0) AS total FROM credit_ledger WHERE org_id = $1 AND period = $2 AND ref_type = 'auto_reload'", [orgId, period]);
  return Number(r?.total || 0);
}

/** Owner changes the settings. Turning it on needs a paid plan and valid amounts; turning it off always works. */
export async function saveAutoReload(orgId, input, cfg = billingConfig()) {
  const c = await one("SELECT * FROM customers WHERE org_id = $1", [orgId]);
  const enabled = input.enabled === undefined ? Boolean(c?.auto_reload_enabled) : Boolean(input.enabled);
  const below = input.below_usd === undefined ? num(c?.auto_reload_below_usd ?? 5) : Number(input.below_usd);
  const amount = input.amount_usd === undefined ? num(c?.auto_reload_amount_usd ?? 20) : Number(input.amount_usd);
  const cap = input.monthly_cap_usd === undefined ? num(c?.auto_reload_monthly_cap_usd ?? 100) : Number(input.monthly_cap_usd);
  if (enabled) {
    if (!c?.provider_subscription_id || !["active", "past_due"].includes(c.status)) throw conflict("Auto-reload uses the card on your paid plan. Pick a plan first.", { code: "needs_paid_plan" });
    if (c.status === "past_due") throw conflict("Your last payment failed. Update the card before turning auto-reload on.", { code: "payment_overdue" });
    if (!Number.isFinite(below) || below < 1 || below > 1000) throw badRequest("Top up when the balance is below an amount from $1 to $1,000.");
    const t = validateTopup(amount, cfg);
    if (!t.ok) throw badRequest(t.error);
    if (!Number.isFinite(cap) || cap < amount || cap > 5000) throw badRequest("The monthly limit must be at least one top-up, and at most $5,000.");
  }
  await updateCustomer(orgId, {
    auto_reload_enabled: enabled,
    auto_reload_below_usd: Number.isFinite(below) ? below : 5,
    auto_reload_amount_usd: Number.isFinite(amount) ? amount : 20,
    auto_reload_monthly_cap_usd: Number.isFinite(cap) ? cap : 100,
    ...(enabled ? { auto_reload_last_error: null } : {}),
  });
  return autoReloadView(await one("SELECT * FROM customers WHERE org_id = $1", [orgId]), await reloadedThisMonth(orgId));
}

/** The card to charge: the customer's default, else the first card on file. */
async function cardOnFile(customerId, deps) {
  const cus = await stripeCall("GET", `/customers/${encodeURIComponent(customerId)}`, {}, deps);
  if (cus.status !== "ok") return { error: cus.error || "Could not reach Stripe." };
  const def = cus.data?.invoice_settings?.default_payment_method;
  if (def) return { id: typeof def === "string" ? def : def.id };
  const list = await stripeCall("GET", "/payment_methods", { customer: customerId, type: "card", limit: 1 }, deps);
  const first = list.status === "ok" ? list.data?.data?.[0] : null;
  return first ? { id: first.id } : { error: "There is no card on file." };
}

/**
 * Called after every usage debit with the new balance. Does nothing unless auto-reload is on and the balance is below the owner's level.
 * Returns {reloaded: true} only when credit was added, so the caller skips the low-credit warning. Never throws.
 */
export async function maybeAutoReload(orgId, balanceUsd, cfg = billingConfig(), deps = {}) {
  try {
    const c = await one("SELECT * FROM customers WHERE org_id = $1", [orgId]);
    if (!c?.auto_reload_enabled || !c.provider_customer_id || !c.provider_subscription_id) return { reloaded: false };
    if (!(Number(balanceUsd) < Number(c.auto_reload_below_usd))) return { reloaded: false };
    if (!deps.fetch && !stripeConfigured(deps.env)) return { reloaded: false, skipped: "stripe_not_configured" };

    const amount = Number(c.auto_reload_amount_usd);
    const spent = await reloadedThisMonth(orgId);
    if (spent + amount > Number(c.auto_reload_monthly_cap_usd) + 1e-9) {
      // At the monthly limit: stop quietly. The normal low-credit warning tells the owners.
      return { reloaded: false, skipped: "monthly_limit" };
    }
    // One charge at a time per organisation: a second job finishing at the same moment finds the lock held.
    const claimed = await one("UPDATE customers SET auto_reload_running_at = now() WHERE org_id = $1 AND (auto_reload_running_at IS NULL OR auto_reload_running_at < now() - interval '2 minutes') RETURNING org_id", [orgId]);
    if (!claimed) return { reloaded: false, skipped: "in_progress" };

    try {
      const card = await cardOnFile(c.provider_customer_id, deps);
      if (card.error) return await failed(orgId, card.error);
      const pi = await stripeCall("POST", "/payment_intents", {
        amount: Math.round(amount * 100), currency: "usd", customer: c.provider_customer_id, payment_method: card.id,
        off_session: "true", confirm: "true", description: "CiteXL automatic credit top-up",
        metadata: { org_id: orgId, kind: "auto_reload" }, expand: ["latest_charge"],
      }, { ...deps, idempotencyKey: `autoreload:${orgId}:${Math.floor(Date.now() / 60000)}` });
      if (pi.status !== "ok") return await failed(orgId, pi.error || "The card was declined.");
      if (pi.data.status !== "succeeded") return await failed(orgId, pi.data.status === "requires_action" ? "the bank asked for extra confirmation" : "the payment did not complete");

      const receipt = pi.data.latest_charge?.receipt_url || null;
      const entry = await postLedger({
        orgId, kind: "topup", amountUsd: amount, refType: "auto_reload", refId: pi.data.id,
        idempotencyKey: `topup:${pi.data.id}`, note: `Automatic top-up of $${amount.toFixed(2)}`,
      });
      await query(
        `INSERT INTO invoices (org_id, provider_invoice_id, number, status, amount_usd, currency, description, hosted_url)
         VALUES ($1,$2,NULL,'paid',$3,'usd','Automatic credit top-up',$4) ON CONFLICT (provider_invoice_id) DO NOTHING`,
        [orgId, pi.data.id, amount, receipt]
      );
      await updateCustomer(orgId, { auto_reload_last_at: new Date(), auto_reload_last_error: null });
      const balance = entry?.entry?.balance_after ?? (await creditBalance(orgId));
      await sendInvoiceEmail(orgId, "auto_reload_done", { amountUsd: amount, balanceUsd: Number(balance), hostedUrl: receipt, billingUrl: appUrl("/app/billing") });
      return { reloaded: true, amount_usd: amount };
    } finally {
      await query("UPDATE customers SET auto_reload_running_at = NULL WHERE org_id = $1", [orgId]).catch(() => {});
    }
  } catch (err) {
    logger.warn({ err: err.message, orgId }, "billing: auto-reload failed");
    return { reloaded: false, error: err.message };
  }
}

async function failed(orgId, reason) {
  const text = String(reason).replace(/\.$/, "");
  await updateCustomer(orgId, { auto_reload_enabled: false, auto_reload_last_error: text });
  await sendLifecycleToOwners(orgId, "auto_reload_failed", { reason: text, billingUrl: appUrl("/app/billing") });
  return { reloaded: false, error: text };
}
