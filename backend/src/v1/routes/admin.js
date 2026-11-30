import { z } from "zod";
import { query, one } from "../../db/index.js";
import { defineRoute } from "../core/registry.js";
import { forbidden, notFound, requireUuid, badRequest } from "../core/errors.js";
import { projectFor } from "../core/context.js";
import { projectLevel } from "../core/access.js";
import { usageReport } from "../core/usage.js";
import { getJob } from "../core/queue.js";
import { stopJob } from "../services/activity.js";
import { jobLogs } from "../core/logger.js";
import { projectAuditTrail } from "../core/audit.js";
import { entityHistory, entityTypeFromPath } from "../core/versions.js";
import { getSeries, listMetricNames } from "../core/metrics.js";

/* ---------- Admin ---------- */

defineRoute({
  method: "get",
  path: "/orgs/:id/usage",
  tool: "get_usage",
  group: "Admin",
  summary: "Spend per connector this month against the cap, recent charges, and any parked jobs",
  input: z.object({ id: z.string() }),
  handler: async (ctx, input) => {
    const orgId = input.id === "me" ? ctx.orgId : input.id;
    if (orgId !== ctx.orgId) throw forbidden("You can only read your own organisation's usage.");
    return usageReport(ctx.orgId);
  },
});

defineRoute({
  method: "get",
  path: "/jobs/:id",
  tool: "get_job",
  group: "Admin",
  summary: "Status, cost and result of a job returned by any connector-backed call",
  input: z.object({ id: z.string() }),
  handler: (ctx, input) => getJob(ctx.orgId, input.id),
});

defineRoute({
  method: "post",
  path: "/jobs/:id/cancel",
  tool: "cancel_job",
  group: "Admin",
  summary: "Stop a queued or running job. What it already saved is kept; the job stops before its next step, so nothing more is spent",
  input: z.object({ id: z.string() }),
  handler: (ctx, input) => stopJob(ctx, input.id),
});

defineRoute({
  method: "get",
  path: "/policies/crawlers",
  group: "Admin",
  public: true,
  summary: "The AI and search crawler policies CiteXL audits against (public, so clients can see exactly what we check)",
  handler: async () => {
    const rows = await query(
      "SELECT vendor, token, controls, honours_robots, audit_rule, kind, effective_from FROM crawler_policies ORDER BY vendor, token"
    );
    return { count: rows.length, policies: rows };
  },
});

/* ---------- History and logs ---------- */

defineRoute({
  method: "get",
  path: "/projects/:id/history",
  tool: "get_project_history",
  group: "History and logs",
  summary: "The audit log for a project: who changed what, when, with before and after",
  input: z.object({ id: z.string(), limit: z.coerce.number().int().min(1).max(500).optional(), before: z.coerce.number().int().optional() }),
  handler: async (ctx, input) => {
    const project = await projectFor(ctx, input.id);
    const rows = await projectAuditTrail(project.id, { limit: input.limit, before: input.before });
    return { project_id: project.id, count: rows.length, next_before: rows.length ? rows[rows.length - 1].id : null, events: rows };
  },
});

/** Does an entity of this type, with this id, belong to the caller's organisation? Config rows are global. */
async function ownEntity(ctx, entityType, entityId) {
  if (entityType === "config") return true;
  const table = { page: "pages", issue: "page_issues" }[entityType];
  requireUuid(entityId, `${entityType} id`);
  const row = await one(
    `SELECT t.project_id FROM ${table} t JOIN projects p ON p.id = t.project_id WHERE t.id = $1 AND p.org_id = $2`,
    [entityId, ctx.orgId]
  );
  return Boolean(row && (await projectLevel(ctx, row.project_id)));
}

defineRoute({
  method: "get",
  path: "/:entity/:id/history",
  tool: "get_entity_history",
  group: "History and logs",
  summary: "Versions of a page, issue or config row, with the diff between any two (?from=&to=, default the latest two)",
  input: z.object({ entity: z.string(), id: z.string(), from: z.coerce.number().int().optional(), to: z.coerce.number().int().optional() }),
  handler: async (ctx, input) => {
    const entityType = entityTypeFromPath(input.entity);
    if (!(await ownEntity(ctx, entityType, input.id))) throw notFound(`${entityType}`);
    return entityHistory({ entityType, entityId: input.id, from: input.from, to: input.to });
  },
});

defineRoute({
  method: "get",
  path: "/jobs/:id/logs",
  tool: "get_job_logs",
  group: "History and logs",
  summary: "Structured logs for one job: each connector call with cost and latency, plus errors",
  status: 200,
  input: z.object({ id: z.string(), limit: z.coerce.number().int().min(1).max(2000).optional() }),
  handler: async (ctx, input) => {
    const job = await getJob(ctx.orgId, input.id);
    const logs = await jobLogs(job.id, { limit: input.limit });
    const calls = logs.filter((l) => l.connector);
    return {
      job_id: job.id,
      status: job.status,
      count: logs.length,
      connector_calls: calls.length,
      total_cost_usd: Math.round(calls.reduce((s, l) => s + (l.cost || 0), 0) * 1e6) / 1e6,
      logs,
    };
  },
});

defineRoute({
  method: "get",
  path: "/projects/:id/metrics",
  tool: "get_metric_series",
  group: "History and logs",
  summary: "Time series for any metric (scores, counts, visibility) per run. Without ?metric it lists the metrics that exist.",
  input: z.object({
    id: z.string(),
    metric: z.string().optional(),
    engine: z.string().optional(),
    since: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(1000).optional(),
  }),
  handler: async (ctx, input) => {
    const project = await projectFor(ctx, input.id);
    if (input.since && Number.isNaN(Date.parse(input.since))) throw badRequest("since must be an ISO date.");
    const available = await listMetricNames(project.id);
    if (!input.metric) return { project_id: project.id, available_metrics: available, points: [] };
    const points = await getSeries(project.id, { metric: input.metric, engine: input.engine, since: input.since, limit: input.limit });
    return { project_id: project.id, metric: input.metric, available_metrics: available, count: points.length, points };
  },
});
