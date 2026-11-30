import { registerJobHandler, enqueueJob } from "../core/queue.js";
import { projectFor } from "../core/context.js";
import { crawlSlice } from "../crawl/large.js";

registerJobHandler("crawl_large", async ({ ctx, log, payload, projectId }) => {
  const project = await projectFor(ctx, projectId);
  const out = await crawlSlice({ project, runId: payload?.runId || null, orgId: ctx.orgId, maxPages: payload?.maxPages, log });
  if (!out.done) {
    await enqueueJob(ctx, { kind: "crawl_large", projectId: project.id, payload: { runId: out.run_id, maxPages: payload?.maxPages } });
  }
  return out;
});
