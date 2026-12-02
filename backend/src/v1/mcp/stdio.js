/**
 * D3: the stdio MCP server, for Claude Desktop and Claude Code.
 *
 *   CITEXL_API_KEY=citexl_xxxxxxxx_... DATABASE_URL=postgres://... node src/v1/mcp/stdio.js      (or: npm run mcp)
 *
 * It authenticates the key once, builds the caller's context (actor api_key) and serves every registry route that has a tool.
 * It does not run migrations: the database must already be migrated by the API server. Jobs run inline (no queue is started).
 *
 * stdout carries the protocol, so nothing else may write to it: logging is silenced (set CITEXL_MCP_LOG=info to log to
 * stderr via the normal logger) and console.log is redirected to stderr.
 */
const fail = (message) => {
  process.stderr.write(`citexl-mcp: ${message}\n`);
  process.exit(1);
};

console.log = (...args) => console.error(...args);
process.env.LOG_LEVEL = process.env.CITEXL_MCP_LOG || "silent";

const key = (process.env.CITEXL_API_KEY || "").trim();
if (!key) fail("CITEXL_API_KEY is not set. Create an API key in CiteXL (Settings, API keys) and put it in the MCP server's env.");
if (!process.env.DATABASE_URL) fail("DATABASE_URL is not set. The stdio server reads the CiteXL database directly.");

const { authenticateApiKey } = await import("../../lib/api-keys.js");
const { makeContext } = await import("../core/context.js");
const { buildV1Router } = await import("../index.js");
const { buildMcpServer } = await import("./server.js");
const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
const { getPool } = await import("../../db/index.js");

let auth = null;
try {
  auth = await authenticateApiKey(`Bearer ${key}`);
} catch (err) {
  fail(`could not reach the database: ${err.message}`);
}
if (!auth) fail("CITEXL_API_KEY is not a valid, active API key (expected citexl_<prefix>_<secret>).");

await buildV1Router(); // imports connectors, services, routes and rules so the registry is complete
const ctx = makeContext({ orgId: auth.orgId, orgName: auth.orgName, actor: { type: "api_key", id: auth.keyId } });
const server = buildMcpServer(ctx);
await server.connect(new StdioServerTransport());
process.stderr.write(`citexl-mcp: ready for ${auth.orgName}\n`);

const shutdown = async () => {
  await server.close().catch(() => {});
  await getPool().end().catch(() => {});
  process.exit(0);
};
process.stdin.on("close", shutdown);
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
