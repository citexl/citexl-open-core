import { PgBoss } from "pg-boss";
import { query, one, hasDatabase } from "../../db/index.js";
import { logger, jobLogger } from "./logger.js";
import { recordAudit } from "./audit.js";
import { canSpend } from "./usage.js";
import { assertCredit } from "../billing/credits.js";
import { getConnector, isConfigured, notConfigured } from "./connectors.js";
import { systemContext } from "./context.js";
import { notFound, requireUuid } from "./errors.js";
import { runsJobs } from "./role.js";

/**
 * B1: a Postgres-backed job queue (pg-boss) replacing the in-memory job-store for v1 work.
 *
 *  - The `jobs` table is the record the API shows (status, cost, attempts, result). pg-boss carries only the job id.
 *  - Every job has org id, connector, cost estimate and attempts. Every state change is written to audit_log.
 *  - Kill the process mid-run and the job resumes: pg-boss re-delivers an active job once it expires
 *    (CITEXL_JOB_EXPIRE_SECONDS, default 3600), and processJob() re-runs anything not yet in a terminal state.
 *  - Over the monthly cap: the job is parked, not run, and is listed by GET /orgs/:id/usage.
 *  - A connector that is not configured resolves the job as `not_configured` at once. Honest, not a 500.
 */

// One pg-boss queue per job kind, so only a process that registered a handler for that kind ever receives its jobs
// (a replica or test process without the handler cannot take a job and fail it).
const queueName = (kind) => `citexl-${String(kind).replace(/[^A-Za-z0-9_-]/g, "_")}`;
const workers = new Set();
const readyQueues = new Set();
const MAX_ATTEMPTS = Number(process.env.CITEXL_JOB_MAX_ATTEMPTS || 3);
const TERMINAL = new Set(["succeeded", "failed", "parked", "not_configured", "cancelled"]);
// A vendor refusing the credentials, the model or a disabled API will refuse again: retrying only burns time and quota.
const PERMANENT = /(400|401|403|404)|has not been used in project|is disabled|model_not_found|invalid api key|not valid|rejected the (credentials|api key)/i;
const isPermanent = (err) => err.permanent === true || PERMANENT.test(String(err.message || ""));
const handlers = new Map(); // kind -> { handler, connector? }
let boss = null;

/** handler({ job, ctx, log, payload, projectId }) -> result object (stored on the job). */
export function registerJobHandler(kind, handler, { connector = null } = {}) {
  handlers.set(kind, { handler, connector });
  if (boss) attachWorker(kind).catch((err) => logger.error({ err: err.message, kind }, "could not attach worker"));
}

async function ensureQueue(kind) {
  const name = queueName(kind);
  if (!readyQueues.has(name)) {
    await boss.createQueue(name);
    readyQueues.add(name);
  }
  return name;
}

async function attachWorker(kind) {
  // An API-only process (CITEXL_ROLE=api) queues jobs but never takes them; a worker process does the work.
  if (!boss || workers.has(kind) || !runsJobs()) return;
  workers.add(kind);
  const name = await ensureQueue(kind);
  await boss.work(name, { localConcurrency: Number(process.env[`CITEXL_QUEUE_CONCURRENCY_${String(kind).toUpperCase().replace(/[^A-Z0-9]/g, "_")}`] || process.env.CITEXL_QUEUE_CONCURRENCY || 2) }, async (batch) => {
    for (const qjob of batch) await processJob(qjob.data.jobId);
  });
}

export const queueStarted = () => Boolean(boss);

/**
 * A server restart kills any job that was running: its handler is gone, but the row still says "running" (holding a slot for up to an
 * hour) and the queue would later re-deliver it and run it again from the start, paying twice. On start, every job still marked
 * running is closed as failed ("interrupted"); what it already saved is kept, and a delivered retry sees a finished job and does nothing.
 * Run it again by hand. Only a process that takes jobs does this.
 */
export async function recoverInterruptedJobs({ orgId = null } = {}) {
  // orgId limits it to one organisation (tests do this, so they can never close someone else's real running job).
  const rows = await query(
    `UPDATE jobs SET status = 'failed', error = 'Interrupted by a server restart. What it had already saved was kept; run it again.', ended_at = now()
      WHERE status = 'running' AND ($1::uuid IS NULL OR org_id = $1) RETURNING id, kind`,
    [orgId]
  );
  if (rows.length) {
    logger.warn({ count: rows.length, kinds: [...new Set(rows.map((r) => r.kind))] }, "closed jobs that were running when the server stopped");
  }
  return rows.length;
}

export async function startQueue() {
  if (boss || !hasDatabase()) return null;
  const url = process.env.DATABASE_URL;
  boss = new PgBoss({
    connectionString: url,
    ssl: url.includes("railway.internal") ? { rejectUnauthorized: false } : undefined,
    application_name: "citexl-queue",
    // How often pg-boss looks for jobs whose worker died (their expiry has passed) and re-delivers them.
    superviseIntervalSeconds: Number(process.env.CITEXL_QUEUE_SUPERVISE_SECONDS || 30),
  });
  boss.on("error", (err) => logger.error({ err: err.message }, "pg-boss error"));
  await boss.start();
  if (runsJobs()) await recoverInterruptedJobs().catch((err) => logger.error({ err: err.message }, "could not close interrupted jobs"));
  for (const kind of handlers.keys()) await attachWorker(kind);
  logger.info("job queue started");
  return boss;
}

export async function stopQueue() {
  if (!boss) return;
  await boss.stop({ graceful: true, timeout: 5000 });
  boss = null;
  workers.clear();
  readyQueues.clear();
}

async function transition(job, status, patch = {}, action = null) {
  const sets = ["status = $2"];
  const params = [job.id, status];
  for (const [col, val] of Object.entries(patch)) {
    params.push(col === "result" ? JSON.stringify(val) : val);
    sets.push(`${col} = $${params.length}`);
  }
  await query(`UPDATE jobs SET ${sets.join(", ")} WHERE id = $1`, params);
  await recordAudit({
    actor: { type: "job", id: job.id },
    orgId: job.org_id,
    projectId: job.project_id,
    action: action || `job.${status}`,
    entityType: "job",
    entityId: job.id,
    before: { status: job.status },
    after: { status, ...(patch.error ? { error: patch.error } : {}), ...(patch.parked_reason ? { parked_reason: patch.parked_reason } : {}) },
    requestId: job.request_id,
  });
}

/**
 * Enqueue a job. Returns {job_id, status}. The job runs on the queue unless it can be resolved immediately
 * (connector not configured). With no queue running (tests), set `inline: true` to run it before returning.
 */
export async function enqueueJob(ctx, { kind, projectId = null, connector = null, payload = {}, costEstimate = 0, inline = false }) {
  if (!handlers.has(kind)) throw new Error(`No job handler registered for "${kind}".`);
  // Billing (off unless BILLING_ENABLED=true): a person or API key cannot queue paid work the credit balance would not cover (typed 402).
  // System callers (schedules) fall through to the gate in processJob, which parks the job instead. An unconfigured connector costs nothing.
  const preConnector = connector ? getConnector(connector) : null;
  if (costEstimate > 0 && ctx.actor?.type !== "system" && !(preConnector && !isConfigured(preConnector))) await assertCredit(ctx.orgId, costEstimate);
  const row = await one(
    `INSERT INTO jobs (org_id, project_id, kind, connector, payload, cost_estimate, request_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [ctx.orgId, projectId, kind, connector, JSON.stringify(payload), costEstimate, ctx.requestId]
  );
  await recordAudit({ ctx, projectId, action: "job.queued", entityType: "job", entityId: row.id, after: { kind, connector, costEstimate } });

  const c = connector ? getConnector(connector) : null;
  if (c && !isConfigured(c)) {
    const result = notConfigured(connector, c.requires || []);
    await transition(row, "not_configured", { result, ended_at: new Date() });
    const log = jobLogger(row.id, { orgId: ctx.orgId, requestId: ctx.requestId });
    log.warn("connector not configured; nothing was called", { connector });
    await log.flush();
    return { job_id: row.id, status: "not_configured", reason: result.reason };
  }

  if (inline || !boss) {
    await processJob(row.id);
  } else {
    await boss.send(await ensureQueue(kind), { jobId: row.id }, {
      retryLimit: MAX_ATTEMPTS,
      retryDelay: 5,
      retryBackoff: true,
      // Long jobs (a large crawl can take many minutes) must not expire while still working, or they run twice and are paid twice.
      expireInSeconds: Number(process.env.CITEXL_JOB_EXPIRE_SECONDS || 3600),
    });
  }
  const latest = await one("SELECT status FROM jobs WHERE id = $1", [row.id]);
  return { job_id: row.id, status: latest?.status || "queued" };
}

/** Run one job to a terminal state (or rethrow so pg-boss retries it). Safe to call twice. */
export async function processJob(jobId) {
  const job = await one("SELECT * FROM jobs WHERE id = $1", [jobId]);
  if (!job || TERMINAL.has(job.status)) return;
  const entry = handlers.get(job.kind);
  const log = jobLogger(job.id, { orgId: job.org_id, requestId: job.request_id });
  if (!entry) {
    await transition(job, "failed", { error: `No handler for ${job.kind}`, ended_at: new Date() });
    return;
  }

  const gate = await canSpend(job.org_id, Number(job.cost_estimate), job.connector || null);
  if (!gate.ok) {
    log.warn("job parked: its estimate would exceed the monthly cap", { estimate: Number(job.cost_estimate), cap: gate.cap, spent: gate.spent });
    await log.flush();
    await transition(job, "parked", { parked_reason: gate.reason || "cap_exceeded", ended_at: new Date() });
    return;
  }

  await transition(job, "running", { attempts: job.attempts + 1, started_at: new Date(), error: null });
  const ctx = systemContext(job.org_id, job.request_id);
  log.info("job started", { kind: job.kind, attempt: job.attempts + 1 });
  try {
    const result = await entry.handler({ job, ctx, log, payload: job.payload, projectId: job.project_id });
    const spent = await one("SELECT COALESCE(sum(cost),0) AS c FROM usage_events WHERE job_id = $1", [job.id]);
    log.info("job finished", { kind: job.kind });
    await log.flush();
    if (await isJobCancelled(job.id)) {
      await query("UPDATE jobs SET result = $2, cost_actual = $3, ended_at = now() WHERE id = $1", [job.id, JSON.stringify(result ?? {}), Number(spent.c)]);
      return;
    }
    await transition({ ...job, status: "running" }, "succeeded", { result: result ?? {}, cost_actual: Number(spent.c), ended_at: new Date() });
  } catch (err) {
    log.error(`job failed: ${err.message}`, { kind: job.kind });
    await log.flush();
    const attempts = job.attempts + 1;
    if (attempts >= MAX_ATTEMPTS || isPermanent(err)) {
      await transition({ ...job, status: "running" }, "failed", { error: err.message, ended_at: new Date() });
      return;
    }
    await transition({ ...job, status: "running" }, "queued", { error: err.message }, "job.retry");
    throw err; // lets pg-boss schedule the retry with backoff
  }
}

/** GET /jobs/:id */
/** Progress of a running job, read by the screens that show it. Never throws: progress must not break the work it reports. */
export async function setJobProgress(jobId, progress) {
  try { await query("UPDATE jobs SET progress = $2 WHERE id = $1", [jobId, JSON.stringify(progress)]); } catch { /* optional */ }
}

/** True when the person stopped this job. Long handlers call it between steps and wind down when it is true. */
export async function isJobCancelled(jobId) {
  try { return (await one("SELECT status FROM jobs WHERE id = $1", [jobId]))?.status === "cancelled"; } catch { return false; }
}

/** Stop a queued or running job. What it already saved stays; nothing more is spent after the handler notices (between calls). */
export async function cancelJob(orgId, jobId) {
  requireUuid(jobId, "job id");
  const row = await one(
    `UPDATE jobs SET status = 'cancelled', error = 'Stopped by you', ended_at = now()
      WHERE id = $1 AND org_id = $2 AND status IN ('queued', 'running') RETURNING id, project_id, kind`,
    [jobId, orgId]
  );
  if (!row) {
    const existing = await one("SELECT status FROM jobs WHERE id = $1 AND org_id = $2", [jobId, orgId]);
    if (!existing) throw notFound("Job");
    return { job_id: jobId, status: existing.status, cancelled: false, note: "It had already ended." };
  }
  await recordAudit({ actor: { type: "user", id: "user" }, orgId, projectId: row.project_id, action: "job.cancelled", entityType: "job", entityId: row.id, before: null, after: { kind: row.kind } }).catch(() => {});
  return { job_id: row.id, status: "cancelled", cancelled: true };
}

export async function getJob(orgId, jobId) {
  requireUuid(jobId, "job id");
  const row = await one(
    `SELECT id, project_id, kind, connector, status, cost_estimate, cost_actual, attempts, result, error, parked_reason,
            request_id, created_at, started_at, ended_at, progress
       FROM jobs WHERE id = $1 AND org_id = $2`,
    [jobId, orgId]
  );
  if (!row) throw notFound("Job");
  // A job still waiting says why: how many jobs of its kind are running, and how many are queued ahead of it.
  let queue = null;
  if (row.status === "queued") {
    const q = await one(
      `SELECT count(*) FILTER (WHERE status = 'running')::int AS running,
              count(*) FILTER (WHERE status = 'queued' AND created_at < $3)::int AS ahead
         FROM jobs WHERE org_id = $1 AND kind = $2 AND id <> $4`,
      [orgId, row.kind, row.created_at, row.id]
    ).catch(() => null);
    if (q) queue = { running: q.running, ahead: q.ahead, concurrency: Number(process.env.CITEXL_QUEUE_CONCURRENCY || 2) };
  }
  return { ...row, cost_estimate: Number(row.cost_estimate), cost_actual: Number(row.cost_actual), queue };
}
