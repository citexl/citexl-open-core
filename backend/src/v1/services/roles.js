import { query, one, getPool } from "../../db/index.js";
import { badRequest, conflict } from "../core/errors.js";
import { requireAction, ACTION_ROLES, ROLES } from "../billing/org.js";
import { sendAccountEmail, appUrl } from "../billing/emails.js";

/** The roles screen (who can do what, how many people hold each role) and assigning one role to many people at once. */

const ACTION_LABELS = {
  "members.view": "See who is in the organisation",
  "members.invite": "Invite people and share projects through invitations",
  "members.role": "Change people's roles",
  "members.remove": "Remove or suspend members and viewers",
  "projects.share": "Share a project with a member or viewer",
  "projects.create": "Add websites (projects)",
  "projects.manage": "Archive, restore or delete websites (projects)",
  "integrations.manage": "Connect Claude, n8n and API keys, and choose which websites they can reach",
  "organisation.manage": "Rename the organisation, transfer ownership, turn on joining by email domain",
  "organisation.settings": "Change organisation preferences (country, timezone)",
  "spend.cap": "Change the monthly spend cap",
  "billing.read": "See billing, invoices and usage",
  "billing.pay": "Add credit and manage the subscription",
  "audit.read": "Read the activity log",
  "ads.approve": "Approve changes to ad accounts",
};

const ROLE_SUMMARY = {
  owner: "Everything, including billing, ownership and roles. There is always at least one.",
  admin: "Manages people and every project. Cannot change roles or pay.",
  member: "Works on the projects shared with them and the ones they create. Can run audits and write drafts.",
  viewer: "Reads the projects shared with them. Cannot change anything.",
};

export async function rolesOverview(ctx) {
  await requireAction(ctx, "members.view");
  const counts = await query("SELECT role, count(*)::int AS n FROM org_members WHERE org_id = $1 AND disabled_at IS NULL GROUP BY role", [ctx.orgId]);
  const by = new Map(counts.map((c) => [c.role, c.n]));
  return {
    roles: ROLES.map((r) => ({ role: r, summary: ROLE_SUMMARY[r], members: by.get(r) || 0 })),
    permissions: Object.entries(ACTION_ROLES).map(([action, roles]) => ({ action, label: ACTION_LABELS[action] || action, roles })),
  };
}

/**
 * Gives many people one role in one go. Owner only. Atomic: if the organisation would be left without an owner nothing changes.
 * People who are not members, or already hold the role, are skipped and listed.
 */
export async function bulkSetRole(ctx, userIds, role) {
  await requireAction(ctx, "members.role");
  if (!ROLES.includes(role)) throw badRequest("role must be owner, admin, member or viewer.");
  const ids = [...new Set((Array.isArray(userIds) ? userIds : []).map(String))].slice(0, 100);
  if (!ids.length) throw badRequest("Choose at least one person.");
  if (ids.some((i) => !/^[0-9a-f-]{36}$/i.test(i))) throw badRequest("user_ids must be ids.");

  const changed = [];
  const skipped = [];
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`org:${ctx.orgId}`]);
    const { rows } = await client.query("SELECT user_id, role FROM org_members WHERE org_id = $1 AND user_id = ANY($2::uuid[]) AND disabled_at IS NULL", [ctx.orgId, ids]);
    const current = new Map(rows.map((r) => [r.user_id, r.role]));
    for (const id of ids) {
      if (!current.has(id)) { skipped.push({ user_id: id, reason: "not_a_member" }); continue; }
      if (current.get(id) === role) { skipped.push({ user_id: id, reason: "already_has_role" }); continue; }
      await client.query("UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2", [ctx.orgId, id, role]);
      changed.push({ user_id: id, previous_role: current.get(id), role });
    }
    const { rows: owners } = await client.query("SELECT count(*)::int AS n FROM org_members WHERE org_id = $1 AND role = 'owner' AND disabled_at IS NULL", [ctx.orgId]);
    if (owners[0].n < 1) throw conflict("An organisation needs at least one owner. Keep or make someone an owner first.", { code: "last_owner" });
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const org = await one("SELECT name FROM organizations WHERE id = $1", [ctx.orgId]);
  const by = ctx.actor?.type === "user" ? await one("SELECT name, email FROM users WHERE id = $1", [ctx.actor.id]) : null;
  for (const c of changed) {
    await ctx.audit({ action: "member.role_changed", entityType: "member", entityId: c.user_id, before: { role: c.previous_role }, after: { role: c.role } });
    const u = await one("SELECT email FROM users WHERE id = $1", [c.user_id]);
    if (u) await sendAccountEmail("role_changed", u.email, { orgName: org?.name || "your organisation", role: c.role, previousRole: c.previous_role, byName: by?.name || by?.email || null, url: appUrl("/app") });
  }
  return { changed: changed.length, skipped, role };
}
