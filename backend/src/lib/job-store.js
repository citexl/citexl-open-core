/**
 * In-memory job store shared by the long-running API routes.
 * Fine for a single instance; swap for Redis or a table when the platform
 * runs more than one replica.
 */
const jobs = new Map();
const JOB_TTL_MS = 30 * 60 * 1000;

function sweep() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (now - job.startedAt > JOB_TTL_MS) jobs.delete(id);
  }
}

export function createJob(meta = {}) {
  sweep();
  const id = crypto.randomUUID();
  jobs.set(id, { id, status: "running", step: "Starting", startedAt: Date.now(), ...meta });
  return id;
}

export function getJob(id) {
  return jobs.get(id);
}

export function setStep(id, step) {
  const job = jobs.get(id);
  if (job) job.step = step;
}

export function finishJob(id, result) {
  const job = jobs.get(id);
  if (job) {
    job.status = "done";
    job.step = "Complete";
    job.result = result;
  }
}

export function failJob(id, message) {
  const job = jobs.get(id);
  if (job) {
    job.status = "error";
    job.error = message;
  }
}
