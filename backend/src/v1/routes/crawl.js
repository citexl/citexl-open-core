import { z } from "zod";
import { query } from "../../db/index.js";
import { defineRoute } from "../core/registry.js";
import { projectFor } from "../core/context.js";
import { enqueueJob } from "../core/queue.js";

defineRoute({
  method: "post",
  path: "/projects/:id/crawl",
  tool: "run_crawl",
  group: "Crawl and index",
  summary: "Crawl the project's public pages (sampled: 60 pages, full: 500). Returns a job id.",
  entity: "project",
  input: z.object({ id: z.string(), mode: z.enum(["sampled", "full"]).optional(), max_pages: z.coerce.number().int().min(1).max(2000).optional() }),
  async handler(ctx, { id, mode, max_pages }) {
    const project = await projectFor(ctx, id);
    return enqueueJob(ctx, { kind: "crawl", projectId: project.id, payload: { mode: mode || "sampled", maxPages: max_pages } });
  },
});

defineRoute({
  path: "/projects/:id/pages",
  tool: "list_pages",
  group: "Crawl and index",
  summary: "List crawled pages for the project.",
  input: z.object({ id: z.string(), limit: z.coerce.number().int().min(1).max(500).default(100) }),
  async handler(ctx, { id, limit }) {
    const project = await projectFor(ctx, id);
    const pages = await query("SELECT id, url, status, title, meta_description, canonical, word_count, last_crawled FROM pages WHERE project_id = $1 ORDER BY last_crawled DESC LIMIT $2", [project.id, limit]);
    return { pages };
  },
});
