import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { authenticateApiKey } from "../../lib/api-keys.js";
import { makeContext, checkApiKeyRateLimit } from "../core/context.js";
import { logger } from "../core/logger.js";
import { buildMcpServer } from "./server.js";

/**
 * D3: POST /api/v1/mcp, the streamable-HTTP MCP endpoint (stateless: one server and transport per request).
 * Authenticates the Authorization: Bearer citexl_... header on every request through authenticateApiKey, like v1Auth, and answers a
 * typed 401 otherwise. Only an API key is accepted here: a browser session cookie must not be able to drive tools.
 */

const typed = (res, status, code, message) => res.status(status).json({ error: { code, message } });

export function mountMcp(router) {
  router.post("/mcp", express.json({ limit: "1mb" }), async (req, res) => {
    // Normalize Accept header for MCP Streamable HTTP SDK compatibility
    // Reverse proxies (Railway, Cloudflare) or clients (Claude Code, Cursor) often omit text/event-stream
    const incomingAccept = req.headers.accept || "";
    if (!incomingAccept.includes("text/event-stream") || !incomingAccept.includes("application/json")) {
      req.headers.accept = incomingAccept
        ? `${incomingAccept}, text/event-stream, application/json`
        : "application/json, text/event-stream";
    }

    let key;
    try {
      key = await authenticateApiKey(req.headers.authorization);
    } catch (err) {
      logger.error({ err: err.message }, "mcp auth failed");
      return typed(res, 500, "internal_error", "Something went wrong on our side.");
    }
    if (!key) return typed(res, 401, "unauthorized", "Missing or invalid API key. Send Authorization: Bearer citexl_...");
    if (key.accessOff) return typed(res, 403, "forbidden", "API and MCP access is switched off for this organisation. An owner or admin can switch it on under Integrations.");
    const rl = checkApiKeyRateLimit(key.keyId);
    if (!rl.allowed) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((rl.retryAfterMs || 60_000) / 1000))));
      return typed(res, 429, "rate_limited", "API key rate limit exceeded. Slow down and try again shortly.");
    }

    const ctx = makeContext({ orgId: key.orgId, orgName: key.orgName, actor: { type: "api_key", id: key.keyId }, keyScope: key.scope || "read_write", requestId: String(req.headers["x-request-id"] || "") || undefined });
    const server = buildMcpServer(ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logger.error({ err: err.message }, "mcp request failed");
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal server error" }, id: null });
    }
  });

  const notAllowed = (req, res) => res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. This MCP endpoint is stateless: POST only." }, id: null });
  router.get("/mcp", notAllowed);
  router.delete("/mcp", notAllowed);
}
