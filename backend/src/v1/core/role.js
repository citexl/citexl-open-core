/**
 * Which part of the system this process plays. One codebase, three ways to run it:
 *   CITEXL_ROLE=all     (default) serve the API and run the background work (jobs, audits, schedules) in the same process
 *   CITEXL_ROLE=api     serve HTTP only; jobs are queued in Postgres and picked up by a worker process
 *   CITEXL_ROLE=worker  run jobs, audits and schedules only; answers just /health
 * Splitting them lets the number of workers grow with the audit load while the API stays small and fast. Workers coordinate
 * through Postgres only (pg-boss queues, the crawl frontier with SKIP LOCKED, and an advisory lock per audit run).
 */
export const roleOf = (env = process.env) => {
  const r = String(env.CITEXL_ROLE || "all").toLowerCase();
  return ["all", "api", "worker"].includes(r) ? r : "all";
};
export const runsJobs = (env = process.env) => roleOf(env) !== "api";
export const servesHttp = (env = process.env) => roleOf(env) !== "worker";
