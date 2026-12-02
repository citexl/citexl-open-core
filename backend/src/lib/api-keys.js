import crypto from "node:crypto";
import { query, one } from "../db/index.js";

/**
 * API keys for machine callers (n8n).
 *
 * The plaintext key is shown exactly once, at creation. Only a SHA-256 hash is
 * stored — a key is a bearer credential, so treating it like a password means a
 * database leak does not hand over working automation access.
 *
 * Format: citexl_<prefix>_<secret>. The prefix is stored in the clear so a key can
 * be identified in a list without being reversible.
 */

const PREFIX_LEN = 8;

function hash(key) {
  return crypto.createHash("sha256").update(key).digest("hex");
}

export const VALID_KEY_SCOPES = new Set(["read", "read_write"]);

export async function createApiKey(user, name = "n8n automation", scope = "read_write") {
  const cleanScope = VALID_KEY_SCOPES.has(String(scope || "").trim()) ? String(scope).trim() : "read_write";
  const secret = crypto.randomBytes(24).toString("base64url");
  const prefix = crypto.randomBytes(4).toString("hex").slice(0, PREFIX_LEN);
  const key = `citexl_${prefix}_${secret}`;

  const row = await one(
    `INSERT INTO api_keys (org_id, name, scope, key_hash, key_prefix, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, name, scope, key_prefix, created_at`,
    [user.org_id, name, cleanScope, hash(key), prefix, user.id]
  );

  // The only moment the caller can ever see the plaintext.
  return { ...row, key };
}

export async function listApiKeys(user) {
  return query(
    `SELECT id, name, scope, key_prefix, last_used_at, revoked_at, created_at
       FROM api_keys WHERE org_id = $1 ORDER BY created_at DESC`,
    [user.org_id]
  );
}

export async function revokeApiKey(user, id) {
  return one(
    `UPDATE api_keys SET revoked_at = now()
      WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL
      RETURNING id`,
    [id, user.org_id]
  );
}

/**
 * Resolve a request's Authorization header to an organisation.
 * Returns null for anything missing, malformed, revoked or unknown.
 */
export async function authenticateApiKey(authHeader) {
  const match = /^Bearer\s+(citexl_[A-Za-z0-9_-]+)$/i.exec(String(authHeader || "").trim());
  if (!match) return null;

  const row = await one(
    `SELECT k.id, k.org_id, k.scope, o.name AS org_name, (o.settings->>'api_access') = 'false' AS access_off
       FROM api_keys k
       JOIN organizations o ON o.id = k.org_id
      WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
    [hash(match[1])]
  );
  if (!row) return null;

  // Best-effort usage stamp; never block the request on it.
  query("UPDATE api_keys SET last_used_at = now() WHERE id = $1", [row.id]).catch(() => {});

  return { orgId: row.org_id, orgName: row.org_name, keyId: row.id, scope: row.scope === "read" ? "read" : "read_write", accessOff: Boolean(row.access_off) };
}

/* ---- what keys changed ---- */

/** The latest changes made through this organisation's keys (REST and MCP), from the activity log. Reads are not logged. */
export async function listKeyActivity(user, limit = 15) {
  return query(
    `SELECT a.id, a.action, a.created_at, a.entity_type, p.name AS project_name, k.name AS key_name
       FROM audit_log a
       LEFT JOIN projects p ON p.id = a.project_id
       LEFT JOIN api_keys k ON k.id::text = a.actor_id::text
      WHERE a.org_id = $1 AND a.actor_type = 'api_key'
      ORDER BY a.id DESC LIMIT $2`,
    [user.org_id, Math.min(Math.max(Number(limit) || 15, 1), 100)]
  );
}
