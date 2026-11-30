import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ZodError } from "zod";
import { allRoutes, runRoute } from "../core/registry.js";
import { makeContext } from "../core/context.js";
import { ApiError, errorBody, badRequest } from "../core/errors.js";
import { logger } from "../core/logger.js";
import { routeReturnsJob } from "../openapi.js";

/**
 * D3: the MCP server. Every route in the registry that has a `tool` becomes an MCP tool of that exact name, with the route's
 * zod input as the tool's input schema, and the handler calls runRoute(): the same service layer, validation and audit as
 * REST. The tool list is recomputed from the registry each time a server is built, so a new route file appears as a new tool
 * with no edit here.
 *
 * A tool call returns the route's data as JSON text. A typed failure comes back as isError with {error:{code,message}}.
 */

export const toolRoutes = () => allRoutes().filter((def) => def.tool);

export function toolDescription(def) {
  const parts = [def.summary, `Group: ${def.group}.`];
  if (routeReturnsJob(def)) parts.push("Returns a job_id: poll get_job until it is succeeded, failed, parked or not_configured.");
  if (def.write) parts.push("Writes: the change is audited.");
  return parts.join(" ");
}

/** The tool's argument shape: the route's flattened input object (path params + query + body), or {} when it has none. */
export const toolShape = (def) => def.input?.shape || {};

const asText = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

function failure(err) {
  if (err instanceof ApiError) return { isError: true, content: [{ type: "text", text: JSON.stringify(errorBody(err)) }] };
  if (err instanceof ZodError) return { isError: true, content: [{ type: "text", text: JSON.stringify(errorBody(badRequest("Invalid input.", err.issues))) }] };
  logger.error({ err: err.message, stack: err.stack }, "unhandled mcp tool error");
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "internal_error", message: "Something went wrong on our side." } }) }] };
}

/** `ctx` identifies the caller (organisation + actor). Each call gets its own context so audit flags never leak between calls. */
export function buildMcpServer(ctx, { name = "citexl", version = "1.0.0" } = {}) {
  const server = new McpServer({ name, version });
  const readOnly = ctx?.actor?.type === "api_key" && ctx?.keyScope === "read";
  for (const def of toolRoutes()) {
    if (readOnly && def.write) continue;
    server.registerTool(
      def.tool,
      { description: toolDescription(def), inputSchema: toolShape(def) },
      async (args) => {
        const callCtx = makeContext({ orgId: ctx.orgId, orgName: ctx.orgName, actor: ctx.actor, keyScope: ctx.keyScope, requestId: crypto.randomUUID() });
        try {
          const { data } = await runRoute(def, callCtx, args || {});
          return asText(data ?? null);
        } catch (err) {
          return failure(err);
        }
      }
    );
  }
  return server;
}
