import { registerJobHandler } from "../core/queue.js";
import { projectFor } from "../core/context.js";
import { crawlProject, crawlSingleUrl } from "../crawl/crawler.js";

registerJobHandler("crawl", async ({ job, ctx, log, payload, projectId }) => {
  const project = await projectFor(ctx, projectId);
  return crawlProject({
    project,
    jobId: job.id,
    mode: payload?.mode === "full" ? "full" : "sampled",
    maxPages: payload?.maxPages,
    url: payload?.url,
    log,
  });
});

export async function recrawlUrl(ctx, project, url, log) {
  return crawlSingleUrl({ project, url, log });
}
