import { query, one } from "../../db/index.js";
import { verifySignature, webhookConfigured } from "./stripe.js";
import { postLedger, updateCustomer, orgForProviderCustomer, ensureMonthlyGrant, creditBalance, getPlan } from "./credits.js";
import { sendLifecycleToOwners, sendInvoiceEmail, appUrl } from "./emails.js";
import { periodKey, SUBSCRIPTION_PLANS, planFromStripePrice, graceDays } from "./pricing.js";
import { listPlans, recordRedemption } from "./plans-db.js";
import { setOrgCap } from "../core/usage.js";

/**
 * Stripe webhook processing, separate from Express so it can be tested with signed fixtures.
 *
 * handleStripeWebhook({rawBody, signature}) -> {status, body}:
 *   501 not_configured       no STRIPE_WEBHOOK_SECRET
 *   400 invalid_signature    the HMAC of the raw body does not match, or the timestamp is stale
 *   200 {received, duplicate}  an event id already processed: acknowledged, never applied twice
 *   200 {received, action}   applied (or ignored: a type we do not use)
 *   500 webhook_failed       a fault while applying; Stripe retries and the event is reprocessed (ledger keys keep it safe)
 *
 * Events handled: checkout.session.completed and checkout.session.async_payment_succeeded (credit the top-up),
 * checkout.session.async_payment_failed and invoice.payment_failed (past due + email), invoice.paid (invoice record),
 * customer.subscription.updated and .deleted (status sync, cancelled email), charge.refunded (refund entry).
 * Money received is credited whether or not BILLING_ENABLED is on.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fromUnix = (s) => (Number.isFinite(Number(s)) && s ? new Date(Number(s) * 1000) : null);
const SUBSCRIPTION_STATUS = { active: "active", trialing: "active", past_due: "past_due", unpaid: "past_due", incomplete: "past_due", canceled: "cancelled", incomplete_expired: "cancelled" };

async function orgFromCheckout(session) {
  const ref = session.client_reference_id || session.metadata?.org_id;
  if (!ref || !UUID_RE.test(ref)) return null;
  const org = await one("SELECT id FROM organizations WHERE id = $1", [ref]);
  return org?.id || null;
}

async function upsertInvoice(orgId, { providerInvoiceId, number = null, status = "paid", amountUsd = 0, currency = "usd", description = null, hostedUrl = null, pdfUrl = null, periodStart = null, periodEnd = null }) {
  await query(
    `INSERT INTO invoices (org_id, provider_invoice_id, number, status, amount_usd, currency, description, hosted_url, pdf_url, period_start, period_end)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (provider_invoice_id) DO UPDATE SET
       number = COALESCE(EXCLUDED.number, invoices.number), status = EXCLUDED.status,
       amount_usd = CASE WHEN EXCLUDED.amount_usd > 0 THEN EXCLUDED.amount_usd ELSE invoices.amount_usd END,
       hosted_url = COALESCE(EXCLUDED.hosted_url, invoices.hosted_url), pdf_url = COALESCE(EXCLUDED.pdf_url, invoices.pdf_url),
       description = COALESCE(EXCLUDED.description, invoices.description)`,
    [orgId, providerInvoiceId, number, status, amountUsd, currency, description, hostedUrl, pdfUrl, periodStart, periodEnd]
  );
}

async function applyPlanEntitlements(orgId, planId) {
  const row = (await getPlan(planId)) || SUBSCRIPTION_PLANS[planId];
  if (!row) return;
  // Websites and people follow the plan itself (core/limits.js reads the plan an organisation is on), so editing a plan reaches everyone on it.
  // Only the monthly spend cap is set here, as a starting value an owner can change.
  if (Number(row.monthly_cap_usd) > 0) await setOrgCap(orgId, Number(row.monthly_cap_usd));
}

/** A paid Checkout Session either buys credit (mode=payment) or activates a plan (mode=subscription). */
async function creditCheckout(session) {
  const orgId = await orgFromCheckout(session);
  if (!orgId) return { action: "ignored", reason: "no_organisation" };
  if (session.mode === "subscription") {
    if (!["paid", "no_payment_required"].includes(session.payment_status || "paid")) {
      return { action: "awaiting_payment", org_id: orgId };
    }
    const rawPlan = String(session.metadata?.plan_id || "").trim().toLowerCase();
    const plan = (rawPlan && (await getPlan(rawPlan))) || SUBSCRIPTION_PLANS[rawPlan] || null;
    if (!plan) return { action: "ignored", reason: "unknown_plan", org_id: orgId };
    await updateCustomer(orgId, {
      provider_customer_id: session.customer || undefined,
      provider_subscription_id: session.subscription || undefined,
      plan_id: plan.id,
      status: "active",
      cancel_at_period_end: false,
      billing_email: session.customer_details?.email || session.customer_email || undefined,
    });
    await applyPlanEntitlements(orgId, plan.id);
    // A coupon used at checkout is counted once, against the organisation.
    await recordRedemption(session.metadata?.coupon_id, orgId, plan.id, session.subscription).catch(() => {});
    await ensureMonthlyGrant(orgId);
    const amountUsd = Number.isFinite(Number(session.amount_total)) ? Number(session.amount_total) / 100 : 0;
    if (session.invoice || amountUsd > 0) {
      await upsertInvoice(orgId, {
        providerInvoiceId: session.invoice || `session:${session.id}`,
        status: "paid",
        amountUsd,
        description: `CiteXL ${plan.name} subscription`,
      });
    }
    await sendLifecycleToOwners(orgId, "subscribed", { amountUsd, balanceUsd: await creditBalance(orgId), planName: plan.name });
    return { action: "subscription_activated", org_id: orgId, plan_id: plan.id };
  }
  if (session.mode && session.mode !== "payment") return { action: "ignored", reason: `mode_${session.mode}`, org_id: orgId };
  if (session.payment_status !== "paid") return { action: "awaiting_payment", org_id: orgId };
  if (String(session.currency || "usd").toLowerCase() !== "usd") return { action: "ignored", reason: "currency_not_usd", org_id: orgId };

  const cents = Number.isFinite(Number(session.amount_total)) ? Number(session.amount_total) : Math.round(Number(session.metadata?.amount_usd) * 100);
  if (!(cents > 0)) return { action: "ignored", reason: "no_amount", org_id: orgId };
  const amountUsd = cents / 100;

  const { duplicate, entry } = await postLedger({
    orgId, kind: "topup", amountUsd, period: periodKey(), refType: "checkout_session", refId: session.id,
    idempotencyKey: `topup:${session.id}`, note: `Top-up of $${amountUsd.toFixed(2)}`,
  });
  // A top-up adds credit; it never changes a subscriber's plan or hides a failed subscription payment. Only an organisation that is not
  // subscribed becomes "pay as you go".
  const current = await one("SELECT plan_id, status, provider_subscription_id FROM customers WHERE org_id = $1", [orgId]);
  const subscribed = Boolean(current?.provider_subscription_id) && ["active", "past_due"].includes(current?.status);
  await updateCustomer(orgId, { provider_customer_id: session.customer || undefined, ...(subscribed ? {} : { plan_id: "payg", status: "active" }), billing_email: session.customer_details?.email || session.customer_email || undefined });
  await upsertInvoice(orgId, { providerInvoiceId: session.invoice || `session:${session.id}`, status: "paid", amountUsd, description: `Credit top-up of $${amountUsd.toFixed(2)}` });
  if (!duplicate) await sendLifecycleToOwners(orgId, "subscribed", { amountUsd, balanceUsd: entry.balance_after });
  return { action: duplicate ? "topup_already_applied" : "topup_credited", org_id: orgId, amount_usd: amountUsd };
}

async function markPastDue(orgId) {
  const before = await one("SELECT status, provider_subscription_id FROM customers WHERE org_id = $1", [orgId]);
  await updateCustomer(orgId, { status: "past_due" });
  // Told once per failure, not at every retry Stripe makes.
  if (before?.status !== "past_due") await sendLifecycleToOwners(orgId, "payment_failed", { subscription: Boolean(before?.provider_subscription_id), graceDays: graceDays() });
}

export async function applyStripeEvent(event) {
  const obj = event.data?.object || {};
  switch (event.type) {
    case "checkout.session.completed":
    case "checkout.session.async_payment_succeeded":
      return creditCheckout(obj);

    case "checkout.session.async_payment_failed": {
      const orgId = await orgFromCheckout(obj);
      if (!orgId) return { action: "ignored", reason: "no_organisation" };
      await markPastDue(orgId);
      return { action: "payment_failed", org_id: orgId };
    }

    case "invoice.payment_failed": {
      const orgId = await orgForProviderCustomer(obj.customer);
      if (!orgId) return { action: "ignored", reason: "unknown_customer" };
      await markPastDue(orgId);
      return { action: "payment_failed", org_id: orgId };
    }

    case "invoice.paid": {
      const orgId = await orgForProviderCustomer(obj.customer);
      if (!orgId) return { action: "ignored", reason: "unknown_customer" };
      await upsertInvoice(orgId, {
        providerInvoiceId: obj.id, number: obj.number || null, status: obj.status || "paid", amountUsd: (Number(obj.amount_paid) || 0) / 100,
        currency: obj.currency || "usd", hostedUrl: obj.hosted_invoice_url || null, pdfUrl: obj.invoice_pdf || null,
        periodStart: fromUnix(obj.period_start), periodEnd: fromUnix(obj.period_end),
      });
      // A paid invoice ends a failed-payment period: the customer is in good standing again and paid work resumes.
      const standing = await one("SELECT status FROM customers WHERE org_id = $1", [orgId]);
      if (standing?.status === "past_due" && (Number(obj.amount_due) === 0 || obj.status === "paid")) await updateCustomer(orgId, { status: "active" });
      // A receipt for a payment that took money (a free trial's $0 invoice is not one). Owners, plus an extra address, unless switched off.
      const paidUsd = (Number(obj.amount_paid) || 0) / 100;
      if (paidUsd > 0) await sendInvoiceEmail(orgId, "invoice_paid", { amountUsd: paidUsd, number: obj.number || null, description: obj.lines?.data?.[0]?.description || null, hostedUrl: obj.hosted_invoice_url || null, pdfUrl: obj.invoice_pdf || null, billingUrl: appUrl("/app/billing") });
      return { action: "invoice_recorded", org_id: orgId };
    }

    case "customer.subscription.created":
    case "customer.subscription.updated": {
      const orgId = await orgForProviderCustomer(obj.customer);
      if (!orgId) return { action: "ignored", reason: "unknown_customer" };
      // The plan comes from the price that is on the subscription now, so a change made in the Stripe customer portal is followed.
      // The plan_id written at checkout is only the fallback, because the portal does not change it.
      const item = obj.items?.data?.[0] || null;
      const fromPrice = planFromStripePrice(item?.price, process.env, await listPlans({ all: true }));
      const rawPlan = String(fromPrice?.plan_id || obj.metadata?.plan_id || "").trim().toLowerCase();
      const validPlan = rawPlan && ((await getPlan(rawPlan)) || SUBSCRIPTION_PLANS[rawPlan]) ? rawPlan : undefined;
      const nextStatus = SUBSCRIPTION_STATUS[obj.status] || "active";
      const before = await one("SELECT plan_id, status FROM customers WHERE org_id = $1", [orgId]);
      await updateCustomer(orgId, {
        ...(validPlan ? { plan_id: validPlan } : {}),
        provider_subscription_id: obj.id, status: nextStatus,
        // Newer Stripe API versions report the period on the subscription item, older ones on the subscription.
        current_period_start: fromUnix(obj.current_period_start ?? item?.current_period_start), current_period_end: fromUnix(obj.current_period_end ?? item?.current_period_end),
        cancel_at_period_end: Boolean(obj.cancel_at_period_end),
        // A trial: when it ends, and that this organisation has had its one.
        ...(obj.trial_end ? { trial_ends_at: fromUnix(obj.trial_end), trial_used: true } : {}),
      });
      if (validPlan && nextStatus === "active" && (before?.plan_id !== validPlan || before?.status !== "active")) await applyPlanEntitlements(orgId, validPlan);
      return { action: "subscription_synced", org_id: orgId, plan_id: validPlan || null };
    }

    case "customer.subscription.deleted": {
      const orgId = await orgForProviderCustomer(obj.customer);
      if (!orgId) return { action: "ignored", reason: "unknown_customer" };
      await updateCustomer(orgId, { status: "cancelled", plan_id: "free", cancel_at_period_end: false });
      await applyPlanEntitlements(orgId, "free");
      await sendLifecycleToOwners(orgId, "cancelled", {});
      return { action: "subscription_cancelled", org_id: orgId };
    }

    case "charge.refunded": {
      const orgId = await orgForProviderCustomer(obj.customer) || (UUID_RE.test(obj.metadata?.org_id || "") ? obj.metadata.org_id : null);
      if (!orgId) return { action: "ignored", reason: "unknown_customer" };
      const cents = Number(obj.amount_refunded) || 0;
      const done = await one("SELECT COALESCE(SUM(-amount_usd), 0) AS s FROM credit_ledger WHERE kind = 'refund' AND ref_type = 'charge' AND ref_id = $1", [obj.id]);
      const delta = cents / 100 - Number(done.s);
      if (!(delta > 0.000001)) return { action: "refund_already_applied", org_id: orgId };
      await postLedger({ orgId, kind: "refund", amountUsd: -delta, refType: "charge", refId: obj.id, idempotencyKey: `refund:${obj.id}:${cents}`, note: `Refund of $${delta.toFixed(2)}` });
      return { action: "refund_recorded", org_id: orgId, amount_usd: delta };
    }

    default:
      return { action: "ignored", reason: "unhandled_type" };
  }
}

const error = (status, code, message, details) => ({ status, body: { error: { code, message, ...(details ? { details } : {}) } } });

export async function handleStripeWebhook({ rawBody, signature, env = process.env, now = Date.now() }) {
  if (!webhookConfigured(env)) return error(501, "not_configured", "STRIPE_WEBHOOK_SECRET is not set.");
  const verdict = verifySignature(rawBody, signature, env.STRIPE_WEBHOOK_SECRET, { now });
  if (!verdict.ok) return error(400, "invalid_signature", "The webhook signature could not be verified.", { reason: verdict.reason });

  let event;
  try {
    event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody));
  } catch {
    return error(400, "bad_request", "The webhook body is not JSON.");
  }
  if (!event?.id || !event?.type) return error(400, "bad_request", "The webhook body is not a Stripe event.");

  const fresh = await one("INSERT INTO billing_events (event_id, type, payload) VALUES ($1,$2,$3) ON CONFLICT (event_id) DO NOTHING RETURNING event_id", [event.id, event.type, JSON.stringify(event)]);
  if (!fresh) {
    const seen = await one("SELECT status FROM billing_events WHERE event_id = $1", [event.id]);
    if (seen && (seen.status === "processed" || seen.status === "ignored")) return { status: 200, body: { received: true, duplicate: true } };
  }

  try {
    const result = await applyStripeEvent(event);
    const status = result.action === "ignored" ? "ignored" : "processed";
    await query("UPDATE billing_events SET status = $2, org_id = $3, error = NULL, processed_at = now() WHERE event_id = $1", [event.id, status, result.org_id || null]);
    return { status: 200, body: { received: true, ...result } };
  } catch (err) {
    await query("UPDATE billing_events SET status = 'failed', error = $2 WHERE event_id = $1", [event.id, String(err.message).slice(0, 500)]).catch(() => {});
    return error(500, "webhook_failed", "The event could not be applied; it will be retried.");
  }
}

