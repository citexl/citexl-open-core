import { test } from "node:test";
import assert from "node:assert/strict";
import { billingConfig, priceOf, freeCreditFor, splitDebit, coversEstimate, isLowCredit, periodKey, previousPeriod, periodBounds, validateTopup, round6, usdToCents, listPlanCatalog, resolveSubscriptionPlan } from "../billing/pricing.js";
import { encodeForm, signPayload, parseSignatureHeader, verifySignature, createSubscriptionCheckoutSession } from "../billing/stripe.js";
import { createLimiter } from "../billing/auth-limits.js";
import { can, canInviteRole, canRemove, invitationStatus, hashToken, ACTION_ROLES } from "../billing/org.js";
import { TEMPLATES } from "../billing/emails.js";

/** Pure maths and helpers: no database, no network. */

test("config defaults are the documented placeholders and billing is off", () => {
  const cfg = billingConfig({});
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.markupPct, 30);
  assert.equal(cfg.freeCreditUsd, 5);
  assert.equal(cfg.lowCreditUsd, 1);
});

test("config reads the environment and ignores nonsense", () => {
  const cfg = billingConfig({ BILLING_ENABLED: "true", BILLING_MARKUP_PCT: "50", BILLING_FREE_CREDIT_USD: "abc", BILLING_LOW_CREDIT_USD: "-3", BILLING_EXEMPT_ORG_IDS: " A , b " });
  assert.equal(cfg.enabled, true);
  assert.equal(cfg.markupPct, 50);
  assert.equal(cfg.freeCreditUsd, 5, "a non-number falls back to the default");
  assert.equal(cfg.lowCreditUsd, 1, "a negative number falls back to the default");
  assert.deepEqual(cfg.exemptOrgIds, ["a", "b"]);
});

test("priceOf adds the markup to the vendor cost and rounds to six decimals", () => {
  const cfg = billingConfig({});
  assert.equal(priceOf(1, cfg), 1.3);
  assert.equal(priceOf(0.10, cfg), 0.13);
  assert.equal(priceOf(0.000123, cfg), 0.00016);
  assert.equal(priceOf(2, { markupPct: 0 }), 2);
  assert.equal(priceOf(2, { markupPct: 100 }), 4);
});

test("priceOf prices bad input as zero", () => {
  for (const bad of [0, -1, NaN, null, undefined, "x", Infinity]) assert.equal(priceOf(bad, billingConfig({})), 0, String(bad));
});

test("free credit comes from the plan when it has one, else from the setting", () => {
  const cfg = billingConfig({ BILLING_FREE_CREDIT_USD: "7" });
  assert.equal(freeCreditFor({ monthly_free_credit_usd: null }, cfg), 7);
  assert.equal(freeCreditFor({ monthly_free_credit_usd: "2.5" }, cfg), 2.5);
  assert.equal(freeCreditFor(null, cfg), 7);
});

test("a debit uses the free credit first, then paid credit", () => {
  assert.deepEqual(splitDebit(3, 5), { free: 3, paid: 0 });
  assert.deepEqual(splitDebit(6.5, 5), { free: 5, paid: 1.5 });
  assert.deepEqual(splitDebit(2, 0), { free: 0, paid: 2 });
  assert.deepEqual(splitDebit(2, -1), { free: 0, paid: 2 });
});

test("an estimate is covered only when the balance meets the price with markup", () => {
  const cfg = billingConfig({});
  assert.deepEqual(coversEstimate(1.3, 1, cfg), { ok: true, balance: 1.3, required: 1.3, shortfall: 0 });
  const short = coversEstimate(1, 1, cfg);
  assert.equal(short.ok, false);
  assert.equal(short.shortfall, 0.3);
  assert.equal(coversEstimate(0, 0, cfg).ok, true, "a free job needs no credit");
  assert.equal(coversEstimate(-2, 0, cfg).ok, true);
});

test("low credit is below the threshold", () => {
  const cfg = billingConfig({});
  assert.equal(isLowCredit(0.99, cfg), true);
  assert.equal(isLowCredit(1, cfg), false);
});

test("periods are YYYY-MM in UTC and bounds are start inclusive, end exclusive", () => {
  assert.equal(periodKey(new Date("2026-11-30T23:59:59Z")), "2026-11");
  assert.equal(previousPeriod("2026-01"), "2025-12");
  assert.equal(previousPeriod("2026-11"), "2026-10");
  assert.deepEqual(periodBounds("2026-12"), { key: "2026-12", start: "2026-12-01T00:00:00.000Z", end: "2027-01-01T00:00:00.000Z" });
});

test("top-up amounts are validated against the limits and whole cents", () => {
  const cfg = billingConfig({});
  assert.deepEqual(validateTopup("25", cfg), { ok: true, amount: 25 });
  assert.deepEqual(validateTopup(12.5, cfg), { ok: true, amount: 12.5 });
  assert.equal(validateTopup(4, cfg).ok, false);
  assert.equal(validateTopup(501, cfg).ok, false);
  assert.equal(validateTopup(10.005, cfg).ok, false);
  assert.equal(validateTopup("abc", cfg).ok, false);
  assert.equal(usdToCents(12.34), 1234);
  assert.equal(round6(0.1 + 0.2), 0.3);
});

test("stripe form encoding nests with brackets and skips empty values", () => {
  const body = decodeURIComponent(encodeForm({ mode: "payment", line_items: [{ quantity: 1, price_data: { currency: "usd" } }], metadata: { org_id: "x" }, skip: undefined, nothing: null, flag: true }));
  assert.equal(body, "mode=payment&line_items[0][quantity]=1&line_items[0][price_data][currency]=usd&metadata[org_id]=x&flag=true");
});

test("stripe signature: valid, tampered, wrong secret, stale, malformed, rotated secrets", () => {
  const secret = "whsec_fixture";
  const body = JSON.stringify({ id: "evt_1", type: "x" });
  const now = 1_800_000_000_000;
  const t = Math.floor(now / 1000);
  const good = signPayload(body, secret, t);
  assert.deepEqual(parseSignatureHeader(`t=${t},v1=${good},v0=zzz`), { t: String(t), v1: [good] });
  assert.equal(verifySignature(body, `t=${t},v1=${good}`, secret, { now }).ok, true);
  assert.equal(verifySignature(Buffer.from(body), `t=${t},v1=${good}`, secret, { now }).ok, true, "a Buffer body verifies the same");
  assert.equal(verifySignature(body + " ", `t=${t},v1=${good}`, secret, { now }).reason, "signature_mismatch");
  assert.equal(verifySignature(body, `t=${t},v1=${good}`, "whsec_other", { now }).reason, "signature_mismatch");
  assert.equal(verifySignature(body, `t=${t - 600},v1=${signPayload(body, secret, t - 600)}`, secret, { now }).reason, "timestamp_out_of_tolerance");
  assert.equal(verifySignature(body, "garbage", secret, { now }).reason, "malformed_header");
  assert.equal(verifySignature(body, `t=${t},v1=${good}`, "", { now }).reason, "no_secret");
  const rotated = `t=${t},v1=${"0".repeat(64)},v1=${good}`;
  assert.equal(verifySignature(body, rotated, secret, { now }).ok, true, "any one matching v1 is enough");
});

test("the auth limiter allows max hits per window, then waits, then recovers", () => {
  let clock = 0;
  const limiter = createLimiter({ windowMs: 1000, max: 2, now: () => clock });
  assert.equal(limiter.hit("a").allowed, true);
  assert.equal(limiter.hit("a").allowed, true);
  const blocked = limiter.hit("a");
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0 && blocked.retryAfterMs <= 1000);
  assert.equal(limiter.hit("b").allowed, true, "keys are independent");
  clock = 1500;
  assert.equal(limiter.hit("a").allowed, true);
});

test("role rules: who may do what", () => {
  assert.equal(can("owner", "billing.pay"), true);
  assert.equal(can("admin", "billing.pay"), false);
  assert.equal(can("admin", "billing.read"), true);
  assert.equal(can("member", "billing.read"), false);
  assert.equal(can("member", "members.view"), true);
  assert.equal(can("admin", "members.role"), false);
  assert.equal(can("nobody", "members.view"), false);
  assert.equal(can("owner", "unknown.action"), false);
  assert.ok(Object.keys(ACTION_ROLES).length >= 7);
  assert.equal(canInviteRole("owner", "admin"), true);
  assert.equal(canInviteRole("admin", "admin"), false);
  assert.equal(canInviteRole("admin", "member"), true);
  assert.equal(canInviteRole("member", "member"), false);
  assert.equal(canInviteRole("owner", "owner"), false);
  assert.equal(canRemove("owner", "admin", false), true);
  assert.equal(canRemove("admin", "member", false), true);
  assert.equal(canRemove("admin", "owner", false), false);
  assert.equal(canRemove("member", "member", false), false);
  assert.equal(canRemove("member", "member", true), true, "anyone can leave");
});

test("invitation status: pending, expired, accepted, revoked", () => {
  const now = new Date("2026-11-10T12:00:00Z");
  const future = new Date("2026-11-12T12:00:00Z");
  const past = new Date("2026-11-09T12:00:00Z");
  assert.equal(invitationStatus({ expires_at: future }, now), "pending");
  assert.equal(invitationStatus({ expires_at: past }, now), "expired");
  assert.equal(invitationStatus({ expires_at: future, accepted_at: past }, now), "accepted");
  assert.equal(invitationStatus({ expires_at: future, revoked_at: past }, now), "revoked");
  assert.equal(hashToken("abc").length, 64);
  assert.notEqual(hashToken("abc"), hashToken("abd"));
});

test("email templates are plain text with a subject and the link", () => {
  const vars = { amountUsd: 20, balanceUsd: 24.5, thresholdUsd: 1, billingUrl: "https://app.test/app/billing", url: "https://app.test/x", orgName: "Acme", inviterName: "Ada", role: "admin", days: 7, name: "Sam" };
  for (const [kind, make] of Object.entries(TEMPLATES)) {
    const mail = make(vars);
    assert.ok(mail.subject && mail.text, kind);
    assert.ok(!/<[a-z][^>]*>/i.test(mail.text), `${kind} has no HTML`);
  }
  assert.match(TEMPLATES.subscribed(vars).text, /\$20\.00/);
  assert.match(TEMPLATES.low_credit(vars).text, /app\/billing/);
  assert.match(TEMPLATES.invitation(vars).text, /an admin/);
});

test("subscription plans resolve monthly and yearly prices with optional overrides", () => {
  const catalog = listPlanCatalog({});
  assert.deepEqual(catalog.map((p) => p.id), ["starter", "growth", "scale"]);
  const m = resolveSubscriptionPlan("growth", "month", {});
  assert.equal(m.ok, true);
  assert.equal(m.amountUsd, 149);
  assert.equal(m.unitAmountCents, 14900);
  const y = resolveSubscriptionPlan("starter", "year", { STRIPE_PRICE_STARTER_YEAR: "price_yr_123" });
  assert.equal(y.ok, true);
  assert.equal(y.amountUsd, 490);
  assert.equal(y.priceId, "price_yr_123");
  assert.equal(resolveSubscriptionPlan("bogus", "month", {}).ok, false);
});

test("createSubscriptionCheckoutSession sends subscription mode and plan metadata", async () => {
  let captured = null;
  const mockFetch = async (url, init) => {
    captured = { url, body: decodeURIComponent(init.body) };
    return { ok: true, json: async () => ({ id: "cs_test_1", url: "https://checkout.stripe.com/pay/cs_test_1" }) };
  };
  const res = await createSubscriptionCheckoutSession(
    {
      orgId: "org-1",
      customerId: "cus_1",
      planId: "starter",
      planName: "Starter",
      interval: "month",
      unitAmountCents: 4900,
      successUrl: "https://app.citexl.com/app/billing?checkout=success",
      cancelUrl: "https://app.citexl.com/app/billing?checkout=cancelled",
    },
    { fetch: mockFetch, env: { STRIPE_SECRET_KEY: "sk_test_123" } }
  );
  assert.equal(res.status, "ok");
  assert.match(captured.body, /mode=subscription/);
  assert.match(captured.body, /\[unit_amount\]=4900/);
  assert.match(captured.body, /metadata\[plan_id\]=starter/);
  assert.match(captured.body, /subscription_data\[metadata\]\[plan_id\]=starter/);
});
