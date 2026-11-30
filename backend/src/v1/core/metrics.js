import { query } from "../../db/index.js";

/** B7: every score and count is a time series from day one. */
export async function writeMetric({ projectId, metric, engine = null, value, n = null, runId = null, meta = {} }) {
  const rows = await query(
    `INSERT INTO metric_series (project_id, metric, engine, value, n, run_id, meta)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, captured_at`,
    [projectId, metric, engine, value, n, runId, JSON.stringify(meta)]
  );
  return rows[0];
}

/** GET /projects/:id/metrics?metric=seo_score[&engine=][&since=][&limit=] */
export async function getSeries(projectId, { metric, engine, since, limit = 200 } = {}) {
  const params = [projectId];
  let where = "project_id = $1";
  if (metric) { params.push(metric); where += ` AND metric = $${params.length}`; }
  if (engine) { params.push(engine); where += ` AND engine = $${params.length}`; }
  if (since) { params.push(since); where += ` AND captured_at >= $${params.length}`; }
  params.push(Math.min(Number(limit) || 200, 1000));
  const rows = await query(
    `SELECT metric, engine, value, n, run_id, meta, captured_at
       FROM metric_series WHERE ${where} ORDER BY captured_at DESC, id DESC LIMIT $${params.length}`,
    params
  );
  return rows.map((r) => ({ ...r, value: r.value == null ? null : Number(r.value) }));
}

export async function listMetricNames(projectId) {
  const rows = await query("SELECT DISTINCT metric FROM metric_series WHERE project_id = $1 ORDER BY metric", [projectId]);
  return rows.map((r) => r.metric);
}

/** n under 20 carries a warning, on every figure (our metric rules, docs/METHODOLOGY.md). */
export const MIN_SAMPLE = 20;
export const withSampleWarning = (value, n) => ({ value, n, warning: n != null && n < MIN_SAMPLE ? `Sample of ${n} is under ${MIN_SAMPLE}; treat as indicative.` : null });
