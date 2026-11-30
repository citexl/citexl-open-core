import { readFileSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { Router } from "express";
import { getPool, hasDatabase } from "../db/index.js";
import { seedConfig } from "./db/seeds.js";
import { mountRoutes, sendError } from "./core/registry.js";
import { notFound } from "./core/errors.js";
import { startQueue } from "./core/queue.js";
import { logger } from "./core/logger.js";
import { roleOf, servesHttp } from "./core/role.js";

const here = dirname(fileURLToPath(import.meta.url));

export async function migrateV1() {
  if (!hasDatabase()) return;
  const files = readdirSync(join(here, "db")).filter((f) => /^schema.*\.sql$/.test(f)).sort((a, b) => (a === "schema.v1.sql" ? -1 : b === "schema.v1.sql" ? 1 : a.localeCompare(b)));
  const client = await getPool().connect();
  try {
    await client.query("SELECT pg_advisory_lock(727001)");
    const sources = files.map((f) => readFileSync(join(here, "db", f), "utf8"));
    const hash = createHash("sha256").update(files.map((f, i) => `${f}\n${sources[i]}`).join("\n--\n")).digest("hex");
    await client.query("CREATE TABLE IF NOT EXISTS schema_state (id int PRIMARY KEY, hash text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    const current = (await client.query("SELECT hash FROM schema_state WHERE id = 1")).rows[0]?.hash;
    if (current !== hash) {
      for (const src of sources) await client.query(src);
      await client.query("INSERT INTO schema_state (id, hash) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET hash = EXCLUDED.hash, applied_at = now()", [hash]);
    }
    await seedConfig();
  } finally {
    await client.query("SELECT pg_advisory_unlock(727001)").catch(() => {});
    client.release();
  }
}

async function importAll(dir) {
  let files = [];
  try {
    files = readdirSync(join(here, dir)).filter((f) => f.endsWith(".js") && !f.endsWith(".test.js"));
  } catch {
    return [];
  }
  for (const f of files) await import(pathToFileURL(join(here, dir, f)).href);
  return files;
}

export async function buildV1Router() {
  await importAll("services");
  await importAll("routes");
  const router = Router();
  mountRoutes(router);
  router.get("/docs", (req, res) => {
    res.type("html").send(`<!doctype html><html><head><meta charset="utf-8"><title>CiteXL Open Core API</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5.17.14/swagger-ui.css"></head>
<body><div id="ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5.17.14/swagger-ui-bundle.js"></script>
<script>window.ui = SwaggerUIBundle({ url: "openapi.json", dom_id: "#ui", persistAuthorization: true, tryItOutEnabled: true, docExpansion: "list" });</script>
</body></html>`);
  });
  try {
    const mcp = await import("./mcp/http.js");
    mcp.mountMcp?.(router);
  } catch (err) {
    if (err.code !== "ERR_MODULE_NOT_FOUND") logger.error({ err: err.message }, "mcp mount failed");
  }
  router.use((req, res) => sendError(res, notFound(`Route ${req.method} ${req.path}`), req));
  router.use((err, req, res, next) => sendError(res, err, req));
  return router;
}

export async function startV1(app) {
  if (hasDatabase()) {
    try {
      await migrateV1();
      await startQueue();
    } catch (err) {
      logger.error({ err: err.message }, "v1 startup failed");
    }
  }
  const router = await buildV1Router();
  if (servesHttp()) {
    app.use("/api/v1", router);
    app.all("/mcp", (req, res, next) => {
      req.url = "/mcp";
      router(req, res, next);
    });
  }
  logger.info({ role: roleOf() }, "citexl open-core role");
}
