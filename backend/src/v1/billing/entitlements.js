import { one } from "../../db/index.js";
import { ApiError } from "../core/errors.js";
import { getLimits } from "../core/limits.js";
import { orgIsExempt } from "./exempt.js";
import { billingConfig, periodBounds, quotasOf, pastDueState, planLimitMessage, SUBSCRIPTION_PLANS } from "./pricing.js";
import { getPlan } from "./credits.js";
import { activeGrant } from "./plans-db.js";

/**
 * What an organisation's plan allows and how much of it is used: the one place the app and the backend both read.
 *
 *   getEntitlements(orgId) -> { enforced, plan, status, past_due, items: { websites, members, keywords, ai_answers, email_reveals }, ... }
 *   assertQuota(orgId, key, adding) throws a typed 402 when the action would pass a plan quota, or when a failed payment is past its grace period
 *   quotaRoom(orgId, key) -> how many more fit (null: not limited)
 *
 * Nothing is enforced while billing is off or the organisation is exempt (enforced:false): the numbers are still reported.
 * A limit of null means the plan does not limit that thing. Websites and people are limits kept on the organisation (core/limits.js),
 * set from the plan when it is bought; the other quotas come from the plan's limits.
 */

/** Actions that cost money, and so stop when a failed payment is past its grace period. */
export const PAID_KEYS = new Set(["keywords", "ai_answers", "email_reveals"]);

const count = async (sql, params) => Number((await one(sql, params))?.n || 0);

/** Billing on and the organisation not exempt. Cheap (no query), so a check while billing is off costs nothing. */
const isEnforced = async (orgId, env = process.env) => {
  const cfg = billingConfig(env);
  return cfg.enabled && !(await orgIsExempt(orgId, cfg));
};

/** Usage that counts against a plan quota, read from stored data. */
export async function usageNow(orgId, period = periodBounds()) {
  const [keywords, ai_answers, email_reveals] = await Promise.all([
    count("SELECT count(*)::int AS n FROM keywords k JOIN projects p ON p.id = k.project_id WHERE p.org_id = $1 AND k.tracked", [orgId]),
    count(
      `SELECT count(*)::int AS n FROM answers a JOIN panel_runs r ON r.id = a.run_id JOIN projects p ON p.id = r.project_id
        WHERE p.org_id = $1 AND r.started_at >= $2 AND r.started_at < $3`,
      [orgId, period.start, period.end]
    ),
    count("SELECT count(*)::int AS n FROM audit_log WHERE org_id = $1 AND action = 'outreach.contact_found' AND created_at >= $2 AND created_at < $3", [orgId, period.start, period.end]),
  ]);
  return { keywords, ai_answers, email_reveals };
}

const item = (label, used, limit, extra = {}) => ({ label, used, limit, remaining: limit === null ? null : Math.max(0, limit - used), reached: limit !== null && used >= limit, ...extra });

export async function getEntitlements(orgId, { env = process.env, now = new Date() } = {}) {
  const cfg = billingConfig(env);
  const enforced = cfg.enabled && !(await orgIsExempt(orgId, cfg));
  const customer = await one("SELECT plan_id, status, cancel_at_period_end, current_period_end, provider_subscription_id, past_due_since, trial_ends_at FROM customers WHERE org_id = $1", [orgId]);
  // A plan granted for a time (a partner, a pilot, an extended trial) is the plan in force until it ends.
  const grant = await activeGrant(orgId, now).catch(() => null);
  const planId = grant?.plan_id || customer?.plan_id || "free";
  const row = (await getPlan(planId)) || null;
  const plan = { id: planId, name: row?.name || SUBSCRIPTION_PLANS[planId]?.name || planId };
  const limits = { ...(SUBSCRIPTION_PLANS[planId]?.limits || {}), ...(row?.limits || {}) };
  const q = quotasOf(limits);
  const period = periodBounds();
  const [lim, use] = await Promise.all([getLimits(orgId), usageNow(orgId, period)]);
  const past = pastDueState(customer, { now });
  return {
    enforced,
    plan,
    status: customer?.status || "free",
    subscribed: Boolean(customer?.provider_subscription_id) && ["active", "past_due"].includes(customer?.status),
    cancel_at_period_end: Boolean(customer?.cancel_at_period_end),
    renews_at: customer?.current_period_end || null,
    trial_ends_at: customer?.trial_ends_at && new Date(customer.trial_ends_at) > now ? customer.trial_ends_at : null,
    grant: grant ? { plan_id: grant.plan_id, plan_name: grant.plan_name, ends_at: grant.ends_at, reason: grant.reason } : null,
    past_due: past,
    period,
    items: {
      websites: item("Websites", lim.projects_used, lim.max_projects),
      members: item("People", lim.members_used, lim.max_members, { invited: lim.invitations_pending }),
      keywords: item("Tracked keywords", use.keywords, q.keywords, { cadence: q.keyword_cadence }),
      ai_answers: item("AI answers this month", use.ai_answers, q.ai_answers, { resets_at: period.end }),
      email_reveals: item("Email lookups this month", use.email_reveals, q.email_reveals, { resets_at: period.end }),
    },
    crawl_tier: q.crawl_tier,
  };
}

const overdue = () => new ApiError(402, "payment_overdue", "Your last payment did not go through and the grace period has ended, so paid checks are paused. Update your payment method on the Billing page and they resume straight away.", { upgrade: false, fix: "payment_method" });

/**
 * Throws when adding `adding` more of `key` would pass the plan quota. Returns { enforced, remaining } otherwise.
 * `adding` is how many the action will use (a panel run: prompts x engines x runs).
 */
export async function assertQuota(orgId, key, adding = 1, deps = {}) {
  if (!deps.entitlements && !(await isEnforced(orgId, deps.env))) return { enforced: false, remaining: null };
  const e = deps.entitlements || (await getEntitlements(orgId, deps));
  if (!e.enforced) return { enforced: false, remaining: null };
  if (PAID_KEYS.has(key) && e.past_due.blocked) throw overdue();
  const it = e.items[key];
  if (!it || it.limit === null) return { enforced: true, remaining: null };
  if (it.used + adding > it.limit) {
    throw new ApiError(402, "plan_limit", planLimitMessage(key, { plan: e.plan.name, limit: it.limit, used: it.used, adding, resetsAt: it.resets_at }), {
      limit_key: key, limit: it.limit, used: it.used, adding, plan: e.plan.id, upgrade: true,
    });
  }
  return { enforced: true, remaining: it.limit - it.used - adding };
}

/** How many more of `key` fit. null when it is not limited or nothing is enforced. A failed payment past grace counts as none. */
export async function quotaRoom(orgId, key, deps = {}) {
  if (!deps.entitlements && !(await isEnforced(orgId, deps.env))) return null;
  const e = deps.entitlements || (await getEntitlements(orgId, deps));
  if (!e.enforced) return null;
  if (PAID_KEYS.has(key) && e.past_due.blocked) return 0;
  const it = e.items[key];
  return !it || it.limit === null ? null : Math.max(0, it.limit - it.used);
}
