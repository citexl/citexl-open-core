import crypto from "node:crypto";
import { newOrgSettings, planStepOn } from "./plan-step.js";
import { orgIsExempt } from "../v1/billing/exempt.js";
import { serialize, parse } from "cookie";
import { query, one } from "../db/index.js";

const SESSION_COOKIE = "citexl_session";
const SESSION_DAYS = 30;

/* ---------- password hashing (scrypt, from node:crypto — no native deps) ---------- */

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function verifyPassword(password, stored) {
  try {
    const [scheme, saltHex, hashHex] = String(stored).split("$");
    if (scheme !== "scrypt" || !saltHex || !hashHex) return false;
    const derived = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), 64, {
      N: 16384,
      r: 8,
      p: 1,
    });
    const expected = Buffer.from(hashHex, "hex");
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

/* ---------- validation ---------- */

export function validateEmail(email) {
  const value = String(email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    return { ok: false, error: "Enter a valid email address." };
  }
  return { ok: true, value };
}

export function validatePassword(password) {
  const value = String(password || "");
  if (value.length < 10) {
    return { ok: false, error: "Password must be at least 10 characters." };
  }
  return { ok: true, value };
}

/* ---------- sessions ---------- */

export async function createSession(userId, userAgent = null, client = null) {
  const id = crypto.randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  // With a client (inside admitLogin's lock) the rows are written on that connection, so the pool is never waited on twice.
  const run = client ? (text, params) => client.query(text, params) : (text, params) => query(text, params);
  await run("INSERT INTO sessions (id, user_id, expires_at, user_agent) VALUES ($1, $2, $3, $4)", [
    id,
    userId,
    expiresAt,
    userAgent ? String(userAgent).slice(0, 300) : null,
  ]);
  await run("UPDATE users SET last_login_at = now() WHERE id = $1", [userId]);
  if (!client) await limitSessions(userId);
  return { id, expiresAt };
}

/** How many devices one account may be signed in on at once. MAX_SESSIONS_PER_USER (default 3; 0 means no limit). */
export const maxSessions = (env = process.env) => {
  const n = Number(env.MAX_SESSIONS_PER_USER);
  return env.MAX_SESSIONS_PER_USER === undefined || env.MAX_SESSIONS_PER_USER === "" || !Number.isInteger(n) || n < 0 ? 3 : n;
};

/**
 * One login, one device: a seat is a person, so a shared login would defeat the plan's people limit. Signing in ends the account's older
 * sessions beyond the limit (the newest win). They are ended, not deleted, so the device that was signed out is told why instead of
 * landing on a bare sign-in page. Platform staff (admins) are exempt: they work in several browsers on purpose.
 */
export async function limitSessions(userId, env = process.env) {
  const max = maxSessions(env);
  if (!max) return 0;
  const u = await one("SELECT role, email FROM users WHERE id = $1", [userId]);
  if (!u || u.role === "admin" || adminEmails().includes(String(u.email || "").toLowerCase())) return 0;
  const ended = await query(
    `UPDATE sessions SET ended_at = now(), ended_reason = 'signed_in_elsewhere'
      WHERE user_id = $1 AND ended_at IS NULL
        AND id NOT IN (SELECT id FROM sessions WHERE user_id = $1 AND ended_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT $2)
      RETURNING id`,
    [userId, max]
  );
  return ended.length;
}

/**
 * The sign-in policy with a limit of concurrent devices (default 3). A login over the limit is refused with the devices that are signed in,
 * unless the person chooses to sign those out ("log out other devices and continue"). The check and the change run under a per-account lock,
 * so several logins at the same moment cannot all slip under the limit. Admins are exempt, as in limitSessions.
 * Returns { ok: true, ended: n } or { error: "too_many_sessions", limit, sessions: [...] }.
 */
export async function admitLogin(userId, { endOthers = false, userAgent = null, env = process.env } = {}) {
  const max = maxSessions(env);
  const u = await one("SELECT role, email FROM users WHERE id = $1", [userId]);
  const exempt = !u || u.role === "admin" || adminEmails().includes(String(u.email || "").toLowerCase());
  if (!max || exempt) return { ok: true, ended: 0, session: await createSession(userId, userAgent) };
  return withAccountLock(userId, async (client) => {
    const active = await client.query(
      "SELECT id, user_agent, created_at FROM sessions WHERE user_id = $1 AND ended_at IS NULL AND expires_at > now() ORDER BY created_at DESC",
      [userId]
    );
    let ended = 0;
    if (active.rows.length >= max) {
      if (!endOthers) {
        return {
          error: "too_many_sessions",
          limit: max,
          sessions: active.rows.map((s) => ({ id: s.id, user_agent: s.user_agent, signed_in_at: s.created_at })),
        };
      }
      // Keep the newest (max - 1) so the new session brings the account to the limit.
      const keep = active.rows.slice(0, Math.max(0, max - 1)).map((s) => s.id);
      const res = await client.query(
        `UPDATE sessions SET ended_at = now(), ended_reason = 'signed_out_other_device'
          WHERE user_id = $1 AND ended_at IS NULL AND NOT (id = ANY($2::text[]))`,
        [userId, keep]
      );
      ended = res.rowCount;
    }
    // Created while the lock is held, so the next login waits and then counts this session.
    const session = await createSession(userId, userAgent, client);
    return { ok: true, ended, session };
  });
}

/** Runs fn with an exclusive transaction-level lock for one account, so admission checks for that account never run side by side. */
async function withAccountLock(userId, fn) {
  const { getPool } = await import("../db/index.js");
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`sessions:${userId}`]);
    const out = await fn(client);
    await client.query("COMMIT");
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Why a session that exists no longer works (for example "signed_in_elsewhere"), or null. */
export async function endedReasonFor(sessionId) {
  if (!sessionId) return null;
  const row = await one("SELECT ended_reason FROM sessions WHERE id = $1 AND ended_at IS NOT NULL", [sessionId]);
  return row?.ended_reason || null;
}

export async function destroySession(id) {
  if (!id) return;
  await query("DELETE FROM sessions WHERE id = $1", [id]);
}

export async function userForSession(sessionId) {
  if (!sessionId) return null;
  const row = await one(
    `SELECT u.id, u.email, u.name, u.role, u.org_id, (u.email_verified_at IS NOT NULL) AS email_verified, o.name AS org_name, o.suspended_at AS org_suspended_at, (o.settings->>'setup_pending') = 'true' AS org_setup_pending, (o.settings->>'plan_pending') = 'true' AS org_plan_pending, (o.settings->>'plan_chosen') = 'true' AS org_plan_chosen, EXISTS (SELECT 1 FROM customers c WHERE c.org_id = o.id AND (c.provider_subscription_id IS NOT NULL OR c.status <> 'free' OR c.trial_ends_at IS NOT NULL)) AS org_has_plan, o.settings->>'logo_url' AS org_logo, o.settings->>'brand_color' AS org_brand
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN organizations o ON o.id = u.org_id
      WHERE s.id = $1 AND s.expires_at > now() AND s.ended_at IS NULL`,
    [sessionId]
  );
  // ADMIN_EMAILS names the platform admins. It used to apply only when an account was created, so adding an email later did nothing for an
  // account that already existed. A listed email is now promoted the next time it makes a request. It never demotes anyone.
  if (row && row.role !== "admin" && adminEmails().includes(String(row.email || "").toLowerCase())) {
    await query("UPDATE users SET role = 'admin' WHERE id = $1", [row.id]);
    row.role = "admin";
  }
  if (row) {
    row.org_role = await orgRoleFor(row.org_id, row.id);
    // A plan granted for a time (a partner, a pilot). Read on its own so a deployment without the grants table still signs people in.
    if (!row.org_has_plan && row.org_id) {
      try {
        row.org_has_plan = Boolean(await one("SELECT 1 AS x FROM plan_grants g WHERE g.org_id = $1 AND g.revoked_at IS NULL AND g.ends_at > now() LIMIT 1", [row.org_id]));
      } catch { /* the grants table is not installed */ }
    }
    // Suspended in the organisation they were acting in: move them to another they can use, or hold them with no role at all.
    if (!row.org_role && row.org_id) {
      const other = await one(
        "SELECT m.org_id, m.role, o.name, o.suspended_at FROM org_members m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = $1 AND m.disabled_at IS NULL ORDER BY m.created_at LIMIT 1",
        [row.id]
      );
      if (other) {
        await query("UPDATE users SET org_id = $2 WHERE id = $1", [row.id, other.org_id]);
        Object.assign(row, { org_id: other.org_id, org_name: other.name, org_role: other.role, org_suspended_at: other.suspended_at });
      } else row.org_role = "none";
    }
    row.org_suspended = Boolean(row.org_suspended_at);
    // Only the owner who has not yet named the organisation is held at the naming screen.
    row.org_setup_pending = Boolean(row.org_setup_pending) && row.org_role === "owner";
    // A new organisation's owner picks a plan (Free included) once, right after naming it: held until they do (cleared by POST /api/auth/plan-chosen).
    // An organisation that existed before plans has no plan at all: its owner is sent to the same screen the first time they open the app with billing on,
    // until they choose (Free included), pay, or are given a plan. Platform admins and exempt organisations are never held.
    const noPlanYet = planStepOn() && !row.org_plan_chosen && !row.org_has_plan && row.role !== "admin" && !(await orgIsExempt(row.org_id));
    row.org_plan_pending = (Boolean(row.org_plan_pending) || noPlanYet) && row.org_role === "owner";
  }
  return row;
}

/**
 * The person's role in the organisation they are acting in (owner | admin | member | viewer), or null. A legacy account that
 * predates org_members is healed: the first one in an organisation without an owner becomes its owner, later ones members.
 */
export async function orgRoleFor(orgId, userId) {
  if (!orgId) return null;
  const row = await one("SELECT role, disabled_at FROM org_members WHERE org_id = $1 AND user_id = $2", [orgId, userId]);
  if (row) return row.disabled_at ? null : row.role;
  const hasOwner = await one("SELECT 1 AS x FROM org_members WHERE org_id = $1 AND role = 'owner' LIMIT 1", [orgId]);
  const role = hasOwner ? "member" : "owner";
  await query("INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [orgId, userId, role]);
  return role;
}

function adminEmails() {
  return String(process.env.ADMIN_EMAILS || "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
}

/**
 * Cross-origin cookie settings. The frontend and this backend are on
 * different Railway domains once deployed, so the cookie needs SameSite=None
 * (which browsers only honour alongside Secure) rather than the single-origin
 * "lax" default the old Astro monolith used. Locally, where both run on
 * http://localhost, browsers reject Secure+None over plain http — so dev
 * falls back to Lax, which still works because both are the same site
 * ("localhost") even on different ports.
 */
function cookieOptions(expires) {
  const isProd = process.env.NODE_ENV === "production";
  return {
    httpOnly: true,
    sameSite: isProd ? "none" : "lax",
    secure: isProd,
    path: "/",
    expires,
  };
}

export function setSessionCookie(res, session) {
  res.setHeader("Set-Cookie", serialize(SESSION_COOKIE, session.id, cookieOptions(session.expiresAt)));
}

export function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", serialize(SESSION_COOKIE, "", { ...cookieOptions(new Date(0)), maxAge: 0 }));
}

export function readSessionCookie(req) {
  const header = req.headers.cookie;
  if (!header) return null;
  return parse(header)[SESSION_COOKIE] || null;
}

export const SESSION_COOKIE_NAME = SESSION_COOKIE;

/* ---------- signup / login ---------- */

export async function createAccount({ email, password, name, orgName, invitation = null }) {
  const emailCheck = validateEmail(email);
  if (!emailCheck.ok) return { error: emailCheck.error };
  const passCheck = validatePassword(password);
  if (!passCheck.ok) return { error: passCheck.error };

  const existing = await one("SELECT id FROM users WHERE email = $1", [emailCheck.value]);
  if (existing) return { error: invitation ? "An account with that email already exists. Sign in to accept the invitation." : "An account with that email already exists." };

  // Signing up from an invitation joins that organisation instead of creating a new one. The caller (routes/auth.js) has already
  // checked the invitation is open and that it was sent to this email address.
  if (invitation) {
    const role = adminEmails().includes(emailCheck.value) ? "admin" : "member"; // users.role is only the platform-admin flag; the organisation role lives in org_members
    const user = await one(
      `INSERT INTO users (org_id, email, name, password_hash, role, email_verified_at)
       VALUES ($1, $2, $3, $4, $5, now()) RETURNING id, email, name, role, org_id`,
      [invitation.org_id, emailCheck.value, String(name || "").trim(), hashPassword(passCheck.value), role]
    );
    return { user };
  }

  const org = await one("INSERT INTO organizations (name) VALUES ($1) RETURNING id", [
    String(orgName || "").trim() || emailCheck.value.split("@")[1],
  ]);

  const role = adminEmails().includes(emailCheck.value) ? "admin" : "owner";

  const user = await one(
    `INSERT INTO users (org_id, email, name, password_hash, role)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, email, name, role, org_id`,
    [org.id, emailCheck.value, String(name || "").trim(), hashPassword(passCheck.value), role]
  );
  // The person owns the organisation they just made, from the first second (not only once they make a request).
  await query("INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING", [org.id, user.id]);

  return { user };
}

export async function authenticate({ email, password }) {
  const emailCheck = validateEmail(email);
  if (!emailCheck.ok) return { error: "Incorrect email or password." };

  const user = await one(
    "SELECT id, email, name, role, org_id, password_hash FROM users WHERE email = $1",
    [emailCheck.value]
  );
  if (!user || !verifyPassword(String(password || ""), user.password_hash)) {
    return { error: "Incorrect email or password." };
  }
  delete user.password_hash;
  return { user };
}

/* ---------- sign-up by email: organisation and address first, the password after the address is confirmed ---------- */

const NO_PASSWORD = "oidc$none"; // not a scrypt hash, so no password ever verifies against it
const SIGNUP_TTL_MS = 48 * 60 * 60 * 1000;
const RESEND_AFTER_MS = 60 * 1000;

/** A sign-up that has not been finished: no password yet and no Google or Microsoft identity on it. */
const PENDING_SQL = `u.password_hash = '${NO_PASSWORD}' AND NOT EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id)`;

async function issueSignupToken(userId) {
  const token = crypto.randomBytes(RESET_TOKEN_BYTES).toString("base64url");
  await query("INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES ($1, $2, $3)", [userId, hashToken(token), new Date(Date.now() + SIGNUP_TTL_MS)]);
  return token;
}

/**
 * Step one of signing up: the organisation name, the person's name and their email. Creates the organisation and an account with no
 * password yet, and returns a one-time token for the link that confirms the address and sets the password. It never says whether an
 * address already has an account. Returns { error } for a bad address or name, otherwise one of:
 *   { created, user, orgName, token }   a new account
 *   { pending, user, orgName, token }   an unfinished sign-up asked for again (a fresh link; null token when one was sent a moment ago)
 *   { exists, user }                    a finished account: the caller tells them by email, not on screen
 */
export async function startSignup({ email, name, orgName }) {
  const emailCheck = validateEmail(email);
  if (!emailCheck.ok) return { error: emailCheck.error };
  // The organisation is named after the account exists (the /welcome screen), so sign-up asks only for a name and an address.
  const org = String(orgName || "").trim().slice(0, 80);

  const existing = await one(
    `SELECT u.id, u.email, u.name, u.org_id, (${PENDING_SQL}) AS pending, o.name AS org_name FROM users u LEFT JOIN organizations o ON o.id = u.org_id WHERE u.email = $1`,
    [emailCheck.value]
  );
  if (existing?.pending) {
    const recent = await one("SELECT 1 AS x FROM password_resets WHERE user_id = $1 AND created_at > now() - ($2 || ' milliseconds')::interval", [existing.id, String(RESEND_AFTER_MS)]);
    return { pending: true, user: existing, orgName: existing.org_name, token: recent ? null : await issueSignupToken(existing.id) };
  }
  if (existing) return { exists: true, user: existing };

  const label = String(name || "").trim() || emailCheck.value.split("@")[0];
  const made = await one(
    "INSERT INTO organizations (name, settings) VALUES ($1, $2::jsonb) RETURNING id",
    [org || `${label}'s workspace`, newOrgSettings({ named: Boolean(org) })]
  );
  const role = adminEmails().includes(emailCheck.value) ? "admin" : "owner";
  const user = await one(
    "INSERT INTO users (org_id, email, name, password_hash, role) VALUES ($1, $2, $3, $4, $5) RETURNING id, email, name, role, org_id",
    [made.id, emailCheck.value, String(name || "").trim(), NO_PASSWORD, role]
  );
  await query("INSERT INTO org_members (org_id, user_id, role) VALUES ($1, $2, 'owner') ON CONFLICT DO NOTHING", [made.id, user.id]);
  return { created: true, user, orgName: org, token: await issueSignupToken(user.id) };
}

/** Whether a link from the sign-up email can still be used (the page checks before showing the password form). */
export async function checkSignupToken(token) {
  if (!token) return false;
  const row = await one(
    `SELECT 1 AS x FROM password_resets r JOIN users u ON u.id = r.user_id WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > now() AND ${PENDING_SQL}`,
    [hashToken(String(token))]
  );
  return Boolean(row);
}

/**
 * Step two: the link was opened, which proves the address, so the email is confirmed and the chosen password is set. Single use.
 * @returns {{ user } | { error }}
 */
export async function completeSignup(token, password) {
  const passCheck = validatePassword(password);
  if (!passCheck.ok) return { error: passCheck.error };
  const row = await one(
    `SELECT r.id, u.id AS user_id FROM password_resets r JOIN users u ON u.id = r.user_id WHERE r.token_hash = $1 AND r.used_at IS NULL AND r.expires_at > now() AND ${PENDING_SQL}`,
    [hashToken(String(token || ""))]
  );
  if (!row) return { error: "This link is invalid or has expired. Sign up again to get a new one." };
  const user = await one(
    "UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1 RETURNING id, email, name, role, org_id",
    [row.user_id, hashPassword(passCheck.value)]
  );
  await query("UPDATE password_resets SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [row.user_id]);
  return { user };
}

/* ---------- forgot / reset password ---------- */

const RESET_TOKEN_BYTES = 32;
const RESET_TTL_MS = 60 * 60 * 1000; // 1 hour

const hashToken = (token) => crypto.createHash("sha256").update(token).digest("hex");

/**
 * Always resolves — never reveals whether the email exists. When it does,
 * a single-use token is stored (hashed, like a session id) and the RAW
 * token is returned so the caller can email it; this is the only place the
 * raw token is ever available.
 * @returns {Promise<{ user, token } | null>} null when there is no such account.
 */
export async function createPasswordReset(email) {
  const emailCheck = validateEmail(email);
  if (!emailCheck.ok) return null;

  const user = await one("SELECT id, email, name FROM users WHERE email = $1", [emailCheck.value]);
  if (!user) return null;

  const token = crypto.randomBytes(RESET_TOKEN_BYTES).toString("base64url");
  const expiresAt = new Date(Date.now() + RESET_TTL_MS);
  await query(
    "INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES ($1, $2, $3)",
    [user.id, hashToken(token), expiresAt]
  );
  return { user, token };
}

/** Checked before showing the "set a new password" form, so an expired or
    already-used link fails immediately rather than after the form is filled in. */
export async function checkPasswordResetToken(token) {
  if (!token) return false;
  const row = await one(
    "SELECT id FROM password_resets WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()",
    [hashToken(String(token))]
  );
  return Boolean(row);
}

/**
 * Single-use: consumes the token, sets the new password, and — since a
 * password reset is exactly the moment an account may have been
 * compromised — signs out every other session on the account.
 */
export async function resetPassword(token, newPassword) {
  const passCheck = validatePassword(newPassword);
  if (!passCheck.ok) return { error: passCheck.error };

  const reset = await one(
    "SELECT id, user_id FROM password_resets WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()",
    [hashToken(String(token || ""))]
  );
  if (!reset) return { error: "This reset link is invalid or has expired. Request a new one." };

  await query("UPDATE users SET password_hash = $2 WHERE id = $1", [
    reset.user_id,
    hashPassword(passCheck.value),
  ]);
  await query("UPDATE password_resets SET used_at = now() WHERE id = $1", [reset.id]);
  await query("DELETE FROM sessions WHERE user_id = $1", [reset.user_id]);

  const who = await one("SELECT email, name FROM users WHERE id = $1", [reset.user_id]);
  return { ok: true, email: who?.email, name: who?.name };
}
