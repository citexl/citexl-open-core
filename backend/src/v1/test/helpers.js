import crypto from "node:crypto";
import http from "node:http";
import { query, one } from "../../db/index.js";
import { migrateV1 } from "../index.js";
import { makeContext } from "../core/context.js";

/**
 * Shared test helpers (node:test, no extra framework). Tests run against the local dev database but only ever touch rows
 * they create (a throwaway organisation and project, deleted afterwards).
 *
 *   node --env-file=.env --test "src/v1/**\/*.test.js"
 */

// Tests never send real email, whatever key the developer has in .env: with no key the mailer only logs (see lib/mailer.js).
// A test that checks the request to Brevo stubs fetch and sets its own key for that moment.
delete process.env.BREVO_API_KEY;
// The prompt check before a panel run is one real model call when a chat key is set; tests must never make it. The preflight
// tests call the check directly with an injected model.
process.env.CITEXL_PANEL_PREFLIGHT = "off";

export async function setupDb() {
  await migrateV1();
}

/** Creates a throwaway organisation + project and returns {org, project, ctx, cleanup}. */
export async function makeProject({ url = "https://example.test", name = "Test project", brandNames = [], competitors = [] } = {}) {
  const tag = crypto.randomBytes(4).toString("hex");
  const org = await one("INSERT INTO organizations (name) VALUES ($1) RETURNING *", [`test-org-${tag}`]);
  const host = new URL(url).hostname;
  const project = await one(
    `INSERT INTO projects (org_id, name, url, domain, brand_names) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [org.id, `${name} ${tag}`, url, host, brandNames]
  );
  for (const domain of competitors) {
    await query("INSERT INTO competitors (project_id, domain, source) VALUES ($1,$2,'test')", [project.id, domain]);
  }
  const ctx = makeContext({ orgId: org.id, orgName: org.name, actor: { type: "system", id: "test" } });
  const cleanup = async () => {
    // Deleting the organisation cascades to projects and everything under them.
    await query("DELETE FROM entity_versions WHERE project_id = $1", [project.id]).catch(() => {});
    await query("DELETE FROM organizations WHERE id = $1", [org.id]);
    await query("DELETE FROM job_logs WHERE job_id IN (SELECT id FROM jobs WHERE org_id = $1)", [org.id]).catch(() => {});
    await query("DELETE FROM audit_log WHERE org_id = $1", [org.id]).catch(() => {});
  };
  return { org, project, ctx, cleanup };
}

/**
 * A tiny HTTP server for crawl tests. `pages` maps a path to {status?, headers?, body}. Returns {url, close, hits}.
 *   const site = await serveSite({ "/": { body: "<html>...</html>" }, "/robots.txt": { body: "User-agent: *\nAllow: /" } });
 */
export async function serveSite(pages) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ path: req.url, ua: req.headers["user-agent"] });
    const page = pages[req.url.split("?")[0]];
    if (!page) {
      res.writeHead(404, { "content-type": "text/html" });
      return res.end("<html><head><title>Not found</title></head><body>Not found</body></html>");
    }
    const body = typeof page.body === "function" ? page.body() : page.body;
    res.writeHead(page.status || 200, { "content-type": "text/html; charset=utf-8", ...(page.headers || {}) });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, port, hits, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** Builds an HTML page for fixtures with sensible defaults; override any part. */
export function html({ title = "A page", description = "A description that is long enough to be useful to a reader here.", h1 = "A page", body = "<p>Content.</p>", head = "", lang = "en" } = {}) {
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${title}</title>` +
    (description ? `<meta name="description" content="${description}">` : "") + head +
    `</head><body>${h1 ? `<h1>${h1}</h1>` : ""}${body}</body></html>`;
}

/** Ends the shared pool and the queue so `node --test` exits promptly. Call from `after()`. */
export async function closeAll() {
  const { getPool } = await import("../../db/index.js");
  const { stopQueue } = await import("../core/queue.js");
  await stopQueue().catch(() => {});
  await getPool().end().catch(() => {});
}
