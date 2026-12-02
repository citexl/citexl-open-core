import crypto from "node:crypto";
import { taxEnabled } from "./pricing.js";

/**
 * Stripe over plain fetch (no SDK), the way every other vendor here is called. TEST mode is assumed: use an sk_test_ key.
 *
 *   STRIPE_SECRET_KEY      the secret key (sk_test_...). Missing means every call returns the typed not_configured result.
 *   STRIPE_WEBHOOK_SECRET  the signing secret of the webhook endpoint (whsec_...), used to verify POST /webhooks/stripe.
 *
 * Every function takes `deps = {fetch, env}` so tests inject a mock fetch; nothing here calls Stripe unless a caller does.
 * Results are {status:"ok", data} | {status:"not_configured", ...} | {status:"error", error, code, http}. They never throw.
 * Signature verification follows Stripe's documented scheme: HMAC-SHA256 of `${t}.${rawBody}` with the endpoint secret.
 */

const API = "https://api.stripe.com/v1";
export const SIGNATURE_TOLERANCE_SEC = 300;

export const stripeConfigured = (env = process.env) => Boolean(String(env.STRIPE_SECRET_KEY || "").trim());
export const webhookConfigured = (env = process.env) => Boolean(String(env.STRIPE_WEBHOOK_SECRET || "").trim());

export const notConfigured = () => ({
  status: "not_configured",
  provider: "stripe",
  reason: "provider_not_configured:stripe",
  requires: ["STRIPE_SECRET_KEY"],
});

/**
 * Stripe takes form-encoded bodies with bracket notation for nesting:
 *   {line_items:[{quantity:1}], metadata:{org_id:"x"}} -> line_items[0][quantity]=1&metadata[org_id]=x
 * null and undefined are skipped; booleans become "true" / "false".
 */
export function encodeForm(obj) {
  const pairs = [];
  const walk = (prefix, value) => {
    if (value === undefined || value === null) return;
    if (Array.isArray(value)) value.forEach((v, i) => walk(`${prefix}[${i}]`, v));
    else if (typeof value === "object") for (const [k, v] of Object.entries(value)) walk(prefix ? `${prefix}[${k}]` : k, v);
    else pairs.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(value))}`);
  };
  walk("", obj);
  return pairs.join("&");
}

async function call(method, path, params, { fetch: fetchImpl = globalThis.fetch, env = process.env, idempotencyKey } = {}) {
  if (!stripeConfigured(env)) return notConfigured();
  const get = method === "GET";
  const qs = get && params ? `?${encodeForm(params)}` : "";
  try {
    const res = await fetchImpl(`${API}${path}${qs}`, {
      method,
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        ...(get ? {} : { "Content-Type": "application/x-www-form-urlencoded" }),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      ...(get ? {} : { body: encodeForm(params || {}) }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { status: "error", http: res.status, code: body?.error?.code || body?.error?.type || "stripe_error", error: body?.error?.message || `Stripe returned HTTP ${res.status}.` };
    return { status: "ok", data: body };
  } catch (err) {
    return { status: "error", code: "network", error: "Could not reach Stripe." };
  }
}

export { call as stripeCall };

/**
 * Tax and billing address for Checkout, when Stripe Tax is switched on (BILLING_TAX_ENABLED=true and Stripe Tax enabled in the Stripe
 * dashboard with the registrations, for example GST for India, added there). Asks for a billing address and an optional tax id, and lets
 * Checkout write them back to the customer. Off by default so Checkout works before Stripe Tax is set up.
 */
export const taxFields = (customerId, env = process.env) =>
  taxEnabled(env)
    ? { automatic_tax: { enabled: true }, billing_address_collection: "required", tax_id_collection: { enabled: true }, ...(customerId ? { customer_update: { address: "auto", name: "auto" } } : {}) }
    : {};

export const createCustomer = ({ orgId, email, name }, deps) =>
  call("POST", "/customers", { email, name, metadata: { org_id: orgId } }, { ...deps, idempotencyKey: `customer-${orgId}` });

/**
 * A one-off Checkout Session that buys `amountUsd` of credit. invoice_creation makes Stripe produce an invoice for the
 * payment, which is what the Billing page lists. The organisation id rides in client_reference_id and metadata, which is
 * how the webhook knows whose ledger to credit.
 */
export function createCheckoutSession({ orgId, customerId, amountUsd, successUrl, cancelUrl, email }, deps) {
  const cents = Math.round(Number(amountUsd) * 100);
  return call(
    "POST",
    "/checkout/sessions",
    {
      mode: "payment",
      ...(customerId ? { customer: customerId } : email ? { customer_email: email } : {}),
      client_reference_id: orgId,
      success_url: successUrl,
      cancel_url: cancelUrl,
      line_items: [{ quantity: 1, price_data: { currency: "usd", unit_amount: cents, product_data: { name: "CiteXL credit" } } }],
      invoice_creation: { enabled: true },
      metadata: { org_id: orgId, amount_usd: (cents / 100).toFixed(2) },
      payment_intent_data: { metadata: { org_id: orgId } },
      ...taxFields(customerId, deps?.env),
    },
    deps
  );
}

/**
 * Starts a recurring subscription Checkout Session for a CiteXL plan (`starter`, `growth`, `scale`).
 * Uses a pre-configured Stripe Price ID when provided, otherwise creates inline recurring `price_data`.
 */
export function createSubscriptionCheckoutSession({ orgId, customerId, email, planId, planName, interval = "month", unitAmountCents, priceId = null, successUrl, cancelUrl, trialDays = 0, promotionCodeId = null, couponId = null }, deps) {
  const recurringInterval = interval === "year" ? "year" : "month";
  const lineItem = priceId
    ? { quantity: 1, price: priceId }
    : {
        quantity: 1,
        price_data: {
          currency: "usd",
          unit_amount: Math.round(Number(unitAmountCents)),
          recurring: { interval: recurringInterval },
          product_data: { name: `CiteXL ${planName || planId} (${recurringInterval === "year" ? "Yearly" : "Monthly"})` },
        },
      };
  return call(
    "POST",
    "/checkout/sessions",
    {
      mode: "subscription",
      ...(customerId ? { customer: customerId } : email ? { customer_email: email } : {}),
      client_reference_id: orgId,
      success_url: successUrl,
      cancel_url: cancelUrl,
      line_items: [lineItem],
      // A code the customer entered is applied for them; otherwise Checkout offers its own box for a promotion code.
      ...(promotionCodeId ? { discounts: [{ promotion_code: promotionCodeId }] } : { allow_promotion_codes: true }),
      metadata: { org_id: orgId, plan_id: planId, interval: recurringInterval, ...(couponId ? { coupon_id: couponId } : {}) },
      subscription_data: { metadata: { org_id: orgId, plan_id: planId, interval: recurringInterval, ...(couponId ? { coupon_id: couponId } : {}) }, ...(trialDays > 0 ? { trial_period_days: Math.round(trialDays) } : {}) },
      ...taxFields(customerId, deps?.env),
    },
    deps
  );
}

/** The Stripe customer portal (payment method, invoices, plan change, cancel). STRIPE_PORTAL_CONFIGURATION is the configuration `npm run stripe:setup` creates. */
export const createPortalSession = ({ customerId, returnUrl }, deps) => {
  const configuration = String((deps?.env || process.env).STRIPE_PORTAL_CONFIGURATION || "").trim();
  return call("POST", "/billing_portal/sessions", { customer: customerId, return_url: returnUrl, ...(configuration ? { configuration } : {}) }, deps);
};

export const cancelSubscription = (subscriptionId, deps) => call("DELETE", `/subscriptions/${encodeURIComponent(subscriptionId)}`, {}, deps);

/* ---------- webhook signature ---------- */

/** The hex HMAC Stripe sends as v1: HMAC-SHA256(secret, `${timestamp}.${rawBody}`). Exported so tests can sign fixtures. */
export function signPayload(rawBody, secret, timestamp) {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf8")}`).digest("hex");
}

/** "t=1700000000,v1=abc...,v1=def..." -> {t, v1: [..]} (Stripe may send several v1 during secret rotation). */
export function parseSignatureHeader(header) {
  const out = { t: null, v1: [] };
  for (const part of String(header || "").split(",")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (key === "t") out.t = value;
    else if (key === "v1") out.v1.push(value);
  }
  return out;
}

/**
 * Checks a webhook the way Stripe documents: a timestamp within tolerance and at least one v1 signature equal to the
 * HMAC of the exact raw bytes received. Constant-time comparison. Returns {ok:true} or {ok:false, reason}.
 */
export function verifySignature(rawBody, header, secret, { now = Date.now(), toleranceSec = SIGNATURE_TOLERANCE_SEC } = {}) {
  if (!secret) return { ok: false, reason: "no_secret" };
  const { t, v1 } = parseSignatureHeader(header);
  if (!t || !/^\d+$/.test(t) || !v1.length) return { ok: false, reason: "malformed_header" };
  if (Math.abs(Math.floor(now / 1000) - Number(t)) > toleranceSec) return { ok: false, reason: "timestamp_out_of_tolerance" };
  const expected = Buffer.from(signPayload(rawBody, secret, t), "hex");
  for (const candidate of v1) {
    if (!/^[0-9a-f]+$/i.test(candidate) || candidate.length !== expected.length * 2) continue;
    if (crypto.timingSafeEqual(Buffer.from(candidate, "hex"), expected)) return { ok: true };
  }
  return { ok: false, reason: "signature_mismatch" };
}
