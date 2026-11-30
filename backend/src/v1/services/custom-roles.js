import { query, one } from "../../db/index.js";
import { badRequest, notFound, conflict } from "../core/errors.js";
import { requireAction } from "../billing/org.js";
import { FEATURE_KEYS } from "../core/features.js";

/**
 * Custom roles: an owner makes a named preset (for example "Client reviewer") that starts from a system role (member or viewer) and switches
 * some pages off. Giving it to a person sets their role to the base role and applies the preset's pages. The system roles themselves
 * (owner, admin, member, viewer) cannot be edited or deleted: they are not stored here. Owners and admins are never held back by a preset.
 */

export const CUSTOM_BASES = ["member", "viewer"];
const needUuid = (v) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ""))) throw badRequest("An id is needed.");
  return String(v);
};

export async function listCustomRoles(ctx) {
  await requireAction(ctx, "members.view");
  const rows = await query(
    `SELECT r.id, r.name, r.base_role, r.features_off, (SELECT count(*)::int FROM org_members m WHERE m.custom_role_id = r.id) AS members
       FROM org_roles r WHERE r.org_id = $1 ORDER BY lower(r.name)`,
    [ctx.orgId]
  );
  return { roles: rows };
}

export async function createCustomRole(ctx, { name, base_role, features_off }) {
  const who = await requireAction(ctx, "members.role");
  const clean = String(name || "").trim().replace(/\s+/g, " ");
  if (clean.length < 2 || clean.length > 40) throw badRequest("Give the role a name of 2 to 40 characters.");
  if (["owner", "admin", "member", "viewer", "editor", "analyst"].includes(clean.toLowerCase())) throw conflict("That name belongs to a built-in role. Choose another.");
  if (!CUSTOM_BASES.includes(base_role)) throw badRequest("A custom role starts from member or viewer.");
  const off = [...new Set((features_off || []).map(String))].filter((k) => FEATURE_KEYS.includes(k));
  const dupe = await one("SELECT 1 AS x FROM org_roles WHERE org_id = $1 AND lower(name) = lower($2)", [ctx.orgId, clean]);
  if (dupe) throw conflict("This organisation already has a role with that name.");
  const row = await one(
    "INSERT INTO org_roles (org_id, name, base_role, features_off, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, name, base_role, features_off",
    [ctx.orgId, clean, base_role, off, who.userId]
  );
  await ctx.audit({ action: "role.created", entityType: "role", entityId: row.id, after: { name: clean, base_role, features_off: off } });
  return row;
}

export async function deleteCustomRole(ctx, id) {
  await requireAction(ctx, "members.role");
  const role = await one("SELECT id, name FROM org_roles WHERE id = $1 AND org_id = $2", [needUuid(id), ctx.orgId]);
  if (!role) throw notFound("Role");
  // People who had it keep their base role (member or viewer) and simply lose the preset's page restrictions.
  await query("DELETE FROM org_roles WHERE id = $1", [role.id]);
  await ctx.audit({ action: "role.deleted", entityType: "role", entityId: role.id, before: { name: role.name } });
  return { id: role.id, deleted: true };
}

/** Give a person a custom role (or null to clear it back to the plain system role they have). Owner only; never for an owner or admin. */
export async function assignCustomRole(ctx, userId, roleId) {
  await requireAction(ctx, "members.role");
  const target = await one("SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2", [ctx.orgId, needUuid(userId)]);
  if (!target) throw notFound("Member");
  if (["owner", "admin"].includes(target.role)) throw badRequest("Owners and admins have a built-in role. Change their role to member or viewer first.");
  if (!roleId) {
    await query("UPDATE org_members SET custom_role_id = NULL WHERE org_id = $1 AND user_id = $2", [ctx.orgId, userId]);
    await ctx.audit({ action: "role.cleared", entityType: "member", entityId: userId });
    return { user_id: userId, custom_role: null };
  }
  const role = await one("SELECT id, name, base_role FROM org_roles WHERE id = $1 AND org_id = $2", [needUuid(roleId), ctx.orgId]);
  if (!role) throw notFound("Role");
  await query("UPDATE org_members SET role = $3, custom_role_id = $4 WHERE org_id = $1 AND user_id = $2", [ctx.orgId, userId, role.base_role, role.id]);
  await ctx.audit({ action: "role.assigned", entityType: "member", entityId: userId, before: { role: target.role }, after: { role: role.base_role, custom_role: role.name } });
  return { user_id: userId, custom_role: { id: role.id, name: role.name, base_role: role.base_role } };
}
