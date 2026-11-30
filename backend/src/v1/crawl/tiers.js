import { one } from "../../db/index.js";

/**
 * Crawl capacity and limit tiers by plan name (R5.5, after open-seo's capacity tiers). The numbers are placeholders the
 * owner will set; override any of them with CRAWL_TIERS_JSON (for example {"starter":{"maxPages":800}}).
 * Tiers apply to the resumable large crawl; the sampled (60) and full (500) modes keep their own fixed limits.
 *
 *   limitsFor({ plan: "starter", requestedMaxPages: 3000 }) -> { tier: "starter", maxPages: 1000, clamped: true, ... }
 */

export const DEFAULT_TIERS = {
  free: { maxPages: 100, maxDepth: 5, concurrency: 2, sliceMaxPages: 100, sliceMaxMs: 40000, externalLinkChecks: 0, imageChecks: 0, render: false, minDelayMs: 250 },
  starter: { maxPages: 1000, maxDepth: 8, concurrency: 3, sliceMaxPages: 200, sliceMaxMs: 45000, externalLinkChecks: 100, imageChecks: 50, render: false, minDelayMs: 150 },
  growth: { maxPages: 5000, maxDepth: 12, concurrency: 4, sliceMaxPages: 300, sliceMaxMs: 50000, externalLinkChecks: 300, imageChecks: 100, render: false, minDelayMs: 100 },
  scale: { maxPages: 25000, maxDepth: 20, concurrency: 6, sliceMaxPages: 500, sliceMaxMs: 55000, externalLinkChecks: 1000, imageChecks: 300, render: true, minDelayMs: 50 },
};

export function loadTiers(env = process.env) {
  const tiers = Object.fromEntries(Object.entries(DEFAULT_TIERS).map(([k, v]) => [k, { ...v }]));
  if (env.CRAWL_TIERS_JSON) {
    try {
      const custom = JSON.parse(env.CRAWL_TIERS_JSON);
      for (const [name, over] of Object.entries(custom || {})) if (over && typeof over === "object") tiers[name.toLowerCase()] = { ...(tiers[name.toLowerCase()] || tiers.growth), ...over };
    } catch {
      // a malformed override is ignored: the defaults stay in force
    }
  }
  return tiers;
}

/** Plan name to tier name. Unknown or missing plans use CRAWL_DEFAULT_TIER (default "growth"). */
export function tierNameFor(plan, tiers = loadTiers(), env = process.env) {
  const key = String(plan || "").trim().toLowerCase();
  if (key && tiers[key]) return key;
  const fallback = String(env.CRAWL_DEFAULT_TIER || "growth").toLowerCase();
  return tiers[fallback] ? fallback : "growth";
}

/** The limits that apply to one crawl request. `requestedMaxPages` is clamped to the tier; clamped says whether it was. */
export function limitsFor({ plan = null, requestedMaxPages = null, env = process.env } = {}) {
  const tiers = loadTiers(env);
  const tier = tierNameFor(plan, tiers, env);
  const t = tiers[tier];
  const wanted = Number(requestedMaxPages) > 0 ? Math.floor(Number(requestedMaxPages)) : t.maxPages;
  const maxPages = Math.min(wanted, t.maxPages);
  return { tier, ...t, maxPages, requested_max_pages: wanted, clamped: wanted > t.maxPages };
}

/**
 * The organisation's plan name, from the billing tables when they exist (customers.plan joined to plans), else null.
 * Safe when billing is not installed: any error means "no plan" and the default tier applies.
 */
export async function planNameForOrg(orgId) {
  try {
    const row = await one(
      `SELECT COALESCE(pl.name, c.plan) AS name FROM customers c LEFT JOIN plans pl ON pl.id::text = c.plan::text WHERE c.org_id = $1 LIMIT 1`,
      [orgId]
    );
    return row?.name || null;
  } catch {
    return null;
  }
}

export async function limitsForOrg(orgId, requestedMaxPages = null, env = process.env) {
  return limitsFor({ plan: (await planNameForOrg(orgId)) || env.CRAWL_DEFAULT_PLAN || null, requestedMaxPages, env });
}
