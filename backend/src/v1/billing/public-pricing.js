import { query } from "../../db/index.js";
import { listPlans } from "./plans-db.js";
import { billingConfig } from "./pricing.js";

/**
 * The public pricing: the plans anyone can see (the marketing site and the app read it), the banners that apply to everyone, and the
 * offers attached to a plan. No login, no organisation data. Served from one place so citexl.com and the app always agree.
 */

const n = (v) => Number(v).toLocaleString("en-US");

/** The limit lines a plan card shows, in the same words the app uses. */
export function limitLines(limits = {}) {
  const kw = limits.max_keywords ?? limits.keywords_daily ?? limits.keywords_weekly;
  return [
    limits.max_projects == null ? "Unlimited websites" : `${n(limits.max_projects)} ${limits.max_projects === 1 ? "website" : "websites"}`,
    limits.max_members == null ? "Unlimited people" : `${n(limits.max_members)} ${limits.max_members === 1 ? "person" : "people"}`,
    kw != null && `${n(kw)} tracked keywords${limits.keywords_daily != null ? ", checked daily" : limits.keywords_weekly != null ? ", checked weekly" : ""}`,
    limits.ai_answers_per_month != null && `${n(limits.ai_answers_per_month)} AI answers a month`,
    limits.email_reveals != null && (limits.email_reveals === 0 ? "No email lookups" : `${n(limits.email_reveals)} email lookups a month`),
  ].filter(Boolean);
}

/** One offer as the public sees it: what it says, where its button goes, and the code if it has one. */
function summary(o) {
  const gives = o.coupon_code
    ? (o.percent_off != null ? `${Number(o.percent_off)}% off` : `$${Number(o.amount_off_usd)} off`) + (o.duration === "forever" ? " for as long as they stay" : o.duration === "repeating" ? ` for ${o.duration_months} months` : " the first payment")
    : null;
  return {
    id: o.id,
    title: o.title,
    body: o.body || null,
    cta_label: o.cta_label || null,
    cta_href: o.cta_href || null,
    cta_plan_id: o.cta_plan_id || null,
    coupon_code: o.coupon_code || null,
    gives,
    priority: o.priority || 0,
  };
}

/**
 * Offers that apply to everyone (no plan audience). Banners go across the top of the site. A banner or pop-up attached to a plan also shows on
 * that plan's card. Limit prompts are for signed-in people and are not returned here.
 */
export async function publicPricing(now = new Date(), cfg = billingConfig()) {
  // Pay as you go is a top-up, not a plan to choose on the pricing page.
  const plans = (await listPlans({ publicOnly: true })).filter((p) => p.active !== false && p.id !== "payg");
  const offerRows = await query(
    `SELECT o.id, o.kind, o.title, o.body, o.cta_label, o.cta_plan_id, o.cta_href, o.priority, c.code AS coupon_code, c.percent_off, c.amount_off_usd, c.duration, c.duration_months
       FROM offers o LEFT JOIN coupons c ON c.id = o.coupon_id AND c.active
      WHERE o.active AND o.kind IN ('banner', 'popup')
        AND (o.starts_at IS NULL OR o.starts_at <= $1) AND (o.ends_at IS NULL OR o.ends_at > $1)
        AND cardinality(o.audience_plans) = 0
        AND (o.kind = 'banner' OR o.cta_plan_id IS NOT NULL)
      ORDER BY o.priority DESC, o.created_at`,
    [now]
  ).catch(() => []);
  const rows = Array.isArray(offerRows) ? offerRows : offerRows.rows || [];
  const banners = rows.filter((o) => o.kind === "banner").map(summary);
  const byPlan = {};
  for (const o of rows.filter((o) => o.cta_plan_id)) (byPlan[o.cta_plan_id] ||= []).push(summary(o));

  // Until billing is switched on nothing can be bought, so the public sees no offers and no paid buttons (the site says Talk to us).
  const live = Boolean(cfg.enabled);
  return {
    currency: "usd",
    billing_enabled: live,
    plans: plans.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      badge: p.badge,
      contact_sales: p.contact_sales,
      cta_href: p.cta_href,
      monthly_price_usd: p.monthly_price_usd,
      yearly_price_usd: p.yearly_price_usd,
      yearly_months_free: p.yearly_months_free,
      trial_days: p.trial_days,
      features: [...limitLines(p.limits), ...p.features],
      offers: live ? byPlan[p.id] || [] : [],
    })),
    banners: live ? banners : [],
  };
}
