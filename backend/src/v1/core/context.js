import crypto from "node:crypto";
import { authenticateApiKey } from "../../lib/api-keys.js";
import { createLimiter } from "../billing/auth-limits.js";
import { one } from "../../db/index.js";
import { ApiError, unauthorized, notFound, requireUuid, forbidden } from "./errors.js";
import { recordAudit } from "./audit.js";
import { assertProjectAccess, orgRoleOf } from "./access.js";

const keyMaxPerMin = () => {
  const n = Number(process.env.API_KEY_RATE_LIMIT_PER_MIN);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 120;
};
let keyLimiter = null;
let keyLimiterMax = 0;

export function checkApiKeyRateLimit(keyId) {
  if (["true", "1"].includes(String(process.env.API_KEY_RATE_LIMIT_DISABLED || "").toLowerCase())) return { allowed: true };
  const max = keyMaxPerMin();
  if (!keyLimiter || keyLimiterMax !== max) {
    keyLimiter = createLimiter({ windowMs: 60_000, max });
    keyLimiterMax = max;
  }
  return keyLimiter.hit(String(keyId));
}

export function assertApiKeyRateLimit(keyId) {
  const verdict = checkApiKeyRateLimit(keyId);
  if (!verdict.allowed) {
    const retryAfterSec = Math.max(1, Math.ceil((verdict.retryAfterMs || 60_000) / 1000));
    throw new ApiError(429, "rate_limited", `API key rate limit exceeded. Try again in ${retryAfterSec}s.`, { retry_after_sec: retryAfterSec });
  }
}

/**
 * Request context shared by REST and MCP: who is calling, for which organisation, under which request id.
 * An API key authenticates an organisation; a signed-in session authenticates a person in that organisation.
 */
export function makeContext({ orgId, orgName = null, actor, requestId = crypto.randomUUID(), orgRole = null, platformAdmin = false, keyScope = null }) {
  const ctx = {
    orgId,
    orgName,
    orgRole, // owner | admin | member | viewer; derived from the actor when not given (see core/access.js)
    platformAdmin,
    keyScope, // "read" | "read_write" when actor.type === "api_key"
    write: false, // set by runRoute for the call being handled
    levels: new Map(), // project id -> this person's access, cached for the call
    actor, // { type: 'api_key'|'user'|'job'|'system', id }
    requestId,
    audited: false,
    /** Records one audit_log row. Handlers call this for rich before/after; the wrapper adds a generic one otherwise. */
    async audit(entry) {
      ctx.audited = true;
      return recordAudit({ ctx, ...entry });
    },
  };
  return ctx;
}

/** System context for jobs and schedulers (no human in the request). */
export const systemContext = (orgId, requestId) => makeContext({ orgId, actor: { type: "system", id: "queue" }, requestId });

/** Express middleware: sets req.ctx or fails with a typed 401. */
export async function v1Auth(req, res, next) {
  try {
    const requestId = String(req.headers["x-request-id"] || crypto.randomUUID());
    res.setHeader("x-request-id", requestId);
    const key = await authenticateApiKey(req.headers.authorization);
    if (key) {
      if (key.accessOff) throw forbidden("API and MCP access is switched off for this organisation. An owner or admin can switch it on under Integrations.");
      assertApiKeyRateLimit(key.keyId);
      req.ctx = makeContext({ orgId: key.orgId, orgName: key.orgName, actor: { type: "api_key", id: key.keyId }, keyScope: key.scope || "read_write", requestId });
      return next();
    }
    if (req.user?.org_id) {
      if (req.user.org_role === "none") throw forbidden("Your access to this organisation is suspended. Ask an owner or admin.");
      if (req.user.org_suspended && req.user.role !== "admin") throw forbidden("This organisation is suspended. Contact CiteXL support.");
      req.ctx = makeContext({ orgId: req.user.org_id, orgName: req.user.org_name, actor: { type: "user", id: req.user.id }, requestId, orgRole: req.user.org_role || null, platformAdmin: req.user.role === "admin" });
      return next();
    }
    throw unauthorized();
  } catch (err) {
    next(err);
  }
}

/** An archived project is invisible to members and viewers, and read-only for owners, admins and keys. */
async function guardArchived(ctx, row) {
  if (!row.archived_at) return;
  const role = await orgRoleOf(ctx);
  const sees = ctx.platformAdmin || ctx.actor?.type !== "user" || role === "owner" || role === "admin";
  if (!sees) throw notFound("Project");
  if (ctx.write) throw conflict("This project is archived. Restore it before changing it.", { code: "project_archived" });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Loads a project and proves it belongs to the caller's organisation. The project can be named by its id or by its domain
 * ("example.com", "www.example.com" or a full URL), so an agent that does not know the id can still ask about a site.
 */
export async function projectFor(ctx, projectId) {
  const ref = String(projectId || "").trim();
  if (UUID_RE.test(ref)) {
    const row = await one("SELECT * FROM projects WHERE id = $1 AND org_id = $2", [ref, ctx.orgId]);
    if (!row) throw notFound("Project");
    await assertProjectAccess(ctx, row.id, {}, notFound("Project"));
    await guardArchived(ctx, row);
    guardKeyAccess(ctx, row);
    ctx.lastProjectId = row.id; // lets the audit row of this call be filed under the project, however it was named
    return row;
  }
  const domain = ref.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[/?#].*$/, "");
  if (!domain) requireUuid(ref, "project id");
  const row = await one("SELECT * FROM projects WHERE org_id = $1 AND domain = $2 ORDER BY created_at LIMIT 1", [ctx.orgId, domain]);
  if (!row) throw notFound("Project");
  await assertProjectAccess(ctx, row.id, {}, notFound("Project"));
  await guardArchived(ctx, row);
  guardKeyAccess(ctx, row);
  ctx.lastProjectId = row.id;
  return row;
}

/** A website an owner or admin has closed to API keys (Integrations) does not exist as far as a key is concerned. */
function guardKeyAccess(ctx, row) {
  if (ctx.actor?.type === "api_key" && row.api_access === false) throw notFound("Project");
}
