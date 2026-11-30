import { query, one } from "../../db/index.js";

/**
 * Crawl progress for the audit screen (R5.6). One row per crawl run in crawl_progress: pages_done, pages_total_estimate,
 * last_url, phase. The crawler also calls opts.onProgress({done, total, last_url, phase}) so a caller that already holds
 * the run (services/audit-run.js) can mirror it into its own step. Writing progress must never fail a crawl.
 *
 *   GET /crawl-runs/:id/progress  ->  { run_id, phase, pages_done, pages_total_estimate, percent, last_url, updated_at }
 */

const lastWrite = new Map(); // run id -> timestamp of the last write, so a fast crawl does not write one row per page

export const percentOf = (done, total) => (total > 0 ? Math.min(100, Math.round((done / total) * 100)) : null);

export async function writeProgress({ runId, projectId, phase = "crawl", pagesDone = 0, pagesTotalEstimate = 0, lastUrl = null, meta = {} }, { force = false, minIntervalMs = 750, now = Date.now() } = {}) {
  if (!runId || !projectId) return false;
  if (!force && now - (lastWrite.get(runId) || 0) < minIntervalMs) return false;
  lastWrite.set(runId, now);
  if (lastWrite.size > 500) lastWrite.delete(lastWrite.keys().next().value);
  try {
    await query(
      `INSERT INTO crawl_progress (run_id, project_id, phase, pages_done, pages_total_estimate, last_url, meta, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7, now())
       ON CONFLICT (run_id) DO UPDATE SET phase = EXCLUDED.phase, pages_done = EXCLUDED.pages_done,
         pages_total_estimate = EXCLUDED.pages_total_estimate, last_url = EXCLUDED.last_url, meta = EXCLUDED.meta, updated_at = now()`,
      [runId, projectId, phase, pagesDone, Math.max(pagesTotalEstimate, pagesDone), lastUrl, JSON.stringify(meta)]
    );
    return true;
  } catch {
    return false;
  }
}

const shape = (row) =>
  row && {
    run_id: row.run_id,
    project_id: row.project_id,
    phase: row.phase,
    pages_done: row.pages_done,
    pages_total_estimate: row.pages_total_estimate,
    percent: percentOf(row.pages_done, row.pages_total_estimate),
    last_url: row.last_url,
    meta: row.meta,
    updated_at: row.updated_at,
  };

/** Progress of one run, only when the run belongs to the organisation. */
export async function getProgress(orgId, runId) {
  const row = await one(
    `SELECT cp.* FROM crawl_progress cp JOIN projects p ON p.id = cp.project_id WHERE cp.run_id = $1 AND p.org_id = $2`,
    [runId, orgId]
  );
  return shape(row);
}

export async function latestProgressForProject(projectId) {
  return shape(await one("SELECT * FROM crawl_progress WHERE project_id = $1 ORDER BY updated_at DESC LIMIT 1", [projectId]));
}
