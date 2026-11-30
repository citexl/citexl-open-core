import { query, one } from "../../db/index.js";
import { badRequest, conflict } from "../core/errors.js";
import { findProjectBySite, cleanSiteName, isSiteConflict } from "../../lib/site-key.js";
import { projectFor } from "../core/context.js";
import { accessibleProjectIds, grantProject } from "../core/access.js";
import { requireAction } from "../billing/org.js";
import { assertRoomForProject } from "../core/limits.js";

export function normaliseDomain(input) {
  const raw = String(input || "").trim();
  if (!raw) throw badRequest("domain or url is required.");
  let u;
  try {
    u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw badRequest(`"${raw}" is not a valid domain or URL.`);
  }
  if (!u.hostname.includes(".")) throw badRequest(`"${raw}" is not a valid domain.`);
  const host = u.host.toLowerCase();
  return { url: `${u.protocol}//${host}`, domain: host.replace(/^www\./, "") };
}

export async function createProject(ctx, input) {
  await requireAction(ctx, "projects.create");
  const { url, domain } = normaliseDomain(input.domain || input.url);
  const existing = await findProjectBySite(ctx.orgId, domain);
  if (existing) return { project: existing, existed: true };
  await assertRoomForProject(ctx.orgId);
  const name = String(input.name || "").trim() || cleanSiteName(domain);
  try {
    const project = await one(
      "INSERT INTO projects (org_id, name, url, domain) VALUES ($1,$2,$3,$4) RETURNING *",
      [ctx.orgId, name, url, domain]
    );
    if (ctx.actor?.type === "user" && ctx.actor.id) await grantProject(ctx.orgId, project.id, ctx.actor.id, "editor");
    return { project, existed: false };
  } catch (err) {
    if (isSiteConflict(err)) throw conflict("A project for this domain already exists.");
    throw err;
  }
}

export async function listProjects(ctx) {
  const ids = await accessibleProjectIds(ctx);
  if (ids && ids.length === 0) return { projects: [] };
  const rows = ids
    ? await query("SELECT * FROM projects WHERE org_id = $1 AND archived_at IS NULL AND id = ANY($2::uuid[]) ORDER BY created_at DESC", [ctx.orgId, ids])
    : await query("SELECT * FROM projects WHERE org_id = $1 AND archived_at IS NULL ORDER BY created_at DESC", [ctx.orgId]);
  return { projects: rows };
}

export async function getOverview(ctx, id) {
  const project = await projectFor(ctx, id);
  const pages = await one("SELECT count(*)::int AS n FROM pages WHERE project_id = $1", [project.id]);
  const lastCrawl = await one("SELECT id, status, mode, pages_crawled, started_at, finished_at FROM crawl_runs WHERE project_id = $1 ORDER BY started_at DESC LIMIT 1", [project.id]);
  return { project, pages: pages?.n || 0, last_crawl: lastCrawl || null };
}
