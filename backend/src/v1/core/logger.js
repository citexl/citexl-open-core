import pino from "pino";
import { query } from "../../db/index.js";

/**
 * B6: structured JSON logs (pino). Every line carries the request id, org id and job id. Job logs are also written to
 * the job_logs table so GET /jobs/:id/logs can return them, including each connector call's cost and latency.
 */
export const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  base: { service: "geolytics-backend" },
  timestamp: pino.stdTimeFunctions.isoTime,
});

/**
 * A logger bound to one job. Writes go to pino immediately and to job_logs in order; call `await log.flush()` before
 * reading the logs back or finishing the job.
 */
export function jobLogger(jobId, bindings = {}) {
  const base = logger.child({ jobId, ...bindings });
  let chain = Promise.resolve();
  const write = (level, message, meta = {}) => {
    const { connector = null, cost = null, latencyMs = null, ...rest } = meta;
    base[level]({ connector, cost, latencyMs, ...rest }, message);
    if (!jobId) return;
    chain = chain
      .then(() =>
        query(
          `INSERT INTO job_logs (job_id, level, message, connector, cost, latency_ms, meta) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [jobId, level, message, connector, cost, latencyMs == null ? null : Math.round(latencyMs), JSON.stringify(rest)]
        )
      )
      .catch((err) => base.error({ err: err.message }, "job log write failed"));
  };
  return {
    debug: (m, meta) => write("debug", m, meta),
    info: (m, meta) => write("info", m, meta),
    warn: (m, meta) => write("warn", m, meta),
    error: (m, meta) => write("error", m, meta),
    flush: () => chain,
  };
}

export async function jobLogs(jobId, { limit = 500 } = {}) {
  const rows = await query(
    `SELECT id, level, message, connector, cost, latency_ms, meta, created_at
       FROM job_logs WHERE job_id = $1 ORDER BY id ASC LIMIT $2`,
    [jobId, Math.min(Number(limit) || 500, 2000)]
  );
  return rows.map((r) => ({ ...r, cost: r.cost == null ? null : Number(r.cost) }));
}
