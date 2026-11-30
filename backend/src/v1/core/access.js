import { query, one } from "../../db/index.js";
import { forbidden } from "./errors.js";

/**
 * Who may see and change which project. One place, used by the project lookup every route goes through (projectFor), the
 * project lists, and the older routes under /api.
 *
 *   organisation role   owner | admin   reach every project in the organisation
 *                       member          reach the projects shared with them (and the ones they create)
 *                       viewer          reach the projects shared with them, read only, whatever the project says
 *   project role        editor | viewer
 *
 * API keys act as an admin of their organisation and internal jobs as owner, so they are never held back here. A platform
 * admin (ADMIN_EMAILS) sees every organisation, as before.
 */

const ALL = ["owner", "admin"];

/** The organisation role the context acts with. */
export async function orgRoleOf(ctx) {
  if (ctx.orgRole) return ctx.orgRole;
  const type = ctx.actor?.type;
  let role;
  if (type === "user") {
    const row = await one("SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2 AND disabled_at IS NULL", [ctx.orgId, ctx.actor.id]);
    role = row?.role || null;
  } else if (type === "api_key") role = "admin";
  else role = "owner";
  ctx.orgRole = role;
  return role;
}

/** 'editor' | 'viewer' | null for one project of the context's organisation. */
export async function projectLevel(ctx, projectId) {
  const role = await orgRoleOf(ctx);
  if (!role) return null;
  if (ALL.includes(role) || ctx.platformAdmin || ctx.actor?.type !== "user") return "editor";
  ctx.levels ||= new Map();
  if (!ctx.levels.has(projectId)) {
    const row = await one("SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2", [projectId, ctx.actor.id]);
    ctx.levels.set(projectId, row?.role || null);
  }
  const level = ctx.levels.get(projectId);
  if (!level) return null;
  return role === "viewer" ? "viewer" : level; // a viewer is read only, whatever a project says
}

/**
 * Proves the context may reach the project; for a write call (ctx.write) it must also be allowed to change it.
 * A person with no access gets the same "not found" an unknown id gets, so project ids cannot be probed.
 * @returns the level ('editor' | 'viewer')
 */
export async function assertProjectAccess(ctx, projectId, { write = Boolean(ctx.write) } = {}, notFoundError) {
  const level = await projectLevel(ctx, projectId);
  if (!level) throw notFoundError;
  if (write && level !== "editor") throw forbidden("You can view this project but not change it. Ask an owner or admin for editor access.");
  return level;
}

/** null = every project of the organisation; otherwise the ids this context may reach. */
export async function accessibleProjectIds(ctx) {
  const role = await orgRoleOf(ctx);
  if (!role) return [];
  if (ALL.includes(role) || ctx.platformAdmin || ctx.actor?.type !== "user") return null;
  const rows = await query(
    "SELECT pm.project_id FROM project_members pm JOIN projects p ON p.id = pm.project_id WHERE pm.user_id = $1 AND p.org_id = $2",
    [ctx.actor.id, ctx.orgId]
  );
  return rows.map((r) => r.project_id);
}

/** Shares a project with a person (idempotent; never lowers an existing editor to viewer unless `replace`). */
export async function grantProject(projectId, userId, role, addedBy = null, { replace = false } = {}) {
  await query(
    `INSERT INTO project_members (project_id, user_id, role, added_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (project_id, user_id) DO UPDATE SET role = CASE WHEN $5::boolean OR project_members.role = 'viewer' THEN EXCLUDED.role ELSE project_members.role END`,
    [projectId, userId, role, addedBy, replace]
  );
}

/**
 * The same rule for the older routes under /api, which carry a plain user row ({id, org_id, org_role, role}).
 * `user.role === 'admin'` is the platform admin.
 */
export async function userProjectLevel(user, project) {
  if (!user || !project) return null;
  if (user.role === "admin") return "editor";
  if (project.org_id !== user.org_id) return null;
  const role = user.org_role || "owner";
  if (ALL.includes(role)) return "editor";
  const row = await one("SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2", [project.id, user.id]);
  if (!row) return null;
  return role === "viewer" ? "viewer" : row.role;
}
