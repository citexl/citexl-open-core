import { query } from "../../db/index.js";
import { forbidden } from "./errors.js";

/**
 * Feature flags per organisation: which pages (and the API behind them) an organisation can use. Every feature is ON unless the
 * platform turned it off for that organisation, so adding a flag never takes anything away by itself.
 *
 * A flag covers the API route groups listed here (checked in runRoute, so REST and MCP agree) and the report pages that show it
 * (the navigation hides them and the page says it is not enabled).
 */
export const FEATURES = [
  { key: "crawl", label: "Site crawl", pages: "Website crawls and the pages found", groups: ["Crawl and index"] },
];

export const FEATURE_KEYS = FEATURES.map((f) => f.key);
const BY_GROUP = new Map(FEATURES.flatMap((f) => f.groups.map((g) => [g, f.key])));
export const featureOfGroup = (group) => BY_GROUP.get(group) || null;

/** {crawl: true, ...} for one organisation (missing rows are on). */
export async function featureMap(orgId) {
  const rows = orgId ? await query("SELECT feature, enabled FROM org_features WHERE org_id = $1", [orgId]) : [];
  const off = new Map(rows.map((r) => [r.feature, r.enabled]));
  return Object.fromEntries(FEATURE_KEYS.map((k) => [k, off.has(k) ? Boolean(off.get(k)) : true]));
}

/** The pages switched off for one person in one organisation (owners and admins are never held back by this). */
export async function memberOffFeatures(orgId, userId) {
  if (!orgId || !userId) return [];
  const rows = await query("SELECT feature FROM member_features_off WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
  return rows.map((r) => r.feature);
}

/** The organisation's pages narrowed by what is switched off for the person making the call. */
export async function featureMapFor(ctx) {
  const map = await featureMap(ctx.orgId);
  if (ctx.actor?.type !== "user" || ctx.platformAdmin) return map;
  const role = await (await import("./access.js")).orgRoleOf(ctx);
  if (role === "owner" || role === "admin") return map;
  for (const k of await memberOffFeatures(ctx.orgId, ctx.actor.id)) if (k in map) map[k] = false;
  const preset = await query("SELECT r.features_off FROM org_members m JOIN org_roles r ON r.id = m.custom_role_id WHERE m.org_id = $1 AND m.user_id = $2", [ctx.orgId, ctx.actor.id]);
  for (const k of preset[0]?.features_off || []) if (k in map) map[k] = false;
  return map;
}

/** Throws a typed 403 when the route's group belongs to a feature this organisation does not have. Platform admins and jobs pass. */
export async function assertFeatureFor(ctx, group) {
  const feature = featureOfGroup(group);
  if (!feature || ctx.platformAdmin || ctx.actor?.type === "system" || !ctx.orgId) return;
  const map = await featureMapFor(ctx);
  if (!map[feature]) {
    const f = FEATURES.find((x) => x.key === feature);
    const orgHas = (await featureMap(ctx.orgId))[feature];
    throw forbidden(orgHas ? `${f.label} is turned off for you. Ask an owner or admin of your organisation.` : `${f.label} is not enabled for your organisation. Ask CiteXL to turn it on.`);
  }
}
