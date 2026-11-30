import { query, one } from "../../db/index.js";
import { requireAction } from "../billing/org.js";
import { projectFor } from "../core/context.js";
import { featureMap, featureOfGroup, FEATURES } from "../core/features.js";
import { toolRoutes, toolDescription } from "../mcp/server.js";
import { forbidden } from "../core/errors.js";
import { allRoutes } from "../core/registry.js";

/**
 * Integrations: how Claude (over MCP), n8n and any other tool (over the REST API) reach the organisation's websites. Everything here is about access, not content: the
 * content itself is in the projects. Owners and admins see and change it.
 *
 *   organisation switch   organizations.settings.api_access = false stops every key at the door (see lib/api-keys.js)
 *   website switch        projects.api_access = false hides one website from keys: it is not listed and not found by them
 *
 * People signed in with a browser are not affected by either switch; they have their own roles and project access.
 */

const GROUP_ORDER = ["Projects", "Crawl and index", "Billing", "Team"];

/** The switches are for people signed in with a browser: a key cannot open, change or lock out the access of keys (itself included). */
const personOnly = (ctx) => { if (ctx.actor?.type !== "user") throw forbidden("Only a person signed in can manage Integrations, not an API key."); };

export async function orgApiAccess(orgId) {
  const row = await one("SELECT settings FROM organizations WHERE id = $1", [orgId]);
  return row?.settings?.api_access !== false;
}

/** The tools Claude can use, grouped, each marked with whether this organisation has the page behind it. */
async function toolCatalogue(orgId) {
  const flags = await featureMap(orgId);
  const groups = new Map();
  for (const def of toolRoutes()) {
    const feature = featureOfGroup(def.group);
    const entry = { tool: def.tool, summary: def.summary, write: Boolean(def.write), available: feature ? flags[feature] : true, needs: feature ? FEATURES.find((f) => f.key === feature)?.label : null };
    if (!groups.has(def.group)) groups.set(def.group, []);
    groups.get(def.group).push(entry);
  }
  const order = (g) => (GROUP_ORDER.includes(g) ? GROUP_ORDER.indexOf(g) : 99);
  return [...groups.entries()]
    .sort((a, b) => order(a[0]) - order(b[0]) || a[0].localeCompare(b[0]))
    .map(([group, tools]) => ({ group, tools: tools.sort((a, b) => a.tool.localeCompare(b.tool)) }));
}

export async function integrationsOverview(ctx) {
  personOnly(ctx);
  await requireAction(ctx, "integrations.manage");
  const [enabled, projects, keys, catalogue] = await Promise.all([
    orgApiAccess(ctx.orgId),
    query("SELECT id, name, url, api_access FROM projects WHERE org_id = $1 AND archived_at IS NULL ORDER BY name", [ctx.orgId]),
    query("SELECT id, name, key_prefix, last_used_at, created_at FROM api_keys WHERE org_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC", [ctx.orgId]),
    toolCatalogue(ctx.orgId),
  ]);
  const used = keys.map((k) => k.last_used_at).filter(Boolean).sort().pop() || null;
  const day = 24 * 3600 * 1000;
  return {
    api_access: enabled,
    mcp: {
      path: "/api/v1/mcp",
      tool_count: catalogue.reduce((n, g) => n + g.tools.length, 0),
      write_tool_count: catalogue.reduce((n, g) => n + g.tools.filter((t) => t.write).length, 0),
      groups: catalogue,
    },
    rest: { docs: "/api/v1/docs", route_count: allRoutes().length },
    review_webhook: Boolean(process.env.REVIEW_WEBHOOK_URL),
    keys: keys.length,
    last_key_use_at: used,
    // "Connected" means a key was used in the last day; an unused key is a key, not a connection.
    connected: Boolean(used && Date.now() - new Date(used).getTime() < day),
    projects: projects.map((p) => ({ id: p.id, name: p.name, url: p.url, api_access: p.api_access !== false })),
  };
}

export async function setOrgApiAccess(ctx, enabled) {
  personOnly(ctx);
  await requireAction(ctx, "integrations.manage");
  const on = Boolean(enabled);
  const before = await orgApiAccess(ctx.orgId);
  await query("UPDATE organizations SET settings = settings || $2::jsonb WHERE id = $1", [ctx.orgId, JSON.stringify({ api_access: on })]);
  await ctx.audit({ action: on ? "integrations.access_on" : "integrations.access_off", entityType: "organisation", entityId: ctx.orgId, before: { api_access: before }, after: { api_access: on } });
  return { api_access: on };
}

export async function setProjectApiAccess(ctx, projectId, enabled) {
  personOnly(ctx);
  await requireAction(ctx, "integrations.manage");
  const p = await projectFor(ctx, projectId);
  const on = Boolean(enabled);
  await query("UPDATE projects SET api_access = $2 WHERE id = $1", [p.id, on]);
  await ctx.audit({ projectId: p.id, action: on ? "project.api_access_on" : "project.api_access_off", entityType: "project", entityId: p.id, before: { api_access: p.api_access !== false }, after: { api_access: on } });
  return { id: p.id, name: p.name, api_access: on };
}

export { toolDescription };
