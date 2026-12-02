import { query, one } from "../../db/index.js";
import { badRequest, conflict } from "./errors.js";
import { getDefaults } from "./defaults.js";

/**
 * Limits for one organisation: how many websites (archived ones do not count) and how many people (members plus invitations still
 * open). An organisation's own value (set by CiteXL) wins; without one it gets the CiteXL default (see defaults.js); with neither
 * there is no limit. Kept apart from the services that use it so the invitation code
 * and the project code can both check it without importing each other.
 */

export async function getLimits(orgId) {
  const row = await one("SELECT max_projects, max_members FROM org_limits WHERE org_id = $1", [orgId]);
  const defaults = await getDefaults();
  const [projects, members, invites] = await Promise.all([
    one("SELECT count(*)::int AS n FROM projects WHERE org_id = $1 AND archived_at IS NULL", [orgId]),
    one("SELECT count(*)::int AS n FROM org_members WHERE org_id = $1 AND disabled_at IS NULL", [orgId]),
    one("SELECT count(*)::int AS n FROM org_invitations WHERE org_id = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()", [orgId]),
  ]);
  // A plan granted to this organisation for a time (a partner, a pilot) lifts these two limits to that plan's, while the grant lasts.
  // Billing off, or no grants table yet, means no grant.
  let grant = null;
  try {
    grant = await one(
      `SELECT p.limits FROM plan_grants g JOIN plans p ON p.id = g.plan_id
        WHERE g.org_id = $1 AND g.revoked_at IS NULL AND g.starts_at <= now() AND g.ends_at > now() ORDER BY p.sort_order DESC LIMIT 1`,
      [orgId]
    );
  } catch { /* the plans tables are not installed */ }
  // The limit of the plan the organisation is on (edited in Platform > Plans), used when an admin has not set one for this organisation.
  // A plan that does not name a number leaves the platform default in force.
  let planLimits = null;
  try {
    planLimits = (await one("SELECT pl.limits FROM customers c JOIN plans pl ON pl.id = c.plan_id WHERE c.org_id = $1", [orgId]))?.limits || null;
  } catch { /* the plans tables are not installed */ }
  const fromPlan = (k) => (planLimits && planLimits[k] !== undefined && planLimits[k] !== null ? Number(planLimits[k]) : undefined);
  // A plan that names no number for it does not limit it (null); otherwise the grant only ever raises the limit.
  const more = (own, granted) => (!grant ? own : granted === undefined ? null : own === null || own === undefined ? own : Math.max(own, granted));
  return {
    max_projects: more(row?.max_projects ?? fromPlan("max_projects") ?? defaults.max_projects, grant?.limits?.max_projects),
    max_members: more(row?.max_members ?? fromPlan("max_members") ?? defaults.max_members, grant?.limits?.max_members),
    own_max_projects: row?.max_projects ?? null,
    own_max_members: row?.max_members ?? null,
    default_max_projects: defaults.max_projects,
    default_max_members: defaults.max_members,
    projects_used: projects.n,
    members_used: members.n,
    invitations_pending: invites.n,
  };
}

export async function assertRoomForProject(orgId) {
  const l = await getLimits(orgId);
  if (l.max_projects !== null && l.projects_used >= l.max_projects) {
    throw conflict(`Your organisation can have ${l.max_projects} ${l.max_projects === 1 ? "website" : "websites"} and has ${l.projects_used}. Archive or delete one, or ask CiteXL to raise the limit.`, { code: "project_limit", limit: l.max_projects });
  }
}

/**
 * Sending an invitation counts the people already in plus the invitations still open, so one cannot be sent that could not be
 * accepted. Accepting one (forAccept) counts only the people already in, because that invitation is itself one of the open ones.
 */
export async function assertRoomForMember(orgId, { forAccept = false } = {}) {
  const l = await getLimits(orgId);
  const used = l.members_used + (forAccept ? 0 : l.invitations_pending);
  if (l.max_members !== null && used >= l.max_members) {
    throw conflict(`Your organisation can have ${l.max_members} ${l.max_members === 1 ? "person" : "people"} (${l.members_used} in${forAccept ? "" : `, ${l.invitations_pending} invited`}). Remove someone${forAccept ? "" : ", withdraw an invitation,"} or ask CiteXL to raise the limit.`, { code: "member_limit", limit: l.max_members });
  }
}

/** Platform admin: an empty value goes back to the CiteXL default; a limit left out keeps its current value. */
export async function setLimits(orgId, { max_projects, max_members }, actorId = null) {
  const clean = (v) => {
    if (v === undefined) return undefined;
    if (v === null || v === "") return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 100000) throw badRequest("A limit is a whole number from 0 to 100,000, or empty for no limit.");
    return n;
  };
  const p = clean(max_projects);
  const m = clean(max_members);
  const current = await one("SELECT max_projects, max_members FROM org_limits WHERE org_id = $1", [orgId]);
  await query(
    `INSERT INTO org_limits (org_id, max_projects, max_members, updated_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (org_id) DO UPDATE SET max_projects = $2, max_members = $3, updated_by = $4, updated_at = now()`,
    [orgId, p === undefined ? current?.max_projects ?? null : p, m === undefined ? current?.max_members ?? null : m, actorId]
  );
  return getLimits(orgId);
}
