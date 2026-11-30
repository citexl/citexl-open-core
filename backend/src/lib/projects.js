import { query, one } from "../db/index.js";
import { userProjectLevel, grantProject } from "../v1/core/access.js";

/**
 * Every read filters by organisation. Admins widen the filter rather than
 * bypassing it, so a forgotten scope fails closed instead of leaking data
 * between clients.
 */
function scope(user) {
  return user.role === "admin" ? { all: true } : { all: false, orgId: user.org_id };
}

/** Owners and admins reach every project of their organisation; members and viewers only the ones shared with them. */
const seesEveryProject = (user) => user.role === "admin" || ["owner", "admin"].includes(user.org_role || "owner");

/** The project, or null when it does not exist or the person has no access; `write` also needs editor access. */
async function allowed(user, project, write = false) {
  if (!project) return null;
  // Archived: owners and admins read it, nobody changes it, members and viewers never see it.
  if (project.archived_at && (write || !seesEveryProject(user))) return null;
  const level = await userProjectLevel(user, project);
  if (!level || (write && level !== "editor")) return null;
  return project;
}

/** The person's own list: their organisation only, even for a platform admin. The all-clients view asks for every organisation with { everyClient: true }. */
export async function listProjects(user, { everyClient = false } = {}) {
  const s = everyClient ? scope(user) : { all: false, orgId: user.org_id };
  const cols = `p.*, o.name AS org_name,
          (SELECT COALESCE(NULLIF(u.name, ''), u.email) FROM users u WHERE u.id = p.created_by) AS created_by_name`;
  if (s.all) {
    return query(
      `SELECT ${cols} FROM projects p JOIN organizations o ON o.id = p.org_id WHERE p.archived_at IS NULL ORDER BY p.created_at DESC`
    );
  }
  if (!seesEveryProject(user)) {
    return query(
      `SELECT ${cols} FROM projects p JOIN organizations o ON o.id = p.org_id
        WHERE p.org_id = $1 AND p.archived_at IS NULL AND p.id IN (SELECT project_id FROM project_members WHERE user_id = $2) ORDER BY p.created_at DESC`,
      [s.orgId, user.id]
    );
  }
  return query(
    `SELECT ${cols} FROM projects p JOIN organizations o ON o.id = p.org_id
      WHERE p.org_id = $1 AND p.archived_at IS NULL ORDER BY p.created_at DESC`,
    [s.orgId]
  );
}

export async function getProject(user, projectId, { write = false } = {}) {
  const s = scope(user);
  const row = s.all
    ? await one(
        `SELECT p.*, o.name AS org_name, (SELECT COALESCE(NULLIF(u.name, ''), u.email) FROM users u WHERE u.id = p.created_by) AS created_by_name FROM projects p
           JOIN organizations o ON o.id = p.org_id WHERE p.id = $1`,
        [projectId]
      )
    : await one(
        `SELECT p.*, o.name AS org_name, (SELECT COALESCE(NULLIF(u.name, ''), u.email) FROM users u WHERE u.id = p.created_by) AS created_by_name FROM projects p
           JOIN organizations o ON o.id = p.org_id
          WHERE p.id = $1 AND p.org_id = $2`,
        [projectId, s.orgId]
      );
  return allowed(user, row, write);
}

export async function createProject(user, { name, url }) {
  const project = await one(
    "INSERT INTO projects (org_id, name, url, created_by) VALUES ($1, $2, $3, $4) RETURNING *",
    [user.org_id, name, url, user.id]
  );
  await grantProject(project.id, user.id, "editor", user.id); // the creator can always work on their own project
  return project;
}

export async function findProjectByUrl(user, url) {
  return one("SELECT * FROM projects WHERE org_id = $1 AND url = $2", [user.org_id, url]);
}

export async function adminStats() {
  return one(
    `SELECT
       (SELECT count(*)::int FROM organizations) AS orgs,
       (SELECT count(*)::int FROM users) AS users,
       (SELECT count(*)::int FROM projects) AS projects`
  );
}

export async function listOrganizations() {
  return query(
    `SELECT o.id, o.name, o.created_at,
            (SELECT count(*)::int FROM org_members m WHERE m.org_id = o.id) AS user_count,
            (SELECT count(*)::int FROM projects p WHERE p.org_id = o.id) AS project_count,
            (SELECT json_build_object('name', u.name, 'email', u.email) FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = o.id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1) AS owner,
            (SELECT count(*)::int FROM org_members m WHERE m.org_id = o.id AND m.role = 'owner') AS owner_count,
            o.suspended_at, o.deleted_at
       FROM organizations o ORDER BY o.created_at DESC`
  );
}
