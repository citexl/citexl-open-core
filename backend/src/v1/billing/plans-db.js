import { query, one } from "../../db/index.js";
import { ApiError, badRequest, conflict, notFound } from "../core/errors.js";
import { usdToCents, SUBSCRIPTION_PLANS, round6 } from "./pricing.js";
import { stripeCall, stripeConfigured } from "./stripe.js";

/**
 * Plans, coupons, offers and grants as rows an admin edits in the app, linked to Stripe by id.
 * The plans table is the source of truth for what a plan costs, includes and trials; the static catalogue in pricing.js only seeds it.
 *
 *   listPlans / getPlan / resolvePlanForCheckout           reading, and what Checkout needs
 *   savePlan / syncPlanToStripe                             an admin's edits, and pushing them to Stripe (product and prices by lookup key)
 *   createCoupon / updateCoupon / syncCouponToStripe / validateCoupon / recordRedemption
 *   listOffers / saveOffer / deleteOffer / offersFor        banners, pop-ups and limit prompts
 *   grantPlan / revokeGrant / activeGrant                   a plan given to one organisation for a time
 * Every function that changes something takes the acting admin's user id and writes the audit log.
 */

const LIMIT_KEYS = { max_projects: "int", max_members: "int", ai_answers_per_month: "int", max_keywords: "int", keywords_daily: "int", keywords_weekly: "int", email_reveals: "int", crawl_tier: "tier" };
const TIERS = new Set(["free", "starter", "growth", "scale"]);
export const OFFER_LIMIT_KEYS = ["websites", "members", "keywords", "ai_answers", "email_reveals"];
const PLAN_ID = /^[a-z][a-z0-9_]{1,30}$/;

const num = (v) => (v === null || v === undefined || v === "" ? null : Number(v));
const audit = (actorId, action, entityType, entityId, before, after) =>
  query("INSERT INTO audit_log (actor_type, actor_id, action, entity_type, entity_id, before, after) VALUES ('user',$1,$2,$3,$4,$5,$6)", [actorId || null, action, entityType, String(entityId), before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null]).catch(() => {});

/* ---------- reading plans ---------- */

export function normalizePlan(r) {
  if (!r) return null;
  return {
    id: r.id, name: r.name, description: r.description || "",
    monthly_price_usd: Number(r.monthly_price_usd) || 0, yearly_price_usd: Number(r.yearly_price_usd) || 0,
    monthly_free_credit_usd: r.monthly_free_credit_usd === null ? null : Number(r.monthly_free_credit_usd),
    monthly_cap_usd: r.monthly_cap_usd === null ? null : Number(r.monthly_cap_usd),
    limits: r.limits || {}, trial_days: Number(r.trial_days) || 0, visible: r.visible !== false, badge: r.badge || null,
    features: Array.isArray(r.features) ? r.features : [], contact_sales: Boolean(r.contact_sales), cta_href: r.cta_href || null,
    yearly_months_free: Number(r.yearly_months_free ?? 2), active: r.active !== false, sort_order: Number(r.sort_order) || 0,
    stripe_product_id: r.stripe_product_id || null, stripe_price_month: r.stripe_price_month || null, stripe_price_year: r.stripe_price_year || null,
    updated_at: r.updated_at || null,
  };
}

/** Active plans in display order. `publicOnly` leaves out the ones an admin hid. */
export async function listPlans({ publicOnly = false, all = false } = {}) {
  const rows = await query(`SELECT * FROM plans ${all ? "" : "WHERE active = true"} ORDER BY sort_order, id`);
  return rows.map(normalizePlan).filter((p) => !publicOnly || p.visible);
}

export async function getPlan(id) {
  return normalizePlan(await one("SELECT * FROM plans WHERE id = $1", [id]));
}

/** What Checkout needs for a plan and interval: the price in cents and the Stripe price id when the plan is synced. */
export async function resolvePlanForCheckout(planId, interval = "month") {
  const plan = await getPlan(String(planId || "").trim().toLowerCase());
  if (!plan || !plan.active) return { ok: false, error: `Unknown plan "${planId}".` };
  if (plan.contact_sales) return { ok: false, error: `${plan.name} is set up by CiteXL. Contact us to start it.`, contact_sales: true, plan };
  const iv = String(interval).toLowerCase() === "year" ? "year" : "month";
  const amountUsd = iv === "year" ? plan.yearly_price_usd : plan.monthly_price_usd;
  if (!(amountUsd > 0)) return { ok: false, error: `${plan.name} has no ${iv}ly price yet.` };
  return { ok: true, plan, interval: iv, amountUsd, unitAmountCents: usdToCents(amountUsd), priceId: (iv === "year" ? plan.stripe_price_year : plan.stripe_price_month) || null };
}

/* ---------- saving plans ---------- */

function cleanLimits(limits) {
  if (limits === undefined) return undefined;
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) throw badRequest("Limits must be a list of named numbers.");
  const out = {};
  for (const [k, v] of Object.entries(limits)) {
    const kind = LIMIT_KEYS[k];
    if (!kind) throw badRequest(`"${k}" is not a limit CiteXL knows. Use: ${Object.keys(LIMIT_KEYS).join(", ")}.`);
    if (v === null || v === "") continue; // empty means the plan does not limit it
    if (kind === "tier") { if (!TIERS.has(String(v))) throw badRequest(`crawl_tier must be one of ${[...TIERS].join(", ")}.`); out[k] = String(v); continue; }
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 10_000_000) throw badRequest(`${k} must be a whole number of 0 or more, or empty for no limit.`);
    out[k] = n;
  }
  return out;
}

const money = (v, name, { min = 0 } = {}) => {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > 1_000_000) throw badRequest(`${name} must be a number of dollars.`);
  return Math.round(n * 100) / 100;
};

const PLAN_FIELDS = ["name", "description", "monthly_price_usd", "yearly_price_usd", "monthly_free_credit_usd", "monthly_cap_usd", "limits", "trial_days", "visible", "badge", "features", "contact_sales", "cta_href", "yearly_months_free", "active", "sort_order"];

/** Create (when `create`) or update a plan from an admin's form. Only known fields; every number is checked. Returns the saved plan. */
export async function savePlan(id, patch, actorId, { create = false } = {}) {
  const pid = String(id || "").trim().toLowerCase();
  if (!PLAN_ID.test(pid)) throw badRequest("A plan id is lowercase letters, numbers and underscores, starting with a letter.");
  const before = await getPlan(pid);
  if (create && before) throw conflict("A plan with that id already exists.");
  if (!create && !before) throw notFound("Plan");
  const p = patch || {};
  const v = {};
  if (p.name !== undefined) { v.name = String(p.name).trim().slice(0, 60); if (!v.name) throw badRequest("A plan needs a name."); }
  if (p.description !== undefined) v.description = String(p.description).trim().slice(0, 300);
  // A blank price is a price of nothing (the columns cannot be empty); the credit and the cap can be blank (no setting).
  v.monthly_price_usd = money(p.monthly_price_usd, "The monthly price");
  v.yearly_price_usd = money(p.yearly_price_usd, "The yearly price");
  for (const k of ["monthly_price_usd", "yearly_price_usd"]) if (v[k] === null) v[k] = 0;
  v.monthly_free_credit_usd = money(p.monthly_free_credit_usd, "The monthly credit");
  v.monthly_cap_usd = money(p.monthly_cap_usd, "The monthly spend cap");
  v.limits = cleanLimits(p.limits);
  if (p.trial_days !== undefined) { const n = Number(p.trial_days || 0); if (!Number.isInteger(n) || n < 0 || n > 90) throw badRequest("The trial is 0 to 90 whole days."); v.trial_days = n; }
  if (p.visible !== undefined) v.visible = Boolean(p.visible);
  if (p.active !== undefined) { v.active = Boolean(p.active); if (!v.active && pid === "free") throw badRequest("The Free plan cannot be switched off: it is where every new organisation starts."); }
  if (p.contact_sales !== undefined) v.contact_sales = Boolean(p.contact_sales);
  if (p.badge !== undefined) v.badge = String(p.badge || "").trim().slice(0, 40) || null;
  if (p.cta_href !== undefined) { const h = String(p.cta_href || "").trim(); if (h && !/^(https?:\/\/|mailto:|\/)/i.test(h)) throw badRequest("The link must start with https://, mailto: or /."); v.cta_href = h || null; }
  if (p.features !== undefined) {
    const list = Array.isArray(p.features) ? p.features : String(p.features || "").split("\n");
    v.features = list.map((s) => String(s).trim()).filter(Boolean).slice(0, 12).map((s) => s.slice(0, 120));
  }
  if (p.yearly_months_free !== undefined) { const n = Number(p.yearly_months_free); if (!Number.isInteger(n) || n < 0 || n > 6) throw badRequest("Months free on a yearly plan is 0 to 6."); v.yearly_months_free = n; }
  if (p.sort_order !== undefined) v.sort_order = Math.max(0, Math.min(1000, Math.round(Number(p.sort_order) || 0)));
  const keys = PLAN_FIELDS.filter((k) => v[k] !== undefined);
  if (create) {
    if (!v.name) throw badRequest("A plan needs a name.");
    const cols = ["id", ...keys];
    const vals = [pid, ...keys.map((k) => (k === "limits" || k === "features" ? JSON.stringify(v[k]) : v[k]))];
    await query(`INSERT INTO plans (${cols.join(",")}, updated_by) VALUES (${vals.map((_, i) => `$${i + 1}${["limits", "features"].includes(cols[i]) ? "::jsonb" : ""}`).join(",")}, $${vals.length + 1})`, [...vals, actorId || null]);
  } else if (keys.length) {
    const sets = keys.map((k, i) => `${k} = $${i + 2}${k === "limits" || k === "features" ? "::jsonb" : ""}`);
    await query(`UPDATE plans SET ${sets.join(", ")}, updated_at = now(), updated_by = $${keys.length + 2} WHERE id = $1`, [pid, ...keys.map((k) => (k === "limits" || k === "features" ? JSON.stringify(v[k]) : v[k])), actorId || null]);
  }
  const saved = await getPlan(pid);
  await audit(actorId, create ? "plan.created" : "plan.updated", "plan", pid, before, saved);
  return saved;
}

/* ---------- Stripe: plans ---------- */

const stripeOk = (r, what) => {
  if (r.status === "ok") return r.data;
  if (r.status === "not_configured") throw new ApiError(501, "not_configured", "Stripe is not connected on this server yet (STRIPE_SECRET_KEY is not set).");
  throw new ApiError(502, "stripe_error", `${what}: ${r.error || r.code || "Stripe did not accept the request"}`);
};

async function ensurePrice(plan, productId, interval, deps) {
  const lookup = `citexl_${plan.id}_${interval}`;
  const cents = usdToCents(interval === "year" ? plan.yearly_price_usd : plan.monthly_price_usd);
  const list = stripeOk(await stripeCall("GET", "/prices", { lookup_keys: [lookup], active: true, limit: 1 }, deps), `price ${lookup}`);
  const current = list.data?.[0];
  if (current && Number(current.unit_amount) === cents && current.currency === "usd") return { id: current.id, created: false };
  const created = stripeOk(await stripeCall("POST", "/prices", { product: productId, currency: "usd", unit_amount: cents, lookup_key: lookup, transfer_lookup_key: true, recurring: { interval }, metadata: { plan_id: plan.id, interval }, nickname: `${plan.name} ${interval === "year" ? "yearly" : "monthly"}` }, deps), `price ${lookup}`);
  return { id: created.id, created: true };
}

/**
 * Pushes one plan to Stripe: the product (created once, name and description kept in step), and a monthly and a yearly price found by
 * lookup key. A changed amount makes a new price that takes over the key; people already subscribed keep the price they signed up at.
 * Stores the ids on the plan. Needs STRIPE_SECRET_KEY. Returns what was created or reused.
 */
export async function syncPlanToStripe(planId, actorId, deps = {}) {
  const plan = await getPlan(planId);
  if (!plan) throw notFound("Plan");
  if (plan.contact_sales) throw conflict(`${plan.name} is a contact-sales plan, so it has nothing to sync to Stripe.`);
  if (!(plan.monthly_price_usd > 0)) throw badRequest("Set a monthly price before syncing to Stripe.");
  if (!deps.fetch && !stripeConfigured(deps.env)) stripeOk({ status: "not_configured" });
  const productId = plan.stripe_product_id || `citexl_${plan.id}`;
  const found = await stripeCall("GET", `/products/${productId}`, null, deps);
  if (found.status === "ok") stripeOk(await stripeCall("POST", `/products/${productId}`, { name: `CiteXL ${plan.name}`, description: plan.description || undefined, active: true }, deps), "product");
  else stripeOk(await stripeCall("POST", "/products", { id: productId, name: `CiteXL ${plan.name}`, description: plan.description || undefined, metadata: { plan_id: plan.id } }, deps), "product");
  const month = await ensurePrice(plan, productId, "month", deps);
  const year = plan.yearly_price_usd > 0 ? await ensurePrice(plan, productId, "year", deps) : null;
  await query("UPDATE plans SET stripe_product_id = $2, stripe_price_month = $3, stripe_price_year = $4, updated_at = now(), updated_by = $5 WHERE id = $1", [plan.id, productId, month.id, year?.id || null, actorId || null]);
  await audit(actorId, "plan.synced_to_stripe", "plan", plan.id, null, { product: productId, month: month.id, year: year?.id || null });
  return { plan_id: plan.id, product: productId, month: month.id, year: year?.id || null, created: { month: month.created, year: Boolean(year?.created) } };
}

/* ---------- coupons ---------- */

export const normalizeCoupon = (r) => r && ({
  id: r.id, code: r.code, name: r.name, percent_off: r.percent_off === null ? null : Number(r.percent_off), amount_off_usd: r.amount_off_usd === null ? null : Number(r.amount_off_usd),
  duration: r.duration, duration_months: r.duration_months, max_redemptions: r.max_redemptions, redeemed_count: r.redeemed_count, redeem_by: r.redeem_by,
  plan_ids: r.plan_ids || [], first_time_only: r.first_time_only, active: r.active, stripe_coupon_id: r.stripe_coupon_id, stripe_promotion_code_id: r.stripe_promotion_code_id, notes: r.notes || "", created_at: r.created_at,
});

export const listCoupons = async () => (await query("SELECT * FROM coupons ORDER BY created_at DESC")).map(normalizeCoupon);

const TERMS = ["percent_off", "amount_off_usd", "duration", "duration_months"];

function cleanCoupon(p, { create }) {
  const v = {};
  if (p.code !== undefined || create) {
    v.code = String(p.code || "").trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{2,30}$/.test(v.code)) throw badRequest("A code is 3 to 31 letters, numbers, dashes or underscores.");
  }
  if (p.name !== undefined || create) { v.name = String(p.name || v.code || "").trim().slice(0, 80); if (!v.name) throw badRequest("A coupon needs a name."); }
  if (p.percent_off !== undefined || p.amount_off_usd !== undefined || create) {
    const pct = num(p.percent_off); const amt = num(p.amount_off_usd);
    if ((pct === null) === (amt === null)) throw badRequest("Give either a percent off or a dollar amount off, not both and not neither.");
    if (pct !== null && !(pct > 0 && pct <= 100)) throw badRequest("Percent off is more than 0 and at most 100.");
    if (amt !== null && !(amt > 0)) throw badRequest("The amount off must be more than 0 dollars.");
    v.percent_off = pct; v.amount_off_usd = amt === null ? null : Math.round(amt * 100) / 100;
  }
  if (p.duration !== undefined || create) {
    v.duration = ["once", "repeating", "forever"].includes(p.duration) ? p.duration : "once";
    v.duration_months = v.duration === "repeating" ? Math.round(Number(p.duration_months)) : null;
    if (v.duration === "repeating" && !(v.duration_months > 0 && v.duration_months <= 36)) throw badRequest("A repeating coupon lasts 1 to 36 months.");
  }
  if (p.max_redemptions !== undefined) { const n = num(p.max_redemptions); if (n !== null && !(Number.isInteger(n) && n > 0)) throw badRequest("The redemption limit is a whole number of 1 or more, or empty."); v.max_redemptions = n; }
  if (p.redeem_by !== undefined) { v.redeem_by = p.redeem_by ? new Date(p.redeem_by) : null; if (v.redeem_by && Number.isNaN(v.redeem_by.getTime())) throw badRequest("The last day to use the code is not a date."); }
  if (p.plan_ids !== undefined) v.plan_ids = (Array.isArray(p.plan_ids) ? p.plan_ids : String(p.plan_ids || "").split(",")).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  if (p.first_time_only !== undefined) v.first_time_only = Boolean(p.first_time_only);
  if (p.active !== undefined) v.active = Boolean(p.active);
  if (p.notes !== undefined) v.notes = String(p.notes || "").slice(0, 500);
  return v;
}

export async function createCoupon(p, actorId) {
  const v = cleanCoupon(p || {}, { create: true });
  if (await one("SELECT 1 AS x FROM coupons WHERE upper(code) = $1", [v.code])) throw conflict("A coupon with that code already exists.");
  const cols = Object.keys(v);
  const row = await one(`INSERT INTO coupons (${cols.join(",")}, created_by) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")}, $${cols.length + 1}) RETURNING *`, [...cols.map((k) => v[k]), actorId || null]);
  const saved = normalizeCoupon(row);
  await audit(actorId, "coupon.created", "coupon", saved.id, null, saved);
  return saved;
}

/** Edits a coupon. Once it is in Stripe its terms (amount, duration) cannot change: Stripe does not allow it, so make a new coupon. */
export async function updateCoupon(id, p, actorId) {
  const cur = normalizeCoupon(await one("SELECT * FROM coupons WHERE id = $1", [id]));
  if (!cur) throw notFound("Coupon");
  const v = cleanCoupon({ ...p, code: undefined }, { create: false });
  if (cur.stripe_coupon_id && TERMS.some((k) => k in v && String(v[k] ?? "") !== String(cur[k] ?? ""))) {
    throw conflict("This coupon is already in Stripe, and Stripe does not allow changing what it gives. Switch it off and make a new coupon.");
  }
  const cols = Object.keys(v);
  if (cols.length) await query(`UPDATE coupons SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1`, [id, ...cols.map((k) => v[k])]);
  const saved = normalizeCoupon(await one("SELECT * FROM coupons WHERE id = $1", [id]));
  // Switching off, or a new end date or limit, reaches Stripe's promotion code too.
  if (saved.stripe_promotion_code_id && ("active" in v || "max_redemptions" in v || "redeem_by" in v) && stripeConfigured()) {
    await stripeCall("POST", `/promotion_codes/${saved.stripe_promotion_code_id}`, { active: saved.active }).catch(() => {});
  }
  await audit(actorId, "coupon.updated", "coupon", id, cur, saved);
  return saved;
}

/** Creates the Stripe coupon and the promotion code a customer types, limited to the plans' Stripe products when plans are named. */
export async function syncCouponToStripe(id, actorId, deps = {}) {
  const c = normalizeCoupon(await one("SELECT * FROM coupons WHERE id = $1", [id]));
  if (!c) throw notFound("Coupon");
  if (c.stripe_coupon_id && c.stripe_promotion_code_id) return { coupon: c.stripe_coupon_id, promotion_code: c.stripe_promotion_code_id, created: false };
  if (!deps.fetch && !stripeConfigured(deps.env)) stripeOk({ status: "not_configured" });
  let products;
  if (c.plan_ids.length) {
    const rows = await query("SELECT id, stripe_product_id FROM plans WHERE id = ANY($1::text[])", [c.plan_ids]);
    const missing = c.plan_ids.filter((p) => !rows.find((r) => r.id === p && r.stripe_product_id));
    if (missing.length) throw conflict(`Sync these plans to Stripe first: ${missing.join(", ")}.`);
    products = rows.map((r) => r.stripe_product_id);
  }
  let couponId = c.stripe_coupon_id;
  if (!couponId) {
    const made = stripeOk(await stripeCall("POST", "/coupons", {
      name: c.name, duration: c.duration, ...(c.duration === "repeating" ? { duration_in_months: c.duration_months } : {}),
      ...(c.percent_off !== null ? { percent_off: c.percent_off } : { amount_off: usdToCents(c.amount_off_usd), currency: "usd" }),
      ...(products ? { applies_to: { products } } : {}), metadata: { citexl_coupon_id: c.id },
    }, deps), "coupon");
    couponId = made.id;
    await query("UPDATE coupons SET stripe_coupon_id = $2, updated_at = now() WHERE id = $1", [c.id, couponId]);
  }
  const promo = stripeOk(await stripeCall("POST", "/promotion_codes", {
    coupon: couponId, code: c.code, active: c.active,
    ...(c.max_redemptions ? { max_redemptions: c.max_redemptions } : {}), ...(c.redeem_by ? { expires_at: Math.floor(new Date(c.redeem_by).getTime() / 1000) } : {}),
    ...(c.first_time_only ? { restrictions: { first_time_transaction: true } } : {}),
  }, deps), "promotion code");
  await query("UPDATE coupons SET stripe_promotion_code_id = $2, updated_at = now() WHERE id = $1", [c.id, promo.id]);
  await audit(actorId, "coupon.synced_to_stripe", "coupon", c.id, null, { coupon: couponId, promotion_code: promo.id });
  return { coupon: couponId, promotion_code: promo.id, created: true };
}

/** Is this code usable by this organisation for this plan? Returns {ok, coupon} or {ok:false, error} in words the customer can act on. */
export async function validateCoupon(code, { orgId, planId, now = new Date() }) {
  const c = normalizeCoupon(await one("SELECT * FROM coupons WHERE upper(code) = $1", [String(code || "").trim().toUpperCase()]));
  if (!c || !c.active) return { ok: false, error: "That code is not valid." };
  if (c.redeem_by && new Date(c.redeem_by) < now) return { ok: false, error: "That code has expired." };
  if (c.max_redemptions && c.redeemed_count >= c.max_redemptions) return { ok: false, error: "That code has been used the most times it can be." };
  if (c.plan_ids.length && !c.plan_ids.includes(planId)) return { ok: false, error: `That code works on ${c.plan_ids.join(", ")}, not on this plan.` };
  if (await one("SELECT 1 AS x FROM coupon_redemptions WHERE coupon_id = $1 AND org_id = $2", [c.id, orgId])) return { ok: false, error: "Your organisation has already used that code." };
  if (c.first_time_only && (await one("SELECT 1 AS x FROM customers WHERE org_id = $1 AND (provider_subscription_id IS NOT NULL OR trial_used)", [orgId]))) return { ok: false, error: "That code is for new subscribers only." };
  if (!c.stripe_promotion_code_id) return { ok: false, error: "That code cannot be used yet. Try again soon." };
  return { ok: true, coupon: c };
}

/** What a code gives, as one sentence for the plan card. */
export const describeCoupon = (c) => `${c.percent_off !== null ? `${Number(c.percent_off)}% off` : `$${Number(c.amount_off_usd)} off`}${c.duration === "forever" ? " for as long as you stay" : c.duration === "repeating" ? ` for ${c.duration_months} months` : " the first payment"}`;

/** Records a coupon used at checkout, once per organisation, and counts it. Safe to repeat. */
export async function recordRedemption(couponId, orgId, planId, subscriptionId) {
  if (!couponId) return false;
  const row = await one("INSERT INTO coupon_redemptions (coupon_id, org_id, plan_id, stripe_subscription_id) VALUES ($1,$2,$3,$4) ON CONFLICT (coupon_id, org_id) DO NOTHING RETURNING id", [couponId, orgId, planId || null, subscriptionId || null]);
  if (!row) return false;
  await query("UPDATE coupons SET redeemed_count = redeemed_count + 1 WHERE id = $1", [couponId]);
  await query("UPDATE customers SET coupon_id = $2 WHERE org_id = $1", [orgId, couponId]);
  return true;
}

/* ---------- offers ---------- */

const OFFER_COLS = ["name", "kind", "title", "body", "cta_label", "cta_plan_id", "cta_href", "coupon_id", "audience_plans", "limit_key", "starts_at", "ends_at", "dismissible", "priority", "active"];

function cleanOffer(p, { create }) {
  const v = {};
  if (p.name !== undefined || create) { v.name = String(p.name || p.title || "").trim().slice(0, 80); if (!v.name) throw badRequest("An offer needs a name (only your team sees it)."); }
  if (p.kind !== undefined || create) { v.kind = ["banner", "popup", "limit_prompt"].includes(p.kind) ? p.kind : "banner"; }
  if (p.title !== undefined || create) { v.title = String(p.title || "").trim().slice(0, 100); if (!v.title) throw badRequest("An offer needs a title."); }
  if (p.body !== undefined) v.body = String(p.body || "").trim().slice(0, 400);
  if (p.cta_label !== undefined) v.cta_label = String(p.cta_label || "See plans").trim().slice(0, 40) || "See plans";
  if (p.cta_plan_id !== undefined) v.cta_plan_id = String(p.cta_plan_id || "").trim().toLowerCase() || null;
  if (p.cta_href !== undefined) { const h = String(p.cta_href || "").trim(); if (h && !/^(https?:\/\/|mailto:|\/)/i.test(h)) throw badRequest("The link must start with https://, mailto: or /."); v.cta_href = h || null; }
  if (p.coupon_id !== undefined) v.coupon_id = p.coupon_id || null;
  if (p.audience_plans !== undefined) v.audience_plans = (Array.isArray(p.audience_plans) ? p.audience_plans : String(p.audience_plans || "").split(",")).map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  if (p.limit_key !== undefined) { const k = String(p.limit_key || "").trim(); if (k && !OFFER_LIMIT_KEYS.includes(k)) throw badRequest(`The limit must be one of ${OFFER_LIMIT_KEYS.join(", ")}.`); v.limit_key = k || null; }
  for (const k of ["starts_at", "ends_at"]) if (p[k] !== undefined) { v[k] = p[k] ? new Date(p[k]) : null; if (v[k] && Number.isNaN(v[k].getTime())) throw badRequest("A date is not valid."); }
  if (p.dismissible !== undefined) v.dismissible = Boolean(p.dismissible);
  if (p.priority !== undefined) v.priority = Math.max(-100, Math.min(100, Math.round(Number(p.priority) || 0)));
  if (p.active !== undefined) v.active = Boolean(p.active);
  const kind = v.kind;
  if (kind === "limit_prompt" && !v.limit_key && create) throw badRequest("A limit prompt needs the limit it is shown for.");
  if (v.starts_at && v.ends_at && v.ends_at <= v.starts_at) throw badRequest("The end must be after the start.");
  return v;
}

export const listOffers = async () => query("SELECT o.*, c.code AS coupon_code FROM offers o LEFT JOIN coupons c ON c.id = o.coupon_id ORDER BY o.active DESC, o.priority DESC, o.created_at DESC");

export async function saveOffer(id, p, actorId) {
  const create = !id;
  const v = cleanOffer(p || {}, { create });
  const cols = OFFER_COLS.filter((k) => v[k] !== undefined);
  let row;
  if (create) row = await one(`INSERT INTO offers (${cols.join(",")}, created_by) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")}, $${cols.length + 1}) RETURNING *`, [...cols.map((k) => v[k]), actorId || null]);
  else {
    if (!(await one("SELECT 1 AS x FROM offers WHERE id = $1", [id]))) throw notFound("Offer");
    if (cols.length) await query(`UPDATE offers SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(", ")}, updated_at = now() WHERE id = $1`, [id, ...cols.map((k) => v[k])]);
    row = await one("SELECT * FROM offers WHERE id = $1", [id]);
  }
  await audit(actorId, create ? "offer.created" : "offer.updated", "offer", row.id, null, row);
  return row;
}

export async function deleteOffer(id, actorId) {
  const row = await one("DELETE FROM offers WHERE id = $1 RETURNING id, name", [id]);
  if (!row) throw notFound("Offer");
  await audit(actorId, "offer.deleted", "offer", id, row, null);
  return row;
}

/**
 * The offers one organisation should see now: active, inside their dates, for the plan it is on. `kind` narrows to banner, popup or
 * limit_prompt; `limitKey` picks the prompt for one limit. Highest priority first. Includes the coupon code and what the plan card says.
 */
export async function offersFor(orgId, { kind = null, limitKey = null, planId = "free", now = new Date() } = {}) {
  const rows = await query(
    `SELECT o.id, o.kind, o.title, o.body, o.cta_label, o.cta_plan_id, o.cta_href, o.dismissible, o.limit_key, o.priority, c.code AS coupon_code, c.percent_off, c.amount_off_usd, c.duration, c.duration_months
       FROM offers o LEFT JOIN coupons c ON c.id = o.coupon_id AND c.active
      WHERE o.active AND (o.starts_at IS NULL OR o.starts_at <= $1) AND (o.ends_at IS NULL OR o.ends_at > $1)
        AND (cardinality(o.audience_plans) = 0 OR $2 = ANY(o.audience_plans))
        AND ($3::text IS NULL OR o.kind = $3) AND ($4::text IS NULL OR o.limit_key = $4)
      ORDER BY o.priority DESC, o.created_at DESC LIMIT 5`,
    [now, planId, kind, limitKey]
  );
  return rows.map((o) => ({ ...o, coupon: o.coupon_code ? describeCoupon({ percent_off: o.percent_off, amount_off_usd: o.amount_off_usd, duration: o.duration, duration_months: o.duration_months }) : null }));
}

/* ---------- grants ---------- */

export async function activeGrant(orgId, now = new Date()) {
  return one("SELECT g.*, p.name AS plan_name FROM plan_grants g JOIN plans p ON p.id = g.plan_id WHERE g.org_id = $1 AND g.revoked_at IS NULL AND g.starts_at <= $2 AND g.ends_at > $2 ORDER BY p.sort_order DESC, g.ends_at DESC LIMIT 1", [orgId, now]);
}

export async function listGrants({ orgId = null, activeOnly = true } = {}) {
  return query(
    `SELECT g.*, p.name AS plan_name, o.name AS org_name FROM plan_grants g JOIN plans p ON p.id = g.plan_id JOIN organizations o ON o.id = g.org_id
      WHERE ($1::uuid IS NULL OR g.org_id = $1) AND (NOT $2 OR (g.revoked_at IS NULL AND g.ends_at > now())) ORDER BY g.ends_at DESC LIMIT 200`,
    [orgId, activeOnly]
  );
}

/** Gives an organisation a plan's limits for `days` days (or until `endsAt`) with no payment. A reason is required, so the list explains itself. */
export async function grantPlan(orgId, planId, { days = null, endsAt = null, reason = "" }, actorId) {
  const plan = await getPlan(String(planId || "").toLowerCase());
  if (!plan || !plan.active) throw badRequest("Pick a plan that exists.");
  if (!(await one("SELECT 1 AS x FROM organizations WHERE id = $1", [orgId]))) throw notFound("Organisation");
  const why = String(reason || "").trim().slice(0, 200);
  if (!why) throw badRequest("Say why (for example the partner or pilot), so the list explains itself.");
  const end = endsAt ? new Date(endsAt) : new Date(Date.now() + Math.round(Number(days)) * 86400_000);
  if (Number.isNaN(end.getTime()) || end <= new Date()) throw badRequest("Give a number of days, or an end date in the future.");
  if (end.getTime() - Date.now() > 800 * 86400_000) throw badRequest("A grant is at most two years.");
  const row = await one("INSERT INTO plan_grants (org_id, plan_id, ends_at, reason, granted_by) VALUES ($1,$2,$3,$4,$5) RETURNING *", [orgId, plan.id, end, why, actorId || null]);
  await audit(actorId, "plan.granted", "organization", orgId, null, row);
  return row;
}

export async function revokeGrant(grantId, actorId) {
  const row = await one("UPDATE plan_grants SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING *", [grantId]);
  if (!row) throw notFound("Grant");
  await audit(actorId, "plan.grant_revoked", "organization", row.org_id, null, row);
  return row;
}

/** Seeds missing plan rows from the static catalogue (a fresh database). Never overwrites a row. */
export async function ensureCatalogPlans() {
  for (const p of Object.values(SUBSCRIPTION_PLANS)) {
    await query("INSERT INTO plans (id, name, description, monthly_price_usd, yearly_price_usd, monthly_free_credit_usd, monthly_cap_usd, limits) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING", [p.id, p.name, p.description, p.monthly_price_usd, p.yearly_price_usd, p.monthly_free_credit_usd, p.monthly_cap_usd, JSON.stringify(p.limits)]);
  }
  return round6(0);
}
