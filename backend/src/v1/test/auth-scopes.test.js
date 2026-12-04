import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { defineRoute, runRoute } from "../core/registry.js";
import { makeContext, checkApiKeyRateLimit, assertApiKeyRateLimit } from "../core/context.js";
import { buildMcpServer } from "../mcp/server.js";
import { VALID_KEY_SCOPES } from "../../lib/api-keys.js";

/**
 * Pure (DB-free) verification of org-wise API key scopes, MCP tool filtering, role boundaries,
 * and per-key rate limiting.
 */

import { hasDatabase } from "../../db/index.js";

// Register deterministic test routes (safe even when full router is not loaded)
const READ_DEF = defineRoute({
  method: "get",
  path: "/__test/scope-read",
  tool: "__test_scope_read",
  group: "Projects",
  summary: "Read test route",
  handler: async (ctx) => ({ ok: true, orgId: ctx.orgId, scope: ctx.keyScope }),
});

const WRITE_DEF = defineRoute({
  method: "post",
  path: "/__test/scope-write",
  tool: "__test_scope_write",
  group: "Projects",
  summary: "Write test route",
  handler: async (ctx) => {
    if (!hasDatabase()) ctx.audited = true;
    return { ok: true, orgId: ctx.orgId, scope: ctx.keyScope };
  },
});

test("VALID_KEY_SCOPES supports only read and read_write", () => {
  assert.deepEqual([...VALID_KEY_SCOPES].sort(), ["read", "read_write"]);
});

test("API key read scope allows GET routes and blocks write routes with 403", async () => {
  const readCtx = makeContext({
    orgId: "org-a",
    orgName: "Org A",
    actor: { type: "api_key", id: "key-read-1" },
    keyScope: "read",
  });

  const res = await runRoute(READ_DEF, readCtx, {});
  assert.equal(res.status, 200);
  assert.equal(res.data.orgId, "org-a");
  assert.equal(res.data.scope, "read");

  await assert.rejects(
    () => runRoute(WRITE_DEF, readCtx, {}),
    (err) => err.status === 403 && /read-only/i.test(err.message)
  );
});

test("API key read_write scope allows both read and write routes within the org", async () => {
  const rwCtx = makeContext({
    orgId: "org-b",
    orgName: "Org B",
    actor: { type: "api_key", id: "key-rw-1" },
    keyScope: "read_write",
  });

  const r = await runRoute(READ_DEF, rwCtx, {});
  assert.equal(r.data.orgId, "org-b");
  const w = await runRoute(WRITE_DEF, rwCtx, {});
  assert.equal(w.data.orgId, "org-b");
});

test("MCP server hides write tools for read-only API keys and names server citexl", async (t) => {
  const readCtx = makeContext({
    orgId: "org-a",
    actor: { type: "api_key", id: "key-read-mcp" },
    keyScope: "read",
  });
  const [c1, s1] = InMemoryTransport.createLinkedPair();
  const srv1 = buildMcpServer(readCtx);
  await srv1.connect(s1);
  const cli1 = new Client({ name: "test-read", version: "1.0.0" });
  await cli1.connect(c1);
  t.after(async () => { await cli1.close(); await srv1.close(); });

  const info = cli1.getServerVersion();
  assert.equal(info?.name, "citexl");

  const readTools = (await cli1.listTools()).tools.map((x) => x.name);
  assert.ok(readTools.includes("__test_scope_read"));
  assert.ok(!readTools.includes("__test_scope_write"), "write tools are omitted for read-only API key");

  const rwCtx = makeContext({
    orgId: "org-b",
    actor: { type: "api_key", id: "key-rw-mcp" },
    keyScope: "read_write",
  });
  const [c2, s2] = InMemoryTransport.createLinkedPair();
  const srv2 = buildMcpServer(rwCtx);
  await srv2.connect(s2);
  const cli2 = new Client({ name: "test-rw", version: "1.0.0" });
  await cli2.connect(c2);
  t.after(async () => { await cli2.close(); await srv2.close(); });

  const rwTools = (await cli2.listTools()).tools.map((x) => x.name);
  assert.ok(rwTools.includes("__test_scope_read"));
  assert.ok(rwTools.includes("__test_scope_write"));
});

test("Per-key rate limiter isolates keys and returns 429 when exceeded", () => {
  const prevLimit = process.env.API_KEY_RATE_LIMIT_PER_MIN;
  const prevDisabled = process.env.API_KEY_RATE_LIMIT_DISABLED;
  process.env.API_KEY_RATE_LIMIT_PER_MIN = "3";
  delete process.env.API_KEY_RATE_LIMIT_DISABLED;
  try {
    assert.equal(checkApiKeyRateLimit("key-iso-1").allowed, true);
    assert.equal(checkApiKeyRateLimit("key-iso-1").allowed, true);
    assert.equal(checkApiKeyRateLimit("key-iso-1").allowed, true);
    const over = checkApiKeyRateLimit("key-iso-1");
    assert.equal(over.allowed, false);
    assert.throws(() => assertApiKeyRateLimit("key-iso-1"), (err) => err.status === 429 && err.code === "rate_limited");
    // A second key in another org is unaffected
    assert.equal(checkApiKeyRateLimit("key-iso-2").allowed, true);
  } finally {
    if (prevLimit === undefined) delete process.env.API_KEY_RATE_LIMIT_PER_MIN;
    else process.env.API_KEY_RATE_LIMIT_PER_MIN = prevLimit;
    if (prevDisabled !== undefined) process.env.API_KEY_RATE_LIMIT_DISABLED = prevDisabled;
  }
});
