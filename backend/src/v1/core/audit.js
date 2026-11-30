import { query } from "../../db/index.js";

/**
 * B4: the audit log. One row per write and per job state change: who (user, api key or job), what, which entity,
 * and the before and after. Written by the route wrapper on every non-GET route and by the queue on every job state change.
 */
export async function recordAudit({ ctx, actor, orgId, projectId = null, action, entityType = null, entityId = null, before = null, after = null, requestId }) {
  const a = actor || ctx?.actor || { type: "system", id: null };
  const rows = await query(
    `INSERT INTO audit_log (org_id, project_id, actor_type, actor_id, action, entity_type, entity_id, before, after, request_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [
      orgId ?? ctx?.orgId ?? null,
      projectId,
      a.type,
      a.id == null ? null : String(a.id),
      action,
      entityType,
      entityId == null ? null : String(entityId),
      before == null ? null : JSON.stringify(before),
      after == null ? null : JSON.stringify(after),
      requestId ?? ctx?.requestId ?? null,
    ]
  );
  return rows[0];
}

/** GET /projects/:id/history: the audit log for a project (and the entities that belong to it), newest first. */
export async function projectAuditTrail(projectId, { limit = 100, before } = {}) {
  const params = [projectId, Math.min(Number(limit) || 100, 500)];
  let where = "project_id = $1";
  if (before) {
    params.push(Number(before));
    where += ` AND id < $${params.length}`;
  }
  return query(
    `SELECT id, actor_type, actor_id, action, entity_type, entity_id, before, after, request_id, created_at
       FROM audit_log WHERE ${where} ORDER BY id DESC LIMIT $2`,
    params
  );
}
