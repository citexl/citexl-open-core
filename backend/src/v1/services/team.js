import { query, one, getPool } from "../../db/index.js";
import { badRequest, forbidden, notFound, conflict } from "../core/errors.js";
import { requireAction, roleOf, listMembers, newToken, hashToken, PROJECT_ROLES, SEES_ALL_PROJECTS, can, canRemove, rehome, domainOf, FREE_MAIL, accountAuditLog } from "../billing/org.js";
import { sendAccountEmail, appUrl } from "../billing/emails.js";
import { FEATURES, FEATURE_KEYS, memberOffFeatures } from "../core/features.js";
import { listCustomRoles } from "./custom-roles.js";

/**
 * Team and sharing on top of the organisation model in billing/org.js: which projects each member can reach, resending an
 * invitation, and creating or renaming an organisation. The rules themselves live in core/access.js.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const needUuid = (v, what) => {
  if (!UUID.test(String(v || ""))) throw badRequest(`${what} must be an id.`);
  return String(v);
};

async function projectOfOrg(ctx, projectId) {
  const row = await one("SELECT id, name, domain, url FROM projects WHERE id = $1 AND org_id = $2", [needUuid(projectId, "project id"), ctx.orgId]);
  if (!row) throw notFound("Project");
  return row;
}

/** The members of the active organisation's side of the page: people, pending invitations and the projects that can be shared. */
export async function teamOverview(ctx) {
  const base = await listMembers(ctx); // checks members.view
  const projects = await query("SELECT id, name, domain FROM projects WHERE org_id = $1 AND archived_at IS NULL ORDER BY name", [ctx.orgId]);
  const counts = await query(
    "SELECT pm.user_id, count(*)::int AS n FROM project_members pm JOIN projects p ON p.id = pm.project_id WHERE p.org_id = $1 GROUP BY pm.user_id",
    [ctx.orgId]
  );
  const byUser = new Map(counts.map((c) => [c.user_id, c.n]));
  const custom = (await listCustomRoles(ctx)).roles;
  const customOf = new Map((await query("SELECT user_id, custom_role_id FROM org_members WHERE org_id = $1 AND custom_role_id IS NOT NULL", [ctx.orgId])).map((r) => [r.user_id, r.custom_role_id]));
  const offRows = await query("SELECT user_id, feature FROM member_features_off WHERE org_id = $1", [ctx.orgId]);
  const offByUser = new Map();
  for (const r of offRows) offByUser.set(r.user_id, [...(offByUser.get(r.user_id) || []), r.feature]);
  return {
    ...base,
    projects,
    members: base.members.map((m) => ({
      ...m,
      sees_all_projects: SEES_ALL_PROJECTS.includes(m.role),
      project_count: SEES_ALL_PROJECTS.includes(m.role) ? projects.length : byUser.get(m.user_id) || 0,
      features_off: offByUser.get(m.user_id) || [],
      custom_role_id: customOf.get(m.user_id) || null,
      custom_role_name: custom.find((r) => r.id === customOf.get(m.user_id))?.name || null,
    })),
    features: FEATURES.map((f) => ({ key: f.key, label: f.label })),
    custom_roles: custom,
  };
}

/* ---------- pages switched off for one person ---------- */

/** Owner or admin: set which pages one member or viewer cannot use. `off` lists the feature keys to switch off; the rest are on. */
export async function setMemberFeatures(ctx, userId, off) {
  const who = await requireAction(ctx, "projects.share");
  const target = await one("SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2", [ctx.orgId, needUuid(userId, "user id")]);
  if (!target) throw notFound("Member");
  if (SEES_ALL_PROJECTS.includes(target.role)) throw badRequest("Owners and admins always have every page their organisation has. Change their role first.");
  const keys = [...new Set((off || []).map(String))].filter((k) => FEATURE_KEYS.includes(k));
  const before = await memberOffFeatures(ctx.orgId, userId);
  await query("DELETE FROM member_features_off WHERE org_id = $1 AND user_id = $2", [ctx.orgId, userId]);
  for (const k of keys) await query("INSERT INTO member_features_off (org_id, user_id, feature, updated_by) VALUES ($1,$2,$3,$4)", [ctx.orgId, userId, k, who.userId]);
  await ctx.audit({ action: "member.features_changed", entityType: "member", entityId: userId, before: { off: before }, after: { off: keys } });
  return { user_id: userId, off: keys };
}

/* ---------- project sharing ---------- */

/** Who can reach one project: the owners and admins (always), and the members and viewers it is shared with. */
export async function projectAccess(ctx, projectId) {
  await requireAction(ctx, "projects.share");
  const project = await projectOfOrg(ctx, projectId);
  ctx.lastProjectId = project.id;
  const people = await query(
    `SELECT u.id AS user_id, u.email, u.name, m.role AS org_role, pm.role AS project_role, (pm.user_id IS NOT NULL) AS shared
       FROM org_members m JOIN users u ON u.id = m.user_id
       LEFT JOIN project_members pm ON pm.user_id = u.id AND pm.project_id = $2
      WHERE m.org_id = $1
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END, u.email`,
    [ctx.orgId, project.id]
  );
  const entry = (p) => ({ user_id: p.user_id, email: p.email, name: p.name, org_role: p.org_role, access: SEES_ALL_PROJECTS.includes(p.org_role) ? "editor" : p.project_role });
  return {
    project,
    always: people.filter((p) => SEES_ALL_PROJECTS.includes(p.org_role)).map(entry),
    shared: people.filter((p) => !SEES_ALL_PROJECTS.includes(p.org_role) && p.shared).map(entry),
    available: people.filter((p) => !SEES_ALL_PROJECTS.includes(p.org_role) && !p.shared).map(entry),
  };
}

async function sharableMember(ctx, userId) {
  const target = await one("SELECT m.role FROM org_members m WHERE m.org_id = $1 AND m.user_id = $2", [ctx.orgId, needUuid(userId, "user id")]);
  if (!target) throw notFound("Member");
  if (SEES_ALL_PROJECTS.includes(target.role)) throw conflict("Owners and admins already reach every project.", { code: "already_all_projects" });
  return target.role;
}

/** Shares a project with a member or viewer, or changes their level. A viewer is always read only. */
export async function setProjectAccess(ctx, projectId, userId, role = "editor") {
  const who = await requireAction(ctx, "projects.share");
  const project = await projectOfOrg(ctx, projectId);
  ctx.lastProjectId = project.id;
  if (!PROJECT_ROLES.includes(role)) throw badRequest("role must be editor or viewer.");
  const orgRole = await sharableMember(ctx, userId);
  const level = orgRole === "viewer" ? "viewer" : role;
  const before = await one("SELECT role FROM project_members WHERE project_id = $1 AND user_id = $2", [project.id, userId]);
  await query(
    `INSERT INTO project_members (project_id, user_id, role, added_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [project.id, userId, level, who.userId]
  );
  await ctx.audit({ projectId: project.id, action: before ? "project_access.changed" : "project_access.granted", entityType: "project_access", entityId: userId, before: before ? { role: before.role } : null, after: { role: level } });
  return { project_id: project.id, user_id: userId, role: level };
}

export async function removeProjectAccess(ctx, projectId, userId) {
  await requireAction(ctx, "projects.share");
  const project = await projectOfOrg(ctx, projectId);
  ctx.lastProjectId = project.id;
  const row = await one("DELETE FROM project_members WHERE project_id = $1 AND user_id = $2 RETURNING role", [project.id, needUuid(userId, "user id")]);
  if (!row) throw notFound("Access");
  await ctx.audit({ projectId: project.id, action: "project_access.removed", entityType: "project_access", entityId: userId, before: { role: row.role }, after: null });
  return { project_id: project.id, user_id: userId, removed: true };
}

/** The projects one member has, with the level on each, and every project of the organisation to pick from. */
export async function memberProjects(ctx, userId) {
  await requireAction(ctx, "projects.share");
  const orgRole = await one("SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2", [ctx.orgId, needUuid(userId, "user id")]);
  if (!orgRole) throw notFound("Member");
  const projects = await query(
    `SELECT p.id, p.name, p.domain, pm.role AS access FROM projects p
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = $2
      WHERE p.org_id = $1 ORDER BY p.name`,
    [ctx.orgId, userId]
  );
  const all = SEES_ALL_PROJECTS.includes(orgRole.role);
  return { user_id: userId, org_role: orgRole.role, sees_all_projects: all, projects: projects.map((p) => ({ ...p, access: all ? "editor" : p.access || null })) };
}

/** Replaces a member's project access with exactly this list: [{project_id, role}]. */
export async function setMemberProjects(ctx, userId, grants) {
  const who = await requireAction(ctx, "projects.share");
  const orgRole = await sharableMember(ctx, userId);
  if (!Array.isArray(grants)) throw badRequest("grants must be a list of {project_id, role}.");
  const wanted = new Map();
  for (const g of grants.slice(0, 500)) {
    const id = needUuid(g?.project_id, "project_id");
    if (g.role && !PROJECT_ROLES.includes(g.role)) throw badRequest("role must be editor or viewer.");
    wanted.set(id, orgRole === "viewer" ? "viewer" : g.role || "editor");
  }
  const ids = [...wanted.keys()];
  const own = ids.length ? await query("SELECT id FROM projects WHERE org_id = $1 AND id = ANY($2::uuid[])", [ctx.orgId, ids]) : [];
  if (own.length !== ids.length) throw badRequest("One of those projects is not in this organisation.");

  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "DELETE FROM project_members WHERE user_id = $1 AND project_id IN (SELECT id FROM projects WHERE org_id = $2) AND NOT (project_id = ANY($3::uuid[]))",
      [userId, ctx.orgId, ids]
    );
    for (const [projectId, role] of wanted) {
      await client.query(
        `INSERT INTO project_members (project_id, user_id, role, added_by) VALUES ($1,$2,$3,$4)
         ON CONFLICT (project_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
        [projectId, userId, role, who.userId]
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await ctx.audit({ action: "member.projects_set", entityType: "member", entityId: userId, after: { projects: ids.length } });
  return memberProjects(ctx, userId);
}

/* ---------- invitations ---------- */

/** A fresh link and a fresh seven days for a pending invitation (the old link stops working). */
export async function resendInvitation(ctx, id) {
  await requireAction(ctx, "members.invite");
  const inv = await one("SELECT * FROM org_invitations WHERE id = $1 AND org_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL", [needUuid(id, "invitation id"), ctx.orgId]);
  if (!inv) throw notFound("Invitation");
  const token = newToken();
  const days = Number(process.env.INVITE_TTL_DAYS) > 0 ? Number(process.env.INVITE_TTL_DAYS) : 7;
  const expiresAt = new Date(Date.now() + days * 86400000);
  await query("UPDATE org_invitations SET token_hash = $2, expires_at = $3 WHERE id = $1", [inv.id, hashToken(token), expiresAt]);
  const org = await one("SELECT name FROM organizations WHERE id = $1", [ctx.orgId]);
  const who = ctx.actor?.type === "user" ? await one("SELECT name, email FROM users WHERE id = $1", [ctx.actor.id]) : null;
  const names = inv.project_grants?.length ? (await query("SELECT name FROM projects WHERE id = ANY($1::uuid[]) ORDER BY name", [inv.project_grants.map((g) => g.project_id)])).map((p) => p.name) : [];
  const acceptUrl = appUrl(`/invite/${token}`);
  const mail = await sendAccountEmail("invitation", inv.email, { orgName: org?.name || "an organisation", inviterName: who?.name || who?.email || null, role: inv.role, url: acceptUrl, days, projects: names });
  await ctx.audit({ action: "invitation.resent", entityType: "invitation", entityId: inv.id, after: { email: inv.email } });
  return { id: inv.id, email: inv.email, role: inv.role, status: "pending", expires_at: expiresAt, accept_url: acceptUrl, email_sent: Boolean(mail?.ok && !mail?.devLogged) };
}

/* ---------- organisations ---------- */

const cleanName = (name) => {
  const v = String(name || "").trim().replace(/\s+/g, " ");
  if (v.length < 2 || v.length > 80) throw badRequest("The organisation name must be 2 to 80 characters.");
  return v;
};

/** Any signed-in person can start another organisation; they own it and it becomes their active one. */
export async function createOrganisation(ctx, name) {
  if (ctx.actor?.type !== "user") throw forbidden("Creating an organisation needs a signed-in person, not an API key.");
  const clean = cleanName(name);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("INSERT INTO organizations (name) VALUES ($1) RETURNING id, name", [clean]);
    await client.query("INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,'owner')", [rows[0].id, ctx.actor.id]);
    await client.query("UPDATE users SET org_id = $2 WHERE id = $1", [ctx.actor.id, rows[0].id]);
    await client.query("COMMIT");
    return { organisation_id: rows[0].id, name: rows[0].name, role: "owner", active: true };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function renameOrganisation(ctx, name) {
  await requireAction(ctx, "organisation.manage");
  const clean = cleanName(name);
  const before = await one("SELECT name FROM organizations WHERE id = $1", [ctx.orgId]);
  await query("UPDATE organizations SET name = $2 WHERE id = $1", [ctx.orgId, clean]);
  await ctx.audit({ action: "organisation.renamed", entityType: "organisation", entityId: ctx.orgId, before: { name: before?.name }, after: { name: clean } });
  return { organisation_id: ctx.orgId, name: clean };
}

/** The first thing a new owner does: name the organisation. Clears the "name it" hold that an organisation made at sign-in carries. */
export async function setupOrganisation(ctx, name) {
  const renamed = await renameOrganisation(ctx, name);
  await query("UPDATE organizations SET settings = settings - 'setup_pending' WHERE id = $1", [ctx.orgId]);
  return { ...renamed, setup_pending: false };
}

/** Leaves the active organisation (the last owner cannot; see removeMember). */
export async function whoAmI(ctx) {
  const who = await roleOf(ctx);
  return { user_id: who.userId, role: who.role, organisation_id: ctx.orgId, organisation: ctx.orgName };
}

/* ---------- ownership ---------- */

/** The owner hands the organisation to another active member, who becomes owner; the previous owner becomes an admin. */
export async function transferOwnership(ctx, userId, confirm) {
  const who = await requireAction(ctx, "organisation.manage");
  if (!who.userId) throw forbidden("Transferring ownership needs a signed-in owner, not an API key.");
  needUuid(userId, "user id");
  if (userId === who.userId) throw badRequest("Choose someone other than yourself.");
  const org = await one("SELECT name FROM organizations WHERE id = $1", [ctx.orgId]);
  if (String(confirm || "").trim() !== org.name) throw badRequest("Type the organisation name exactly to confirm.");
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`org:${ctx.orgId}`]);
    const { rows } = await client.query("SELECT role, disabled_at FROM org_members WHERE org_id = $1 AND user_id = $2", [ctx.orgId, userId]);
    if (!rows[0] || rows[0].disabled_at) throw notFound("Member");
    await client.query("UPDATE org_members SET role = 'owner' WHERE org_id = $1 AND user_id = $2", [ctx.orgId, userId]);
    await client.query("UPDATE org_members SET role = 'admin' WHERE org_id = $1 AND user_id = $2", [ctx.orgId, who.userId]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await ctx.audit({ action: "organisation.ownership_transferred", entityType: "organisation", entityId: ctx.orgId, before: { owner: who.userId }, after: { owner: userId } });
  const people = await query("SELECT id, email, name FROM users WHERE id = ANY($1::uuid[])", [[who.userId, userId]]);
  const former = people.find((p) => p.id === who.userId);
  const next = people.find((p) => p.id === userId);
  const byName = former?.name || former?.email || null;
  if (next) await sendAccountEmail("ownership_transferred", next.email, { orgName: org.name, byName, newOwner: true, url: appUrl("/app/team") });
  if (former) await sendAccountEmail("ownership_transferred", former.email, { orgName: org.name, byName, newOwner: false, url: appUrl("/app/team") });
  return { organisation_id: ctx.orgId, new_owner: userId, your_role: "admin" };
}

/* ---------- suspending a person ---------- */

/** Suspends or restores a member. A suspended member keeps their history but cannot use this organisation. */
export async function setMemberStatus(ctx, userId, suspended) {
  const who = await roleOf(ctx);
  if (!can(who.role, "members.remove")) throw forbidden("Only an owner or admin can suspend people.");
  needUuid(userId, "user id");
  if (userId === who.userId) throw badRequest("You cannot suspend yourself.");
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`org:${ctx.orgId}`]);
    const { rows } = await client.query("SELECT role, disabled_at FROM org_members WHERE org_id = $1 AND user_id = $2", [ctx.orgId, userId]);
    const target = rows[0];
    if (!target) throw notFound("Member");
    if (!canRemove(who.role, target.role, false)) throw forbidden("An admin can suspend members and viewers, not owners or other admins.");
    if (suspended && target.role === "owner") {
      const { rows: n } = await client.query("SELECT count(*)::int AS n FROM org_members WHERE org_id = $1 AND role = 'owner' AND disabled_at IS NULL", [ctx.orgId]);
      if (n[0].n <= 1) throw conflict("An organisation needs at least one active owner.", { code: "last_owner" });
    }
    await client.query("UPDATE org_members SET disabled_at = $3 WHERE org_id = $1 AND user_id = $2", [ctx.orgId, userId, suspended ? new Date() : null]);
    if (suspended) await rehome(client, userId, ctx.orgId); // they stop acting in this organisation at once
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await ctx.audit({ action: suspended ? "member.suspended" : "member.restored", entityType: "member", entityId: userId, after: { suspended } });
  return { user_id: userId, status: suspended ? "suspended" : "active" };
}

/* ---------- joining by company email domain ---------- */

export async function domainRules(ctx) {
  const who = await requireAction(ctx, "members.invite");
  const rules = await query("SELECT domain, join_role, created_at FROM org_domains WHERE org_id = $1 ORDER BY domain", [ctx.orgId]);
  const me = who.userId ? await one("SELECT email, email_verified_at FROM users WHERE id = $1", [who.userId]) : null;
  const mine = me?.email_verified_at ? domainOf(me.email) : "";
  return { rules, suggestion: mine && !FREE_MAIL.has(mine) && !rules.some((r) => r.domain === mine) ? mine : null, can_edit: who.role === "owner" };
}

/**
 * An owner lets people with a verified email on their company's domain join automatically. Only the owner's own verified domain can be
 * claimed (that is the proof of ownership), never a free mail provider, and one organisation per domain.
 */
export async function setDomainRule(ctx, domain, joinRole = "viewer") {
  const who = await requireAction(ctx, "organisation.manage");
  if (!["member", "viewer"].includes(joinRole)) throw badRequest("People who join this way can be members or viewers.");
  const d = String(domain || "").trim().toLowerCase().replace(/^@/, "");
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) throw badRequest("Enter a domain such as company.com.");
  if (FREE_MAIL.has(d)) throw badRequest("A free email provider cannot be claimed by one organisation.");
  const me = who.userId ? await one("SELECT email, email_verified_at FROM users WHERE id = $1", [who.userId]) : null;
  if (!me?.email_verified_at) throw forbidden("Confirm your own email address first; it proves you own the domain.");
  if (domainOf(me.email) !== d) throw forbidden(`You can only claim the domain of your own verified email (${domainOf(me.email)}).`);
  const taken = await one("SELECT org_id FROM org_domains WHERE domain = $1", [d]);
  if (taken && taken.org_id !== ctx.orgId) throw conflict("Another organisation already uses that domain.", { code: "domain_taken" });
  await query(
    `INSERT INTO org_domains (org_id, domain, join_role, created_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (org_id, domain) DO UPDATE SET join_role = EXCLUDED.join_role`,
    [ctx.orgId, d, joinRole, who.userId]
  );
  await ctx.audit({ action: "domain.enabled", entityType: "domain", entityId: d, after: { domain: d, join_role: joinRole } });
  return { domain: d, join_role: joinRole };
}

export async function removeDomainRule(ctx, domain) {
  await requireAction(ctx, "organisation.manage");
  const d = String(domain || "").trim().toLowerCase();
  const row = await one("DELETE FROM org_domains WHERE org_id = $1 AND domain = $2 RETURNING domain", [ctx.orgId, d]);
  if (!row) throw notFound("Domain");
  await ctx.audit({ action: "domain.disabled", entityType: "domain", entityId: d, before: { domain: d }, after: null });
  return { domain: d, removed: true };
}

/* ---------- activity ---------- */

/** Who did what in this organisation (invitations, roles, sharing, suspension, ownership), newest first. Owners and admins. */
export async function activity(ctx, { limit = 50, before = null } = {}) {
  const { entries } = await accountAuditLog(ctx, { limit, before });
  const ids = [...new Set(entries.filter((e) => e.actor_type === "user" && e.actor_id).map((e) => e.actor_id))];
  const users = ids.length ? await query("SELECT id, email, name FROM users WHERE id = ANY($1::uuid[])", [ids]).catch(() => []) : [];
  const by = new Map(users.map((u) => [u.id, u]));
  return {
    entries: entries.map((e) => ({
      id: e.id,
      at: e.created_at,
      action: e.action,
      entity_type: e.entity_type,
      entity_id: e.entity_id,
      actor: e.actor_type === "user" ? by.get(e.actor_id)?.name || by.get(e.actor_id)?.email || "A member" : e.actor_type === "api_key" ? "An API key" : "CiteXL",
      before: e.before,
      after: e.after,
    })),
  };
}
