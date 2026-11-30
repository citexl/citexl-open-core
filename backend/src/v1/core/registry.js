import { ZodError } from "zod";
import { ApiError, errorBody, badRequest } from "./errors.js";
import { logger } from "./logger.js";
import { recordAudit } from "./audit.js";
import { v1Auth, makeContext } from "./context.js";
import { one } from "../../db/index.js";
import { orgRoleOf } from "./access.js";
import { assertFeatureFor } from "./features.js";
import { forbidden } from "./errors.js";

/**
 * One definition per endpoint. The same definition drives:
 *   - the REST route under /api/v1,
 *   - the MCP tool (when `tool` is set), and
 *   - the OpenAPI document,
 * so the three can never drift apart. REST and MCP both call runRoute(), which is the single service layer entry point.
 *
 *   defineRoute({
 *     method: "get" | "post",
 *     path: "/projects/:id/overview",
 *     tool: "get_overview",            // MCP tool name; omit for routes with no tool (public policies)
 *     group: "Projects",
 *     summary: "The three scores, trend, open issues, spend this month",
 *     input: z.object({ id: z.string().uuid(), ... }),   // path params + query + body, flattened
 *     entity: "project",               // audit_log entity type for writes
 *     public: false,                   // true skips auth
 *     allowViewer: false,              // true lets a read-only (viewer) member call a write route, e.g. leaving an organisation
 *     status: 200,                     // 202 is used automatically when the result carries a job_id
 *     handler: async (ctx, input) => data,
 *   })
 */
const routes = [];

export function defineRoute(def) {
  const full = { method: "get", group: "Other", write: def.method && def.method !== "get", ...def };
  if (!full.path || !full.handler || !full.summary) throw new Error(`defineRoute needs path, summary and handler (${full.path}).`);
  routes.push(full);
  return full;
}

export const allRoutes = () => routes;

/** Parameterised catch-alls (/:entity/:id/history) must be matched last. */
const matchOrder = () => [...routes].sort((a, b) => Number(a.path.startsWith("/:")) - Number(b.path.startsWith("/:")));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const asUuid = (v) => (typeof v === "string" && UUID_RE.test(v) ? v : null);

/**
 * The project an audit row belongs to. A project can be named by domain, so the request's own id is only used when it is a uuid;
 * otherwise the handler's result carries the real project id.
 */
function projectIdOf(def, input, data, ctx) {
  if (def.projectId) return def.projectId(input, data);
  return (def.path.startsWith("/projects/") && asUuid(input?.id)) || asUuid(input?.project_id) || asUuid(data?.project_id) || asUuid(ctx?.lastProjectId) || null;
}

/** Validates input, runs the handler, writes the generic audit row for writes, and returns {status, data}. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A platform admin can open any client's project from All clients. The call then runs as an owner of the project's own organisation, so
 * the project is found, its people are the ones listed, and the activity is filed under that organisation (with the admin as the actor).
 * Everyone else, and every project of the admin's own organisation, runs in the context it came with.
 */
async function actingContext(def, ctx, input) {
  if (!ctx.platformAdmin || ctx.actor?.type !== "user") return ctx;
  const ref = def.path.startsWith("/projects/:id") ? input?.id : input?.project;
  if (!UUID.test(String(ref || ""))) return ctx;
  const row = await one("SELECT p.org_id, o.name FROM projects p JOIN organizations o ON o.id = p.org_id WHERE p.id = $1", [ref]);
  if (!row || row.org_id === ctx.orgId) return ctx;
  const acting = makeContext({ orgId: row.org_id, orgName: row.name, actor: ctx.actor, requestId: ctx.requestId, orgRole: "owner", platformAdmin: true });
  acting.write = ctx.write;
  acting.acting = true; // roleOf treats this platform admin as the owner of the client organisation
  return acting;
}

export async function runRoute(def, ctx, rawInput = {}) {
  let input = rawInput;
  ctx.audited = false; // generic audit rows are per call, so a long-lived context (MCP) still gets them
  ctx.lastProjectId = null;
  ctx.write = Boolean(def.write); // projectFor refuses a viewer on a write call
  if (def.write && !def.public && ctx.actor?.type === "api_key" && ctx.keyScope === "read") {
    throw forbidden("This API key is read-only. Create a read-write key under Integrations to run changes.");
  }
  if (def.write && !def.public && !def.allowViewer && ctx.actor?.type === "user" && (await orgRoleOf(ctx)) === "viewer") {
    throw forbidden("Viewers can look but not change anything. Ask an owner or admin for a member role.");
  }
  if (!def.public) await assertFeatureFor(ctx, def.group); // a page the organisation does not have is closed at the API too
  if (def.input) {
    const parsed = def.input.safeParse(rawInput);
    if (!parsed.success) throw badRequest("Invalid input.", parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
    input = parsed.data;
  }
  ctx = await actingContext(def, ctx, input);
  const data = await def.handler(ctx, input);
  if (def.write && !ctx.audited) {
    await recordAudit({
      ctx,
      projectId: projectIdOf(def, input, data, ctx),
      action: def.tool || `${def.method.toUpperCase()} ${def.path}`,
      entityType: def.entity || null,
      entityId: input?.id ?? data?.id ?? null,
      after: summarise(data),
    });
  }
  const status = def.status || (data && typeof data === "object" && data.job_id ? 202 : 200);
  return { status, data };
}

/** Audit rows keep a small after-image, not whole result sets. */
function summarise(data) {
  if (data == null || typeof data !== "object") return data ?? null;
  const json = JSON.stringify(data);
  return json.length <= 4000 ? data : { truncated: true, keys: Object.keys(data) };
}

export function mountRoutes(router) {
  for (const def of matchOrder()) {
    const pipeline = [];
    if (!def.public) pipeline.push(v1Auth);
    pipeline.push(async (req, res) => {
      try {
        const input = { ...(req.query || {}), ...(req.body || {}), ...(req.params || {}) };
        // A public route has no signed-in caller; it gets the request headers and address so it can check its own credential (e.g. an ingest token).
        const ctx = req.ctx || { orgId: null, actor: { type: "system", id: "public" }, requestId: res.getHeader("x-request-id"), audited: false, audit: async () => {}, headers: req.headers, ip: req.ip };
        const { status, data } = await runRoute(def, ctx, input);
        res.status(status).json(data);
      } catch (err) {
        sendError(res, err, req);
      }
    });
    router[def.method](def.path, ...pipeline);
  }
}

export function sendError(res, err, req) {
  if (err instanceof ApiError) return res.status(err.status).json(errorBody(err));
  if (err instanceof ZodError) return res.status(400).json(errorBody(badRequest("Invalid input.", err.issues)));
  logger.error({ err: err.message, stack: err.stack, path: req?.path }, "unhandled v1 error");
  return res.status(500).json({ error: { code: "internal_error", message: "Something went wrong on our side.", requestId: res.getHeader("x-request-id") || null } });
}
