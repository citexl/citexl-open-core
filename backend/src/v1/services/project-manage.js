import { query, one } from "../../db/index.js";
import { badRequest, conflict, notFound } from "../core/errors.js";
import { requireAction } from "../billing/org.js";
import { assertRoomForProject } from "../core/limits.js";

/**
 * Looking after old websites. Owners and admins can archive a project (hidden and read-only), restore it, or delete it
 * for good. Deleting needs the project's name typed and removes everything under it: its crawls and the pages found. Members and viewers never see an archived project.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The project of this organisation by id, archived or not (these actions bypass projectFor on purpose). */
async function loadForManage(ctx, id) {
  await requireAction(ctx, "projects.manage");
  if (!UUID.test(String(id || ""))) throw badRequest("project id must be an id.");
  const row = await one("SELECT id, name, domain, url, archived_at FROM projects WHERE id = $1 AND org_id = $2", [id, ctx.orgId]);
  if (!row) throw notFound("Project");
  ctx.lastProjectId = row.id;
  return row;
}

export async function archiveProject(ctx, id) {
  const p = await loadForManage(ctx, id);
  if (p.archived_at) return { id: p.id, archived: true, already: true };
  await query("UPDATE projects SET archived_at = now(), archived_by = $2 WHERE id = $1", [p.id, ctx.actor?.type === "user" ? ctx.actor.id : null]);
  // Nothing keeps running for a project nobody is looking at.
  await ctx.audit({ projectId: p.id, action: "project.archived", entityType: "project", entityId: p.id, after: { name: p.name } });
  return { id: p.id, archived: true };
}

export async function restoreProject(ctx, id) {
  const p = await loadForManage(ctx, id);
  if (!p.archived_at) return { id: p.id, archived: false, already: true };
  await assertRoomForProject(ctx.orgId); // restoring counts toward the organisation's limit
  await query("UPDATE projects SET archived_at = NULL, archived_by = NULL WHERE id = $1", [p.id]);
  await ctx.audit({ projectId: p.id, action: "project.restored", entityType: "project", entityId: p.id, after: { name: p.name } });
  return { id: p.id, archived: false };
}

/** Permanent. The name (or the domain) of the project must be typed exactly. */
export async function deleteProject(ctx, id, confirm) {
  const p = await loadForManage(ctx, id);
  const typed = String(confirm || "").trim();
  if (!typed || (typed !== p.name && typed !== p.domain)) throw badRequest("Type the project's name exactly to confirm.");
  await ctx.audit({ action: "project.deleted", entityType: "project", entityId: p.id, before: { name: p.name, domain: p.domain, url: p.url }, after: null });
  await query("DELETE FROM projects WHERE id = $1 AND org_id = $2", [p.id, ctx.orgId]);
  return { id: p.id, deleted: true, name: p.name };
}

/** Archived projects, newest archived first (owners and admins). */
export async function archivedProjects(ctx) {
  await requireAction(ctx, "projects.manage");
  const rows = await query(
    `SELECT p.id, p.name, p.domain, p.url, p.archived_at, u.email AS archived_by_email,
            0 AS audit_count
       FROM projects p LEFT JOIN users u ON u.id = p.archived_by
      WHERE p.org_id = $1 AND p.archived_at IS NOT NULL ORDER BY p.archived_at DESC`,
    [ctx.orgId]
  );
  return { count: rows.length, projects: rows };
}
