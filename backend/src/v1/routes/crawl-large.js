import { z } from "zod";
import { defineRoute } from "../core/registry.js";
import { projectFor } from "../core/context.js";
import { enqueueJob } from "../core/queue.js";
import { getProgress, latestProgressForProject } from "../crawl/progress.js";
import { limitsForOrg } from "../crawl/tiers.js";

/**
 * POST /projects/:id/crawl/large   run_large_crawl      start a resumable crawl of up to max_pages pages (free; worked in slices)
 * GET  /projects/:id/crawl/progress get_crawl_progress  the latest crawl run's progress (pages done, estimate, last URL)
 * GET  /crawl-runs/:id/progress     get_crawl_run_progress  one run's progress
 */
defineRoute({
  method: "post",
  path: "/projects/:id/crawl/large",
  tool: "run_large_crawl",
  group: "Crawl and index",
  summary: "Start a resumable crawl of a large site (up to the page cap of the plan tier). It runs in short slices that queue each other, survives a restart, and reports progress. Free: no paid source is used.",
  entity: "project",
  input: z.object({ id: z.string(), max_pages: z.coerce.number().int().min(1).max(25000).optional() }),
  handler: async (ctx, input) => {
    const project = await projectFor(ctx, input.id);
    const limits = await limitsForOrg(ctx.orgId, input.max_pages ?? null).catch(() => null);
    const { job_id, status } = await enqueueJob(ctx, { kind: "crawl_large", projectId: project.id, payload: { maxPages: input.max_pages }, costEstimate: 0 });
    return { job_id, status, page_cap: limits?.maxPages ?? input.max_pages ?? null, tier: limits?.tier ?? null };
  },
});

defineRoute({
  path: "/projects/:id/crawl/progress",
  tool: "get_crawl_progress",
  group: "Crawl and index",
  summary: "Progress of the project's latest crawl run: phase, pages done, estimated total, last URL fetched",
  input: z.object({ id: z.string() }),
  handler: async (ctx, input) => {
    const project = await projectFor(ctx, input.id);
    return (await latestProgressForProject(project.id)) || { phase: "none", pages_done: 0, pages_total_estimate: 0, percent: null };
  },
});

defineRoute({
  path: "/crawl-runs/:id/progress",
  tool: "get_crawl_run_progress",
  group: "Crawl and index",
  summary: "Progress of one crawl run",
  input: z.object({ id: z.string() }),
  handler: async (ctx, input) => (await getProgress(ctx.orgId, input.id)) || { run_id: input.id, phase: "none", pages_done: 0, pages_total_estimate: 0, percent: null, last_url: null },
});
