import crypto from "node:crypto";
import { getPool, query, one } from "../../db/index.js";
import { ApiError, badRequest, forbidden, notFound, conflict, requireUuid } from "../core/errors.js";
import { recordAudit } from "../core/audit.js";
import { hashPassword, verifyPassword, validatePassword, validateEmail } from "../../lib/auth.js";
import { sendAccountEmail, appUrl } from "./emails.js";
import { cancelSubscription } from "./stripe.js";
import { assertRoomForMember } from "../core/limits.js";

/**
 * Organisation members, invitations, roles, email verification and the account's own data (export, delete).
 *
 * Model: users.org_id is the ACTIVE organisation of a person (what the session uses); org_members lists every organisation
 * they belong to with a role there. A signed-in person acts with their role in the active organisation. An API key acts
 * as an admin of its organisation (never owner). Internal system contexts (jobs, tests) act as owner.
 *
 * Roles: owner (everything, billing payments, role changes, may delete the organisation), admin (invite and remove
 * members, share projects, read billing, audit log), member (use the projects shared with them and create their own),
 * viewer (read the projects shared with them, change nothing). There is always at least one owner.
 */

export const ROLES = ["owner", "admin", "member", "viewer"];
/** Owners and admins reach every project in the organisation; members and viewers only the ones shared with them. */
export const SEES_ALL_PROJECTS = ["owner", "admin"];
export const PROJECT_ROLES = ["editor", "viewer"];

export const ACTION_ROLES = {
  "members.view": ["owner", "admin", "member", "viewer"],
  "members.invite": ["owner", "admin"],
  "members.role": ["owner"],
  "members.remove": ["owner", "admin"],
  "projects.share": ["owner", "admin"],
  "projects.create": ["owner", "admin", "member"],
  "projects.manage": ["owner", "admin"],
  "integrations.manage": ["owner", "admin"],
  "organisation.manage": ["owner"],
  "organisation.settings": ["owner", "admin"],
  "spend.cap": ["owner"],
  "billing.read": ["owner", "admin"],
  "billing.pay": ["owner"],
  "audit.read": ["owner", "admin"],
  "ads.approve": ["owner", "admin"],
};
export const can = (role, action) => Boolean(ACTION_ROLES[action]?.includes(role));

/** An admin may invite plain members only; an owner may invite admins and members. Owners are made by changing a role. */
export const canInviteRole = (actorRole, role) => (actorRole === "owner" ? ["admin", "member", "viewer"].includes(role) : actorRole === "admin" ? ["member", "viewer"].includes(role) : false);

/** Owners remove anyone, admins remove members and viewers, anyone may remove themselves (leave). */
export const canRemove = (actorRole, targetRole, isSelf) => isSelf || actorRole === "owner" || (actorRole === "admin" && (targetRole === "member" || targetRole === "viewer"));

export const hashToken = (token) => crypto.createHash("sha256").update(String(token)).digest("hex");
export const newToken = () => crypto.randomBytes(32).toString("base64url");

export function invitationStatus(row, now = new Date()) {
  if (row.accepted_at) return "accepted";
  if (row.revoked_at) return "revoked";
  if (new Date(row.expires_at).getTime() <= now.getTime()) return "expired";
  return "pending";
}

const inviteTtlDays = () => {
  const d = Number(process.env.INVITE_TTL_DAYS);
  return Number.isFinite(d) && d > 0 ? d : 7;
};

/* ---------- transactions ---------- */

async function tx(lockKey, fn) {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    if (lockKey) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [lockKey]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
const rows = async (client, text, params) => (await client.query(text, params)).rows;

/* ---------- roles ---------- */

/** The role of a person in an organisation, or null. Heals a legacy account that predates org_members. */
export async function memberRole(orgId, userId) {
  const row = await one("SELECT role, disabled_at FROM org_members WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
  if (row) return row.disabled_at ? null : row.role;
  const user = await one("SELECT org_id FROM users WHERE id = $1", [userId]);
  if (!user || user.org_id !== orgId) return null;
  const hasOwner = await one("SELECT 1 AS x FROM org_members WHERE org_id = $1 AND role = 'owner' LIMIT 1", [orgId]);
  const role = hasOwner ? "member" : "owner";
  await query("INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [orgId, userId, role]);
  return role;
}

/** {role, userId} of the caller in the context's organisation. */
export async function roleOf(ctx) {
  const type = ctx?.actor?.type;
  if (type === "user") {
    if (ctx.acting && ctx.platformAdmin) return { role: "owner", userId: ctx.actor.id }; // a platform admin working inside a client (see registry.js)
    const role = await memberRole(ctx.orgId, ctx.actor.id);
    if (!role) throw forbidden("You are not a member of this organisation.");
    return { role, userId: ctx.actor.id };
  }
  if (type === "api_key") return { role: "admin", userId: null };
  return { role: "owner", userId: null };
}

/** Throws a typed 403 unless the caller's role may perform `action` (see ACTION_ROLES). */
export async function requireAction(ctx, action) {
  const who = await roleOf(ctx);
  if (!can(who.role, action)) {
    throw new ApiError(403, "forbidden", `This needs the ${ACTION_ROLES[action].join(" or ")} role in the organisation. You are ${who.role === "member" ? "a member" : `the ${who.role}`}.`, { required_roles: ACTION_ROLES[action], role: who.role });
  }
  return who;
}

const requirePerson = (ctx, what) => {
  if (ctx?.actor?.type !== "user") throw forbidden(`${what} needs a signed-in person, not an API key.`);
  return ctx.actor.id;
};

/* ---------- members ---------- */

export async function listMembers(ctx) {
  const who = await requireAction(ctx, "members.view");
  const org = await one("SELECT id, name FROM organizations WHERE id = $1", [ctx.orgId]);
  const members = await query(
    `SELECT u.id AS user_id, u.email, u.name, m.role, m.created_at AS joined_at, m.disabled_at, u.last_login_at, (u.email_verified_at IS NOT NULL) AS email_verified
       FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END, m.created_at`,
    [ctx.orgId]
  );
  return {
    organisation: org,
    your_role: who.role,
    members: members.map((m) => ({ ...m, status: m.disabled_at ? "suspended" : "active", is_you: who.userId === m.user_id })),
    invitations: can(who.role, "members.invite") ? await listInvitations(ctx.orgId) : [],
  };
}

export async function changeRole(ctx, userId, role) {
  await requireAction(ctx, "members.role");
  requireUuid(userId, "user id");
  if (!ROLES.includes(role)) throw badRequest("role must be owner, admin, member or viewer.");
  return tx(`org:${ctx.orgId}`, async (client) => {
    const [target] = await rows(client, "SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2", [ctx.orgId, userId]);
    if (!target) throw notFound("Member");
    if (target.role === "owner" && role !== "owner") {
      const [{ n }] = await rows(client, "SELECT count(*)::int AS n FROM org_members WHERE org_id = $1 AND role = 'owner'", [ctx.orgId]);
      if (n <= 1) throw conflict("An organisation needs at least one owner. Make someone else an owner first.", { code: "last_owner" });
    }
    await client.query("UPDATE org_members SET role = $3 WHERE org_id = $1 AND user_id = $2", [ctx.orgId, userId, role]);
    return { user_id: userId, role, previous_role: target.role, changed: target.role !== role };
  }).then(async (out) => {
    if (out.changed) {
      await ctx.audit({ action: "member.role_changed", entityType: "member", entityId: userId, before: { role: out.previous_role }, after: { role: out.role } });
      const target = await one("SELECT u.email FROM users u WHERE u.id = $1", [userId]);
      const org = await one("SELECT name FROM organizations WHERE id = $1", [ctx.orgId]);
      const by = ctx.actor?.type === "user" ? await one("SELECT name, email FROM users WHERE id = $1", [ctx.actor.id]) : null;
      if (target) await sendAccountEmail("role_changed", target.email, { orgName: org?.name || "your organisation", role: out.role, previousRole: out.previous_role, byName: by?.name || by?.email || null, url: appUrl("/app") });
    }
    return out;
  });
}

/** Moves a person's active organisation off `leavingOrgId` (to another they belong to, or a fresh personal one). */
export async function rehome(client, userId, leavingOrgId) {
  const [cur] = await rows(client, "SELECT org_id, email FROM users WHERE id = $1", [userId]);
  if (!cur || cur.org_id !== leavingOrgId) return null;
  const [other] = await rows(client, "SELECT org_id FROM org_members WHERE user_id = $1 AND org_id <> $2 AND disabled_at IS NULL ORDER BY created_at LIMIT 1", [userId, leavingOrgId]);
  let target = other?.org_id;
  if (!target) {
    const [org] = await rows(client, "INSERT INTO organizations (name) VALUES ($1) RETURNING id", [String(cur.email).split("@")[1] || "Personal"]);
    target = org.id;
    await client.query("INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,'owner') ON CONFLICT DO NOTHING", [target, userId]);
  }
  await client.query("UPDATE users SET org_id = $2 WHERE id = $1", [userId, target]);
  return target;
}

export async function removeMember(ctx, userId) {
  requireUuid(userId, "user id");
  const who = await roleOf(ctx);
  const isSelf = who.userId === userId;
  if (!isSelf && !can(who.role, "members.remove")) {
    throw new ApiError(403, "forbidden", "Only an owner or admin can remove members.", { required_roles: ACTION_ROLES["members.remove"], role: who.role });
  }
  const out = await tx(`org:${ctx.orgId}`, async (client) => {
    const [target] = await rows(client, "SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2", [ctx.orgId, userId]);
    if (!target) throw notFound("Member");
    if (!canRemove(who.role, target.role, isSelf)) throw forbidden("An admin can remove members, not owners or other admins.");
    if (target.role === "owner") {
      const [{ n }] = await rows(client, "SELECT count(*)::int AS n FROM org_members WHERE org_id = $1 AND role = 'owner'", [ctx.orgId]);
      if (n <= 1) throw conflict("An organisation needs at least one owner. Make someone else an owner first.", { code: "last_owner" });
    }
    await client.query("DELETE FROM org_members WHERE org_id = $1 AND user_id = $2", [ctx.orgId, userId]);
    // Their project access in this organisation goes with them, so it does not come back if they are invited again.
    await client.query("DELETE FROM project_members WHERE user_id = $2 AND project_id IN (SELECT id FROM projects WHERE org_id = $1)", [ctx.orgId, userId]);
    const movedTo = await rehome(client, userId, ctx.orgId);
    return { user_id: userId, removed: true, role: target.role, active_organisation_changed: Boolean(movedTo) };
  });
  await ctx.audit({ action: isSelf ? "member.left" : "member.removed", entityType: "member", entityId: userId, before: { role: out.role }, after: null });
  return out;
}

/* ---------- invitations ---------- */

export async function listInvitations(orgId) {
  const list = await query(
    `SELECT i.id, i.email, i.role, i.project_grants, i.expires_at, i.accepted_at, i.revoked_at, i.created_at, u.email AS invited_by_email
       FROM org_invitations i LEFT JOIN users u ON u.id = i.invited_by
      WHERE i.org_id = $1 AND i.accepted_at IS NULL AND i.revoked_at IS NULL ORDER BY i.created_at DESC`,
    [orgId]
  );
  return list.map((i) => ({ id: i.id, email: i.email, role: i.role, project_grants: i.project_grants || [], status: invitationStatus(i), expires_at: i.expires_at, created_at: i.created_at, invited_by: i.invited_by_email || null }));
}

/**
 * The project access an invitation carries, checked against the organisation: only its own projects, a known project role, no
 * duplicates. Owners and admins already reach every project, so grants only apply to members and viewers. A viewer is never
 * given more than viewer access.
 */
export async function cleanGrants(orgId, role, grants) {
  if (!Array.isArray(grants) || !grants.length || SEES_ALL_PROJECTS.includes(role)) return [];
  const wanted = new Map();
  for (const g of grants.slice(0, 200)) {
    const id = String(g?.project_id || "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw badRequest("project_grants needs project ids.");
    const projectRole = PROJECT_ROLES.includes(g.role) ? g.role : "viewer";
    wanted.set(id, role === "viewer" ? "viewer" : projectRole);
  }
  const ids = [...wanted.keys()];
  const own = await query("SELECT id FROM projects WHERE org_id = $1 AND id = ANY($2::uuid[])", [orgId, ids]);
  if (own.length !== ids.length) throw badRequest("One of those projects is not in this organisation.");
  return ids.map((project_id) => ({ project_id, role: wanted.get(project_id) }));
}

async function projectNames(grants) {
  if (!grants?.length) return [];
  const list = await query("SELECT name FROM projects WHERE id = ANY($1::uuid[]) ORDER BY name", [grants.map((g) => g.project_id)]);
  return list.map((p) => p.name);
}

/** Creates an invitation (replacing an open one for the same address) and emails the link. */
export async function createInvitation(ctx, { email, role = "member", project_grants = [] }) {
  const who = await requireAction(ctx, "members.invite");
  const check = validateEmail(email);
  if (!check.ok) throw badRequest(check.error);
  if (!["admin", "member", "viewer"].includes(role)) throw badRequest(role === "owner" ? "Invite as admin, member or viewer, then change the role to owner." : "role must be admin, member or viewer.");
  if (!canInviteRole(who.role, role)) throw new ApiError(403, "forbidden", "Only an owner can invite an admin.", { role: who.role });
  const existing = await one("SELECT 1 AS x FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND lower(u.email) = $2", [ctx.orgId, check.value]);
  if (existing) throw conflict("That person is already a member of this organisation.", { code: "already_member" });

  await assertRoomForMember(ctx.orgId);
  const grants = await cleanGrants(ctx.orgId, role, project_grants);
  const token = newToken();
  const days = inviteTtlDays();
  const expiresAt = new Date(Date.now() + days * 86400000);
  const row = await tx(`org:${ctx.orgId}`, async (client) => {
    await client.query("UPDATE org_invitations SET revoked_at = now() WHERE org_id = $1 AND lower(email) = $2 AND accepted_at IS NULL AND revoked_at IS NULL", [ctx.orgId, check.value]);
    const [inserted] = await rows(
      client,
      "INSERT INTO org_invitations (org_id, email, role, token_hash, invited_by, expires_at, project_grants) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, email, role, expires_at, created_at",
      [ctx.orgId, check.value, role, hashToken(token), who.userId, expiresAt, JSON.stringify(grants)]
    );
    return inserted;
  });
  const org = await one("SELECT name FROM organizations WHERE id = $1", [ctx.orgId]);
  const inviter = who.userId ? await one("SELECT name, email FROM users WHERE id = $1", [who.userId]) : null;
  const acceptUrl = appUrl(`/invite/${token}`);
  const mail = await sendAccountEmail("invitation", check.value, { orgName: org?.name || "an organisation", inviterName: inviter?.name || inviter?.email || null, role, url: acceptUrl, days, projects: await projectNames(grants) });
  await ctx.audit({ action: "invitation.created", entityType: "invitation", entityId: row.id, after: { email: row.email, role: row.role, expires_at: row.expires_at, projects: grants.length } });
  return { id: row.id, email: row.email, role: row.role, project_grants: grants, status: "pending", expires_at: row.expires_at, accept_url: acceptUrl, email_sent: Boolean(mail?.ok && !mail?.devLogged) };
}

export async function revokeInvitation(ctx, id) {
  await requireAction(ctx, "members.invite");
  requireUuid(id, "invitation id");
  const row = await one("UPDATE org_invitations SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id, email", [id, ctx.orgId]);
  if (!row) throw notFound("Invitation");
  await ctx.audit({ action: "invitation.revoked", entityType: "invitation", entityId: id, before: { email: row.email }, after: null });
  return { id, revoked: true };
}

const invitationByToken = (token) => one("SELECT i.*, o.name AS org_name FROM org_invitations i JOIN organizations o ON o.id = i.org_id WHERE i.token_hash = $1", [hashToken(token)]);

/** Public: what an invitation link is for. */
export async function previewInvitation(token, now = new Date()) {
  const inv = await invitationByToken(token);
  if (!inv) throw notFound("Invitation");
  const has_account = Boolean(await one("SELECT 1 AS x FROM users WHERE lower(email) = $1", [inv.email.toLowerCase()]));
  return { organisation: inv.org_name, email: inv.email, role: inv.role, projects: await projectNames(inv.project_grants), has_account, status: invitationStatus(inv, now), expires_at: inv.expires_at };
}

/** Adds the person to the invitation's organisation, applies its project grants and marks it used. Their active organisation becomes it. */
export async function joinOrganisation(inv, userId) {
  const already = await one("SELECT 1 AS x FROM org_members WHERE org_id = $1 AND user_id = $2", [inv.org_id, userId]);
  if (!already) await assertRoomForMember(inv.org_id, { forAccept: true });
  await tx(`org:${inv.org_id}`, async (client) => {
    await client.query("INSERT INTO org_members (org_id, user_id, role, invited_by) VALUES ($1,$2,$3,$4) ON CONFLICT (org_id, user_id) DO NOTHING", [inv.org_id, userId, inv.role, inv.invited_by]);
    for (const g of inv.project_grants || []) {
      await client.query(
        "INSERT INTO project_members (project_id, user_id, role, added_by) SELECT p.id, $2, $3, $4 FROM projects p WHERE p.id = $1 AND p.org_id = $5 ON CONFLICT (project_id, user_id) DO NOTHING",
        [g.project_id, userId, g.role, inv.invited_by, inv.org_id]
      );
    }
    await client.query("UPDATE org_invitations SET accepted_at = now(), accepted_by = $2 WHERE id = $1", [inv.id, userId]);
    await client.query("UPDATE users SET org_id = $2, email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1 AND lower(email) = $3", [userId, inv.org_id, inv.email.toLowerCase()]);
  });
}

/** The invitation row for a raw token, with the organisation name (null when unknown). */
export const findInvitation = (token) => invitationByToken(String(token || ""));

/** The signed-in person joins the organisation and it becomes their active one. Their email must match the invitation. */
export async function acceptInvitation(ctx, token, now = new Date()) {
  const userId = requirePerson(ctx, "Accepting an invitation");
  const inv = await invitationByToken(token);
  if (!inv) throw notFound("Invitation");
  const status = invitationStatus(inv, now);
  if (status === "expired") throw new ApiError(410, "invitation_expired", "This invitation has expired. Ask for a new one.");
  if (status === "revoked") throw new ApiError(410, "invitation_revoked", "This invitation was withdrawn.");
  if (status === "accepted") throw conflict("This invitation was already used.", { code: "invitation_used" });
  const user = await one("SELECT id, email FROM users WHERE id = $1", [userId]);
  if (!user || user.email.toLowerCase() !== inv.email.toLowerCase()) {
    throw new ApiError(403, "wrong_account", `This invitation is for ${inv.email}. Sign in with that address.`);
  }
  await joinOrganisation(inv, userId);
  const role = await memberRole(inv.org_id, userId);
  await recordAudit({ actor: ctx.actor, orgId: inv.org_id, action: "invitation.accepted", entityType: "invitation", entityId: inv.id, after: { user_id: userId, role }, requestId: ctx.requestId });
  ctx.audited = true;
  return { organisation_id: inv.org_id, organisation: inv.org_name, role, active: true };
}

/* ---------- a person's organisations ---------- */

export async function listOrganisations(ctx) {
  const userId = requirePerson(ctx, "Listing your organisations");
  const list = await query(
    `SELECT o.id, o.name, m.role, (o.id = u.org_id) AS active FROM org_members m
       JOIN organizations o ON o.id = m.org_id JOIN users u ON u.id = m.user_id WHERE m.user_id = $1 AND m.disabled_at IS NULL ORDER BY o.name`,
    [userId]
  );
  return { organisations: list };
}

export async function switchOrganisation(ctx, orgId) {
  const userId = requirePerson(ctx, "Switching organisation");
  requireUuid(orgId, "organisation id");
  const role = await one("SELECT role FROM org_members WHERE org_id = $1 AND user_id = $2 AND disabled_at IS NULL", [orgId, userId]);
  if (!role) throw forbidden("You are not a member of that organisation.");
  await query("UPDATE users SET org_id = $2 WHERE id = $1", [userId, orgId]);
  return { organisation_id: orgId, role: role.role, active: true };
}

/* ---------- joining by company email domain ---------- */

/** Free and personal mail providers can never be claimed by an organisation. */
export const FREE_MAIL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "ymail.com", "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "gmx.com", "zoho.com", "mail.com", "yandex.com", "rediffmail.com"]);
export const domainOf = (email) => String(email || "").trim().toLowerCase().split("@")[1] || "";

/**
 * When a person's VERIFIED email is on a domain an organisation has claimed, they join it with the role the owner chose (no project
 * access: an owner or admin shares projects afterwards). Returns the organisation joined, or null.
 */
export async function autoJoinByDomain(userId) {
  const u = await one("SELECT id, email, email_verified_at FROM users WHERE id = $1", [userId]);
  if (!u || !u.email_verified_at) return null;
  const d = domainOf(u.email);
  if (!d || FREE_MAIL.has(d)) return null;
  const rule = await one("SELECT d.org_id, d.join_role, o.name FROM org_domains d JOIN organizations o ON o.id = d.org_id WHERE d.domain = $1 AND o.suspended_at IS NULL", [d]);
  if (!rule) return null;
  const added = await one("INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT (org_id, user_id) DO NOTHING RETURNING role", [rule.org_id, userId, rule.join_role]);
  if (!added) return null;
  await recordAudit({ actor: { type: "system", id: "domain-join" }, orgId: rule.org_id, action: "member.joined_by_domain", entityType: "member", entityId: userId, after: { role: rule.join_role, domain: d } });
  return { organisation_id: rule.org_id, organisation: rule.name, role: rule.join_role };
}

/* ---------- email verification ---------- */

const VERIFY_TTL_MS = 24 * 3600000;

/** Stores a fresh token (hashed) and returns the raw one. Earlier unused tokens for the address stop working. */
export async function createEmailVerification(user) {
  const token = newToken();
  await query("UPDATE email_verifications SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [user.id]);
  await query("INSERT INTO email_verifications (user_id, email, token_hash, expires_at) VALUES ($1,$2,$3,$4)", [user.id, user.email.toLowerCase(), hashToken(token), new Date(Date.now() + VERIFY_TTL_MS)]);
  return token;
}

/** Emails the verification link. Skips (without error) when the address is already verified or a link went out a minute ago. */
export async function sendVerificationEmail(user) {
  const row = await one("SELECT id, email, name, email_verified_at FROM users WHERE id = $1", [user.id]);
  if (!row) return { sent: false, reason: "no_user" };
  if (row.email_verified_at) return { sent: false, reason: "already_verified" };
  const recent = await one("SELECT created_at FROM email_verifications WHERE user_id = $1 AND created_at > now() - interval '60 seconds' ORDER BY created_at DESC LIMIT 1", [row.id]);
  if (recent) return { sent: false, reason: "sent_recently", retry_after_s: 60 };
  const token = await createEmailVerification(row);
  await sendAccountEmail("verify_email", row.email, { name: row.name, url: appUrl(`/verify-email?token=${encodeURIComponent(token)}`) });
  return { sent: true };
}

export async function verifyEmail(token) {
  const row = await one("SELECT id, user_id, email FROM email_verifications WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()", [hashToken(token || "")]);
  if (!row) throw new ApiError(400, "invalid_token", "This confirmation link is invalid or has expired. Request a new one.");
  await query("UPDATE email_verifications SET used_at = now() WHERE id = $1", [row.id]);
  const done = await one("UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1 AND lower(email) = $2 RETURNING id", [row.user_id, row.email.toLowerCase()]);
  if (!done) throw new ApiError(400, "invalid_token", "The email address on this account has changed. Request a new confirmation link.");
  const joined = await autoJoinByDomain(row.user_id).catch(() => null);
  return { verified: true, ...(joined ? { joined } : {}) };
}

/* ---------- the account ---------- */

export async function getAccount(ctx) {
  const userId = requirePerson(ctx, "Reading the account");
  const user = await one("SELECT id, email, name, created_at, email_verified_at FROM users WHERE id = $1", [userId]);
  if (!user) throw notFound("Account");
  const org = await one("SELECT id, name FROM organizations WHERE id = $1", [ctx.orgId]);
  const role = await memberRole(ctx.orgId, userId);
  return {
    user: { id: user.id, email: user.email, name: user.name, email_verified: Boolean(user.email_verified_at), created_at: user.created_at },
    organisation: org,
    role,
    ...(await listOrganisations(ctx)),
  };
}

export async function updateProfile(ctx, { name }) {
  const userId = requirePerson(ctx, "Changing the profile");
  const clean = String(name ?? "").trim().slice(0, 120);
  await query("UPDATE users SET name = $2 WHERE id = $1", [userId, clean]);
  return { name: clean };
}

export async function changePassword(ctx, { currentPassword, newPassword }) {
  const userId = requirePerson(ctx, "Changing the password");
  const user = await one("SELECT password_hash FROM users WHERE id = $1", [userId]);
  if (!user || !verifyPassword(String(currentPassword || ""), user.password_hash)) throw new ApiError(400, "wrong_password", "The current password is not correct.");
  const check = validatePassword(newPassword);
  if (!check.ok) throw badRequest(check.error);
  await query("UPDATE users SET password_hash = $2 WHERE id = $1", [userId, hashPassword(check.value)]);
  const me = await one("SELECT email, name FROM users WHERE id = $1", [userId]);
  if (me) await sendAccountEmail("password_changed", me.email, { name: me.name, url: appUrl("/forgot-password"), when: new Date().toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC" });
  return { changed: true };
}

export async function accountAuditLog(ctx, { limit = 100, before = null } = {}) {
  await requireAction(ctx, "audit.read");
  const params = [ctx.orgId, Math.min(Math.max(Number(limit) || 100, 1), 500)];
  let extra = "";
  if (before) {
    params.push(Number(before));
    extra = ` AND id < $${params.length}`;
  }
  const list = await query(
    `SELECT id, actor_type, actor_id, action, entity_type, entity_id, before, after, created_at FROM audit_log
      WHERE org_id = $1 AND entity_type IN ('member','invitation','account','billing','organisation','project_access','domain')${extra} ORDER BY id DESC LIMIT $2`,
    params
  );
  return { entries: list };
}

/* ---------- GDPR: export and delete ---------- */

const PROJECT_TABLES = ["pages", "page_issues"];
const ROW_CAP = 20000;

/**
 * Everything we hold about the caller: their profile and memberships, and for an owner or admin the organisation's data
 * (projects, crawled pages and issues, API key metadata, billing records, usage). Secrets are left
 * out: password hash, session ids, API key hashes.
 */
export async function exportAccount(ctx) {
  const userId = requirePerson(ctx, "Exporting account data");
  const who = await roleOf(ctx);
  const user = await one("SELECT id, email, name, created_at, email_verified_at FROM users WHERE id = $1", [userId]);
  const out = {
    format: "geolytics-account-export",
    version: 1,
    exported_at: new Date().toISOString(),
    user,
    memberships: await query("SELECT m.org_id, o.name AS organisation, m.role, m.created_at FROM org_members m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = $1", [userId]),
    actions_by_you: await query("SELECT action, entity_type, entity_id, created_at FROM audit_log WHERE actor_type = 'user' AND actor_id = $1 ORDER BY id DESC LIMIT 2000", [String(userId)]),
  };
  if (can(who.role, "audit.read")) {
    const orgId = ctx.orgId;
    out.organisation = {
      ...(await one("SELECT id, name, created_at FROM organizations WHERE id = $1", [orgId])),
      members: await query("SELECT u.email, u.name, m.role, m.created_at FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1", [orgId]),
      projects: await query("SELECT id, name, url, domain, created_at FROM projects WHERE org_id = $1", [orgId]),
      api_keys: await query("SELECT id, name, key_prefix, last_used_at, revoked_at, created_at FROM api_keys WHERE org_id = $1", [orgId]),
      customer: await one("SELECT plan_id, provider, status, current_period_start, current_period_end, created_at FROM customers WHERE org_id = $1", [orgId]),
      invoices: await query("SELECT number, status, amount_usd, currency, description, created_at FROM invoices WHERE org_id = $1 ORDER BY created_at", [orgId]),
      credit_ledger: await query("SELECT kind, amount_usd, balance_after, connector, vendor_cost_usd, note, created_at FROM credit_ledger WHERE org_id = $1 ORDER BY id DESC LIMIT $2", [orgId, ROW_CAP]),
      usage_events: await query("SELECT connector, cost, note, created_at FROM usage_events WHERE org_id = $1 ORDER BY id DESC LIMIT $2", [orgId, ROW_CAP]),
      account_log: (await accountAuditLog(ctx, { limit: 500 })).entries,
    };
    const ids = out.organisation.projects.map((p) => p.id);
    out.project_data = {};
    for (const table of PROJECT_TABLES) {
      try {
        out.project_data[table] = ids.length ? await query(`SELECT * FROM ${table} WHERE project_id = ANY($1) LIMIT ${ROW_CAP}`, [ids]) : [];
      } catch {
        out.project_data[table] = { unavailable: true };
      }
    }
    out.notes = ["Large per-project tables (pages, answers, citations, job logs) are available through the API and the CSV exports."];
  }
  await ctx.audit({ action: "account.exported", entityType: "account", entityId: userId });
  return out;
}

/**
 * Deletes the caller's account. They must type their email address. An owner who is the only owner of an organisation that
 * still has other members must hand over ownership first (409 transfer_ownership_first). An organisation whose only member
 * is the caller is deleted with everything in it; in any other organisation the caller just leaves.
 */
export async function deleteAccount(ctx, { confirm }, { env = process.env, fetch: fetchImpl } = {}) {
  const userId = requirePerson(ctx, "Deleting an account");
  const user = await one("SELECT id, email FROM users WHERE id = $1", [userId]);
  if (!user) throw notFound("Account");
  if (String(confirm || "").trim().toLowerCase() !== user.email.toLowerCase()) {
    throw new ApiError(400, "confirmation_required", "Type your email address to confirm that you want to delete this account.");
  }
  const active = await one("SELECT org_id FROM users WHERE id = $1", [userId]);
  if (active?.org_id) await memberRole(active.org_id, userId); // heal a legacy account first

  const memberships = await query(
    `SELECT m.org_id, m.role,
            (SELECT count(*)::int FROM org_members x WHERE x.org_id = m.org_id) AS members,
            (SELECT count(*)::int FROM org_members x WHERE x.org_id = m.org_id AND x.role = 'owner') AS owners
       FROM org_members m WHERE m.user_id = $1`,
    [userId]
  );
  const blockers = memberships.filter((m) => m.role === "owner" && m.owners === 1 && m.members > 1);
  if (blockers.length) {
    throw conflict("You are the only owner of an organisation that has other members. Make another member an owner, or remove them, then try again.", { code: "transfer_ownership_first", organisation_ids: blockers.map((b) => b.org_id) });
  }

  const deleted = [];
  const left = [];
  for (const m of memberships) {
    if (m.members === 1) {
      const customer = await one("SELECT provider_subscription_id FROM customers WHERE org_id = $1", [m.org_id]);
      if (customer?.provider_subscription_id) await cancelSubscription(customer.provider_subscription_id, { env, fetch: fetchImpl });
      await query("UPDATE users SET org_id = NULL WHERE org_id = $1 AND id <> $2", [m.org_id, userId]);
      await query("DELETE FROM job_logs WHERE job_id IN (SELECT id FROM jobs WHERE org_id = $1)", [m.org_id]).catch(() => {});
      await query("DELETE FROM audit_log WHERE org_id = $1", [m.org_id]);
      await query("DELETE FROM organizations WHERE id = $1", [m.org_id]);
      deleted.push(m.org_id);
    } else {
      await query("DELETE FROM org_members WHERE org_id = $1 AND user_id = $2", [m.org_id, userId]);
      left.push(m.org_id);
    }
  }
  await query("DELETE FROM users WHERE id = $1", [userId]);
  await recordAudit({ actor: { type: "system", id: "account_deletion" }, action: "account.deleted", entityType: "account", entityId: userId, after: { organisations_deleted: deleted.length, organisations_left: left.length }, requestId: ctx.requestId });
  ctx.audited = true;
  return { deleted: true, organisations_deleted: deleted, organisations_left: left };
}
