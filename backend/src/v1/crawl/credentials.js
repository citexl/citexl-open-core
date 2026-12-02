import { query, one } from "../../db/index.js";
import { badRequest } from "../core/errors.js";
import { encryptSecret, decryptSecret } from "../data/secrets.js";
import { hostOf } from "./extract.js";

/**
 * Crawler credentials for gated sites (staging behind basic auth, a session cookie, a custom header).
 * One credential per project, stored AES-256-GCM encrypted in crawl_credentials (data/secrets.js, needs CITEXL_SECRET_KEY).
 * The headers are sent only to the credential's host: a redirect or a link to another host never receives them.
 * Nothing but `hint` (for example "alice:••••") is ever returned by the API.
 *
 *   saveCredentials(projectId, { kind: "basic",  username, password, host? })
 *   saveCredentials(projectId, { kind: "cookie", cookie: "session=abc; csrf=def", host? })
 *   saveCredentials(projectId, { kind: "header", header_name: "Authorization", header_value: "Bearer ...", host? })
 */

export const CREDENTIAL_KINDS = ["basic", "cookie", "header"];
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection"]);

/** Validates the input and returns {kind, payload, hint}. Throws a typed 400. */
export function normalizeCredential(input = {}) {
  const kind = String(input.kind || "");
  if (!CREDENTIAL_KINDS.includes(kind)) throw badRequest(`kind must be one of ${CREDENTIAL_KINDS.join(", ")}.`);
  if (kind === "basic") {
    if (!input.username || input.password == null || input.password === "") throw badRequest("Basic auth needs a username and a password.");
    return { kind, payload: { username: String(input.username), password: String(input.password) }, hint: `${String(input.username).slice(0, 24)}:••••` };
  }
  if (kind === "cookie") {
    const cookie = String(input.cookie || "").trim();
    if (!/^[^=;\s]+=[^;]*/.test(cookie) || /[\r\n]/.test(cookie)) throw badRequest("cookie must look like name=value; name2=value2.");
    return { kind, payload: { cookie }, hint: `cookie ${cookie.split("=")[0]}=••••` };
  }
  const name = String(input.header_name || "");
  const value = String(input.header_value ?? "");
  if (!HEADER_NAME.test(name) || FORBIDDEN_HEADERS.has(name.toLowerCase())) throw badRequest("header_name is not a usable header name.");
  if (!value || /[\r\n]/.test(value)) throw badRequest("header_value must be one line of text.");
  return { kind, payload: { header_name: name.toLowerCase(), header_value: value }, hint: `${name}: ••••` };
}

/** Request headers for a decrypted credential payload. Pure. */
export function buildAuthHeaders(kind, payload) {
  if (kind === "basic") return { authorization: `Basic ${Buffer.from(`${payload.username}:${payload.password}`).toString("base64")}` };
  if (kind === "cookie") return { cookie: payload.cookie };
  if (kind === "header") return { [payload.header_name]: payload.header_value };
  return {};
}

/** The headers to add to a request to `url`: the credential's, only when the host matches. */
export const headersForUrl = (auth, url) => (auth?.headers && hostOf(url) === auth.host ? auth.headers : {});

export async function saveCredentials(projectId, input, { projectHost, env = process.env } = {}) {
  const { kind, payload, hint } = normalizeCredential(input);
  const host = String(input.host || projectHost || "").toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "");
  if (!host) throw badRequest("host is required (the only host the credential is sent to).");
  const secret = encryptSecret(JSON.stringify(payload), env);
  await query(
    `INSERT INTO crawl_credentials (project_id, kind, host, secret_enc, hint, updated_at) VALUES ($1,$2,$3,$4,$5, now())
     ON CONFLICT (project_id) DO UPDATE SET kind = EXCLUDED.kind, host = EXCLUDED.host, secret_enc = EXCLUDED.secret_enc, hint = EXCLUDED.hint, updated_at = now()`,
    [projectId, kind, host, secret, hint]
  );
  return describeCredentials(projectId);
}

/** {kind, host, hint, updated_at} or null. Never includes the secret. */
export async function describeCredentials(projectId) {
  return one("SELECT kind, host, hint, updated_at FROM crawl_credentials WHERE project_id = $1", [projectId]);
}

/** {kind, host, headers} with the secret decrypted, or null when none is stored or it cannot be decrypted. Server side only. */
export async function loadCredentials(projectId, env = process.env) {
  const row = await one("SELECT kind, host, secret_enc FROM crawl_credentials WHERE project_id = $1", [projectId]).catch(() => null);
  if (!row) return null;
  try {
    const payload = JSON.parse(decryptSecret(row.secret_enc, env));
    return { kind: row.kind, host: row.host, headers: buildAuthHeaders(row.kind, payload) };
  } catch {
    return null; // wrong or missing CITEXL_SECRET_KEY: crawl without credentials rather than fail
  }
}

export async function clearCredentials(projectId) {
  const rows = await query("DELETE FROM crawl_credentials WHERE project_id = $1 RETURNING project_id", [projectId]);
  return { removed: rows.length > 0 };
}
