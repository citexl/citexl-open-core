import { z } from "zod";
import { allRoutes } from "./core/registry.js";

/**
 * D3: the OpenAPI 3.1 document, generated from the same registry that mounts the REST routes and registers the MCP tools, so
 * the three cannot drift. Path params come from the `:name` segments, GET inputs become query parameters, other methods take a
 * JSON body, and every schema is the route's own zod input through z.toJSONSchema.
 */

/** Does this route answer with {job_id} (HTTP 202)? A route says so with `job: true` or status 202, or its summary says it returns a job. */
export function routeReturnsJob(def) {
  return def.job === true || def.status === 202 || /\b(returns?|queues?|enqueues?)\s+(a\s+)?job\b|job_id/i.test(def.summary || "");
}

export const openApiPath = (path) => path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
export const pathParamsOf = (path) => [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]);

export function operationIdOf(def, taken = new Set()) {
  const base = def.tool || `${def.method}_${def.path.replace(/^\//, "").replace(/[:/.-]+/g, "_").replace(/_+$/, "")}`;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}_${n}`;
  taken.add(id);
  return id;
}

function inputSchemaOf(def) {
  if (!def.input) return { properties: {}, required: [] };
  try {
    const json = z.toJSONSchema(def.input, { io: "input", unrepresentable: "any" });
    return { properties: json.properties || {}, required: json.required || [] };
  } catch {
    return { properties: {}, required: [] };
  }
}

const jsonContent = (schema) => ({ "application/json": { schema } });
const errorResponse = (description) => ({ description, content: jsonContent({ $ref: "#/components/schemas/Error" }) });

function operationFor(def, taken) {
  const pathParams = pathParamsOf(def.path);
  const { properties, required } = inputSchemaOf(def);
  const parameters = pathParams.map((name) => ({
    name,
    in: "path",
    required: true,
    schema: properties[name] || { type: "string" },
  }));

  const rest = Object.keys(properties).filter((k) => !pathParams.includes(k));
  const op = {
    operationId: operationIdOf(def, taken),
    tags: [def.group],
    summary: def.summary,
    ...(def.tool ? { "x-mcp-tool": def.tool } : {}),
    ...(def.write ? { "x-audited": true } : {}),
    parameters,
    responses: {},
  };

  if (def.method === "get" || def.method === "delete") {
    for (const name of rest) parameters.push({ name, in: "query", required: required.includes(name), schema: properties[name] });
  } else if (rest.length > 0) {
    const bodyRequired = required.filter((k) => rest.includes(k));
    op.requestBody = {
      required: bodyRequired.length > 0,
      content: jsonContent({
        type: "object",
        properties: Object.fromEntries(rest.map((k) => [k, properties[k]])),
        ...(bodyRequired.length ? { required: bodyRequired } : {}),
      }),
    };
  }

  const okStatus = String(def.status && def.status < 300 ? def.status : 200);
  op.responses[okStatus] = { description: "The route's data as JSON.", content: jsonContent({ type: "object", additionalProperties: true }) };
  if (routeReturnsJob(def)) {
    op.responses["202"] = { description: "A connector-backed call: the work is a job. Poll GET /jobs/{id}.", content: jsonContent({ $ref: "#/components/schemas/JobAccepted" }) };
  }
  op.responses["400"] = errorResponse("Invalid input (typed error, code bad_request).");
  if (def.public) op.security = [];
  else op.responses["401"] = errorResponse("Missing or invalid API key (typed error, code unauthorized).");
  op.responses["404"] = errorResponse("The project, page, issue, fix or job was not found, or belongs to another organisation.");
  return op;
}

export function buildOpenApi() {
  const taken = new Set();
  const paths = {};
  for (const def of allRoutes()) {
    const key = openApiPath(def.path);
    (paths[key] ||= {})[def.method] = operationFor(def, taken);
  }
  paths["/mcp"] = {
    post: {
      operationId: "mcp_streamable_http",
      tags: ["MCP"],
      summary: "Model Context Protocol endpoint (streamable HTTP, stateless). Every route with an x-mcp-tool is a tool here.",
      requestBody: { required: true, content: jsonContent({ type: "object", additionalProperties: true }) },
      responses: { "200": { description: "A JSON-RPC response.", content: jsonContent({ type: "object", additionalProperties: true }) }, "401": errorResponse("Missing or invalid API key.") },
    },
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "CiteXL API",
      version: "1.0.0",
      description: "SEO, AEO and GEO measurement and fixes. Every route is also an MCP tool (see x-mcp-tool and POST /mcp). Connector-backed calls return a job_id (202); poll GET /jobs/{id}.",
    },
    servers: [{ url: "/api/v1" }],
    tags: [...new Set([...allRoutes().map((d) => d.group), "MCP"])].sort().map((name) => ({ name })),
    security: [{ bearerAuth: [] }],
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "citexl_<prefix>_<secret>", description: "An organisation API key, sent as Authorization: Bearer citexl_..." },
      },
      schemas: {
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: { code: { type: "string", examples: ["bad_request", "unauthorized", "not_found"] }, message: { type: "string" }, details: {} },
            },
          },
        },
        JobAccepted: {
          type: "object",
          required: ["job_id", "status"],
          properties: {
            job_id: { type: "string", format: "uuid" },
            status: { type: "string", enum: ["queued", "running", "succeeded", "failed", "parked", "not_configured"] },
            reason: { type: "string" },
          },
        },
      },
    },
  };
}
