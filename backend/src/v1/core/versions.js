import { query, one } from "../../db/index.js";
import { badRequest, notFound } from "./errors.js";

/**
 * B5: change history. Every change to a page, issue or config row becomes a numbered snapshot with
 * the list of changed fields, so "what changed and why" can be answered after the fact.
 */

export const ENTITY_TYPES = ["page", "issue", "config"];
const PLURALS = { pages: "page", issues: "issue", config: "config", configs: "config" };

export function entityTypeFromPath(segment) {
  const t = PLURALS[segment] || segment;
  if (!ENTITY_TYPES.includes(t)) throw badRequest(`Unknown entity "${segment}". Use one of: pages, issues, config.`);
  return t;
}

/** Deep diff of two JSON values into [{path, before, after}]. Arrays are compared as whole values. */
export function diffObjects(a, b, path = "") {
  const out = [];
  const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
  if (isObj(a) && isObj(b)) {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      out.push(...diffObjects(a[key], b[key], path ? `${path}.${key}` : key));
    }
    return out;
  }
  if (JSON.stringify(a) !== JSON.stringify(b)) out.push({ path: path || "$", before: a === undefined ? null : a, after: b === undefined ? null : b });
  return out;
}

/**
 * Stores a new version when the snapshot differs from the latest one. Returns {version, created, changedFields}.
 * `source` is crawl | user | fix | config.
 */
export async function snapshotEntity({ entityType, entityId, projectId = null, snapshot, source }) {
  const latest = await one(
    "SELECT version, snapshot FROM entity_versions WHERE entity_type = $1 AND entity_id = $2 ORDER BY version DESC LIMIT 1",
    [entityType, String(entityId)]
  );
  const changes = latest ? diffObjects(latest.snapshot, snapshot) : [];
  if (latest && changes.length === 0) return { version: latest.version, created: false, changedFields: [] };
  const changedFields = latest ? [...new Set(changes.map((c) => c.path.split(".")[0]))] : Object.keys(snapshot || {});
  const version = (latest?.version || 0) + 1;
  await query(
    `INSERT INTO entity_versions (project_id, entity_type, entity_id, version, snapshot, changed_fields, source)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [projectId, entityType, String(entityId), version, JSON.stringify(snapshot), changedFields, source]
  );
  return { version, created: true, changedFields };
}

/** GET /:entity/:id/history. With ?from=&to= it also returns the diff between those two versions. */
export async function entityHistory({ entityType, entityId, from, to }) {
  const versions = await query(
    `SELECT version, changed_fields, source, created_at, snapshot
       FROM entity_versions WHERE entity_type = $1 AND entity_id = $2 ORDER BY version DESC`,
    [entityType, String(entityId)]
  );
  if (versions.length === 0) throw notFound("History for this entity");
  const byNumber = new Map(versions.map((v) => [v.version, v]));
  let diff = null;
  if (from != null || to != null) {
    const a = Number(from ?? versions[1]?.version ?? versions[0].version);
    const b = Number(to ?? versions[0].version);
    if (!byNumber.has(a) || !byNumber.has(b)) throw badRequest("from and to must be existing version numbers.");
    diff = { from: a, to: b, changes: diffObjects(byNumber.get(a).snapshot, byNumber.get(b).snapshot) };
  } else if (versions.length > 1) {
    diff = { from: versions[1].version, to: versions[0].version, changes: diffObjects(versions[1].snapshot, versions[0].snapshot) };
  }
  return { entityType, entityId, versionCount: versions.length, versions: versions.map(({ snapshot, ...rest }) => ({ ...rest, snapshot })), diff };
}

/** GET /projects/:id/changes: pages whose title, schema, robots or content hash changed between crawls. */
export async function projectChanges(projectId, { since, limit = 100 } = {}) {
  const params = [projectId, Math.min(Number(limit) || 100, 500)];
  let sinceClause = "";
  if (since) {
    params.push(since);
    sinceClause = `AND v.created_at >= $${params.length}`;
  }
  const rows = await query(
    `SELECT v.entity_type, v.entity_id, v.version, v.changed_fields, v.source, v.created_at,
            (SELECT url FROM pages p WHERE p.id::text = v.entity_id AND v.entity_type = 'page') AS url
       FROM entity_versions v
      WHERE v.project_id = $1 AND v.version > 1 ${sinceClause}
      ORDER BY v.created_at DESC LIMIT $2`,
    params
  );
  return rows;
}
