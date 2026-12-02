/**
 * Billing arithmetic and settings. Pure functions only (no database, no network) so the maths can be tested on its own.
 *
 * The model is pay as you go: what a customer is charged for a call is the vendor's real cost plus a markup,
 * billed = vendor_cost x (1 + BILLING_MARKUP_PCT / 100). Each organisation gets a free credit every calendar month
 * (it does not roll over) and can add paid credit. Every number below is a placeholder the owner sets in the environment.
 *
 *   BILLING_ENABLED         default false. Off means nothing is metered, no credit is checked, nothing is charged.
 *   BILLING_MARKUP_PCT      default 30
 *   BILLING_FREE_CREDIT_USD default 5 (monthly)
 *   BILLING_LOW_CREDIT_USD  default 1 (the "running low" threshold)
 *   BILLING_MIN_TOPUP_USD   default 5
 *   BILLING_MAX_TOPUP_USD   default 500
 *   BILLING_EXEMPT_ORG_IDS  optional comma list of organisation ids that are never metered or refused (internal accounts)
 */

const num = (value, fallback, { min = 0, max = Infinity } = {}) => {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

/** Money is kept to six decimals (the precision of usage_events.cost), never rounded up to cents. */
export const round6 = (n) => Math.round((Number(n) || 0) * 1e6) / 1e6;

export function billingConfig(env = process.env) {
  return {
    enabled: ["true", "1", "yes"].includes(String(env.BILLING_ENABLED || "").trim().toLowerCase()),
    markupPct: num(env.BILLING_MARKUP_PCT, 30, { max: 1000 }),
    freeCreditUsd: num(env.BILLING_FREE_CREDIT_USD, 5),
    lowCreditUsd: num(env.BILLING_LOW_CREDIT_USD, 1),
    minTopupUsd: num(env.BILLING_MIN_TOPUP_USD, 5, { min: 0.5 }),
    maxTopupUsd: num(env.BILLING_MAX_TOPUP_USD, 500, { min: 1 }),
    exemptOrgIds: String(env.BILLING_EXEMPT_ORG_IDS || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  };
}

export const billingEnabled = (env = process.env) => billingConfig(env).enabled;
export const isExempt = (orgId, cfg = billingConfig()) => cfg.exemptOrgIds.includes(String(orgId || "").toLowerCase());

/** What the customer is billed for a call whose real cost was `vendorCostUsd`. Bad input prices as zero. */
export function priceOf(vendorCostUsd, cfg = billingConfig()) {
  const cost = Number(vendorCostUsd);
  if (!Number.isFinite(cost) || cost <= 0) return 0;
  const markup = Number.isFinite(cfg?.markupPct) ? cfg.markupPct : 30;
  return round6(cost * (1 + markup / 100));
}

/** The monthly free credit for a plan row (a NULL on the plan means the global setting). */
export function freeCreditFor(plan, cfg = billingConfig()) {
  const own = plan?.monthly_free_credit_usd;
  if (own !== undefined && own !== null && Number.isFinite(Number(own))) return round6(Number(own));
  return round6(cfg.freeCreditUsd);
}

/** A debit comes out of the month's free credit first, then out of paid credit. */
export function splitDebit(billedUsd, freeRemainingUsd) {
  const billed = Math.max(0, Number(billedUsd) || 0);
  const free = Math.min(billed, Math.max(0, Number(freeRemainingUsd) || 0));
  return { free: round6(free), paid: round6(billed - free) };
}

export const isLowCredit = (balanceUsd, cfg = billingConfig()) => Number(balanceUsd) < cfg.lowCreditUsd;

/** Would a balance cover an estimated vendor cost once the markup is added? */
export function coversEstimate(balanceUsd, vendorEstimateUsd, cfg = billingConfig()) {
  const required = priceOf(vendorEstimateUsd, cfg);
  const balance = round6(balanceUsd);
  return { ok: required <= 0 || balance + 1e-9 >= required, balance, required, shortfall: round6(Math.max(0, required - balance)) };
}

/** YYYY-MM of a date in UTC, the same key usage_ledger uses. */
export const periodKey = (d = new Date()) => new Date(d).toISOString().slice(0, 7);

export function previousPeriod(period) {
  const [y, m] = period.split("-").map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** {key, start, end}: start inclusive, end exclusive (the first instant of the next month), both ISO strings in UTC. */
export function periodBounds(period = periodKey()) {
  const [y, m] = period.split("-").map(Number);
  const start = new Date(Date.UTC(y, m - 1, 1));
  const end = new Date(Date.UTC(y, m, 1));
  return { key: period, start: start.toISOString(), end: end.toISOString() };
}

export const usdToCents = (usd) => Math.round((Number(usd) || 0) * 100);

/**
 * Subscription plan catalog, with the limits that crawl/tiers.js applies.
 * Optional env overrides:
 *   STRIPE_PRICE_<PLAN>_MONTH / STRIPE_PRICE_<PLAN>_YEAR  (Stripe Price IDs if pre-created in Stripe Dashboard)
 *   BILLING_PRICE_<PLAN>_USD                              (Monthly USD price override; yearly = 10x monthly = 2 months free)
 */
export const SUBSCRIPTION_PLANS = {
  starter: {
    id: "starter",
    name: "Starter",
    description: "One site, run by its owner.",
    monthly_price_usd: 49,
    yearly_price_usd: 490,
    monthly_free_credit_usd: 10,
    monthly_cap_usd: 25,
    limits: { crawl_tier: "starter", max_projects: 1, max_members: 2 },
  },
  growth: {
    id: "growth",
    name: "Growth",
    description: "A small team or agency with several sites.",
    monthly_price_usd: 149,
    yearly_price_usd: 1490,
    monthly_free_credit_usd: 25,
    monthly_cap_usd: 75,
    limits: { crawl_tier: "growth", max_projects: 5, max_members: 5 },
  },
  scale: {
    id: "scale",
    name: "Scale",
    description: "Agencies and large sites.",
    monthly_price_usd: 499,
    yearly_price_usd: 4990,
    monthly_free_credit_usd: 75,
    monthly_cap_usd: 250,
    limits: { crawl_tier: "scale", max_projects: 20, max_members: 15 },
  },
};

export function listPlanCatalog(env = process.env) {
  return Object.values(SUBSCRIPTION_PLANS).map((p) => {
    const monthlyOverride = num(env[`BILLING_PRICE_${p.id.toUpperCase()}_USD`], p.monthly_price_usd, { min: 1 });
    const yearlyOverride = num(env[`BILLING_PRICE_${p.id.toUpperCase()}_YEAR_USD`], monthlyOverride * 10, { min: 1 });
    return {
      ...p,
      monthly_price_usd: monthlyOverride,
      yearly_price_usd: yearlyOverride,
      stripe_price_month: String(env[`STRIPE_PRICE_${p.id.toUpperCase()}_MONTH`] || "").trim() || null,
      stripe_price_year: String(env[`STRIPE_PRICE_${p.id.toUpperCase()}_YEAR`] || "").trim() || null,
    };
  });
}

export function resolveSubscriptionPlan(planId, interval = "month", env = process.env) {
  const id = String(planId || "").trim().toLowerCase();
  const billingInterval = String(interval || "month").trim().toLowerCase() === "year" ? "year" : "month";
  const plan = listPlanCatalog(env).find((p) => p.id === id);
  if (!plan) return { ok: false, error: `Unknown plan "${planId}". Choose starter, growth or scale.` };
  const amountUsd = billingInterval === "year" ? plan.yearly_price_usd : plan.monthly_price_usd;
  const priceId = billingInterval === "year" ? plan.stripe_price_year : plan.stripe_price_month;
  return {
    ok: true,
    plan,
    interval: billingInterval,
    amountUsd,
    unitAmountCents: usdToCents(amountUsd),
    priceId,
  };
}

/** Checks a requested top-up amount against the configured limits. Whole cents only. */
export function validateTopup(amountUsd, cfg = billingConfig()) {
  const amount = Number(amountUsd);
  if (!Number.isFinite(amount)) return { ok: false, error: "Enter an amount in dollars." };
  if (Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6) return { ok: false, error: "Use whole cents, for example 25 or 12.50." };
  if (amount < cfg.minTopupUsd) return { ok: false, error: `The smallest top-up is $${cfg.minTopupUsd}.` };
  if (amount > cfg.maxTopupUsd) return { ok: false, error: `The largest top-up is $${cfg.maxTopupUsd}.` };
  return { ok: true, amount: Math.round(amount * 100) / 100 };
}

/** Stripe Tax on Checkout: on only when BILLING_TAX_ENABLED is true (set it once Stripe Tax is set up). Used by stripe.js. */
export const taxEnabled = (env = process.env) => ["true", "1", "yes"].includes(String(env.BILLING_TAX_ENABLED || "").trim().toLowerCase());

/** Days a failed payment is given before paid work pauses. */
export const graceDays = (env = process.env) => num(env.BILLING_GRACE_DAYS, 7, { min: 0, max: 60 });

/** Where a customer stands on a failed payment: past due, and whether the grace period has run out (paid work is then paused). */
export function pastDueState(customer, { now = new Date(), grace = graceDays() } = {}) {
  if (customer?.status !== "past_due") return { past_due: false, blocked: false, grace_ends_at: null, days_left: null };
  const since = customer.past_due_since ? new Date(customer.past_due_since) : new Date(now);
  const ends = new Date(since.getTime() + grace * 86400_000);
  const blocked = now.getTime() >= ends.getTime();
  return { past_due: true, blocked, grace_ends_at: ends.toISOString(), days_left: blocked ? 0 : Math.max(0, Math.ceil((ends.getTime() - now.getTime()) / 86400_000)) };
}

/** The wording shown when a plan quota stops an action. `ctx` is {plan name, limit, used, adding, resetsAt}. */
export function planLimitMessage(key, { plan = "current", limit, used, adding = 1, resetsAt = null } = {}) {
  const reset = resetsAt ? ` It resets on ${new Date(resetsAt).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}.` : "";
  if (key === "email_reveals") {
    return limit === 0
      ? `Email lookups are not included in the ${plan} plan. Upgrade to find contact emails.`
      : `The ${plan} plan includes ${limit} email lookups a month and ${used} are used.${reset} Upgrade for more.`;
  }
  if (key === "ai_answers") {
    const left = Math.max(0, limit - used);
    return `This run needs ${adding} AI answers and the ${plan} plan has ${left} left this month (${limit} in all).${reset} Run fewer questions or engines, or upgrade.`;
  }
  if (key === "keywords") {
    const left = Math.max(0, limit - used);
    return `The ${plan} plan tracks up to ${limit} keywords and ${used} are tracked, so ${adding > left ? `only ${left} more fit` : "there is no room"}. Remove some, or upgrade.`;
  }
  return `The ${plan} plan limit was reached. Upgrade to continue.`;
}

/**
 * Which plan and interval a Stripe subscription item is, so a change made in the Stripe customer portal updates the plan here.
 * Tries, in order: the price's lookup key (citexl_<plan>_<month|year>), a configured STRIPE_PRICE_* id, the price's own plan_id
 * metadata, then the amount and interval against the catalog. Returns {plan_id, interval} or null.
 */
export function planFromStripePrice(price, env = process.env, plans = []) {
  if (!price) return null;
  const catalog = listPlanCatalog(env);
  // The plans an admin has synced to Stripe: their price ids are the surest match.
  for (const p of plans) {
    if (price.id && price.id === p.stripe_price_month) return { plan_id: p.id, interval: "month" };
    if (price.id && price.id === p.stripe_price_year) return { plan_id: p.id, interval: "year" };
  }
  const m = /^citexl_([a-z0-9]+)_(month|year)$/.exec(String(price.lookup_key || ""));
  if (m && (catalog.some((p) => p.id === m[1]) || plans.some((p) => p.id === m[1]))) return { plan_id: m[1], interval: m[2] };
  for (const p of catalog) {
    if (price.id && price.id === p.stripe_price_month) return { plan_id: p.id, interval: "month" };
    if (price.id && price.id === p.stripe_price_year) return { plan_id: p.id, interval: "year" };
  }
  const meta = String(price.metadata?.plan_id || "").toLowerCase();
  if (meta && (catalog.some((p) => p.id === meta) || plans.some((p) => p.id === meta))) return { plan_id: meta, interval: price.recurring?.interval === "year" ? "year" : "month" };
  const cents = Number(price.unit_amount);
  const interval = price.recurring?.interval === "year" ? "year" : price.recurring?.interval === "month" ? "month" : null;
  if (Number.isFinite(cents) && interval) {
    const hit = catalog.find((p) => usdToCents(interval === "year" ? p.yearly_price_usd : p.monthly_price_usd) === cents);
    if (hit) return { plan_id: hit.id, interval };
  }
  return null;
}

/**
 * A plan's limits object, read into the quotas the app enforces. A quota a plan leaves out is null: not limited.
 * keywords_daily and keywords_weekly are both "keywords tracked"; the name says how often they are checked.
 */
export function quotasOf(limits = {}) {
  const l = limits || {};
  const keywords = quotaNumber(l.max_keywords ?? l.keywords_daily ?? l.keywords_weekly);
  return {
    ai_answers: quotaNumber(l.ai_answers_per_month),
    keywords,
    keyword_cadence: l.keywords_daily != null ? "daily" : l.keywords_weekly != null ? "weekly" : null,
    email_reveals: quotaNumber(l.email_reveals),
    crawl_tier: l.crawl_tier || null,
  };
}
