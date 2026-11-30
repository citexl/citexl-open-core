import crypto from "node:crypto";
import { query, one } from "../db/index.js";

/**
 * Sign in with Google or Microsoft (OpenID Connect, authorization code flow with PKCE).
 *
 * The code is exchanged on the server, over TLS, with the client secret, so the id_token that comes back from the provider's own
 * token endpoint is trusted for its claims once its audience, issuer, expiry and nonce are checked. State, nonce and the PKCE verifier
 * live in the database (oauth_login_states), so the callback can land on any instance.
 */

const B64 = (buf) => Buffer.from(buf).toString("base64url");
const STATE_TTL_MS = 15 * 60 * 1000;

export const PROVIDERS = {
  google: {
    label: "Google",
    authUrl: () => "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: () => "https://oauth2.googleapis.com/token",
    clientId: (env) => env.GOOGLE_LOGIN_CLIENT_ID || env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: (env) => env.GOOGLE_LOGIN_CLIENT_SECRET || env.GOOGLE_OAUTH_CLIENT_SECRET,
    issuerOk: (iss) => iss === "https://accounts.google.com" || iss === "accounts.google.com",
    emailVerified: (c) => c.email_verified === true || c.email_verified === "true",
  },
  microsoft: {
    label: "Microsoft",
    authUrl: (env) => `https://login.microsoftonline.com/${env.MICROSOFT_TENANT || "common"}/oauth2/v2.0/authorize`,
    tokenUrl: (env) => `https://login.microsoftonline.com/${env.MICROSOFT_TENANT || "common"}/oauth2/v2.0/token`,
    clientId: (env) => env.MICROSOFT_CLIENT_ID,
    clientSecret: (env) => env.MICROSOFT_CLIENT_SECRET,
    // Multi-tenant tokens name their own tenant in the issuer (https://login.microsoftonline.com/<tid>/v2.0).
    issuerOk: (iss, claims) => /^https:\/\/login\.microsoftonline\.com\/[0-9a-f-]{36}\/v2\.0$/i.test(String(iss)) && Boolean(claims.tid),
    // Microsoft does not mark an email as verified. It does say when the tenant has proved it owns the domain (xms_edov).
    emailVerified: (c) => c.xms_edov === true || c.xms_edov === 1 || c.xms_edov === "1" || c.xms_edov === "true",
  },
};

export class OidcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** The public address of the web app: the redirect goes through it so the session cookie is set for the app's own origin. */
export const appBase = (env = process.env) => String(env.APP_BASE_URL || env.ALLOWED_ORIGIN || "http://localhost:4321").replace(/\/+$/, "");
/** The address registered with the provider. GOOGLE_LOGIN_REDIRECT_URI / MICROSOFT_LOGIN_REDIRECT_URI override the default when the registered one differs. */
export const redirectUri = (provider, env = process.env) => env[`${String(provider).toUpperCase()}_LOGIN_REDIRECT_URI`] || `${appBase(env)}/api/auth/${provider}/callback`;

export const isConfigured = (provider, env = process.env) => {
  const p = PROVIDERS[provider];
  return Boolean(p && p.clientId(env) && p.clientSecret(env));
};
export const listProviders = (env = process.env) => Object.entries(PROVIDERS).filter(([id]) => isConfigured(id, env)).map(([id, p]) => ({ id, label: p.label }));

/** Only same-site paths are followed after sign-in. */
export const safeNext = (raw) => (typeof raw === "string" && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/app");

/** Starts a sign-in (or, with linkUserId, the connecting of a provider to a signed-in account). Returns the provider's URL. */
export async function beginLogin(provider, { next, invite, linkUserId = null } = {}, env = process.env) {
  const p = PROVIDERS[provider];
  if (!p || !isConfigured(provider, env)) throw new OidcError("not_configured", `${p?.label || provider} sign-in is not set up on this server.`);
  const state = B64(crypto.randomBytes(24));
  const verifier = B64(crypto.randomBytes(32));
  const nonce = B64(crypto.randomBytes(16));
  const challenge = B64(crypto.createHash("sha256").update(verifier).digest());
  await query("DELETE FROM oauth_login_states WHERE created_at < now() - interval '15 minutes'");
  await query(
    "INSERT INTO oauth_login_states (state, provider, verifier, nonce, next_path, invite_token, link_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [state, provider, verifier, nonce, safeNext(next), invite ? String(invite).slice(0, 200) : null, linkUserId]
  );
  const url = new URL(p.authUrl(env));
  const params = {
    client_id: p.clientId(env),
    redirect_uri: redirectUri(provider, env),
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  };
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return { url: url.toString() };
}

function decodeIdToken(token) {
  const parts = String(token || "").split(".");
  if (parts.length < 2) throw new OidcError("bad_token", "The provider did not return a valid identity.");
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    throw new OidcError("bad_token", "The provider did not return a valid identity.");
  }
}

/**
 * Finishes a sign-in: checks the state, exchanges the code, validates the id_token and returns the identity.
 * @returns {{ provider, subject, email, emailVerified, name, next, invite, linkUserId }}
 */
export async function finishLogin(provider, { code, state, error } = {}, { fetch: fetchImpl = globalThis.fetch, env = process.env, now = Date.now() } = {}) {
  const p = PROVIDERS[provider];
  if (!p || !isConfigured(provider, env)) throw new OidcError("not_configured", "This sign-in is not set up on this server.");
  if (error) throw new OidcError("denied", "The sign-in was cancelled or refused.");
  if (!code || !state) throw new OidcError("bad_request", "The sign-in did not complete. Try again.");

  const row = await one("DELETE FROM oauth_login_states WHERE state = $1 AND provider = $2 RETURNING *", [String(state), provider]);
  if (!row || now - new Date(row.created_at).getTime() > STATE_TTL_MS) throw new OidcError("bad_state", "That sign-in link expired. Start again.");

  let res;
  try {
    res = await fetchImpl(p.tokenUrl(env), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: String(code),
        redirect_uri: redirectUri(provider, env),
        client_id: p.clientId(env),
        client_secret: p.clientSecret(env),
        code_verifier: row.verifier,
      }).toString(),
    });
  } catch {
    throw new OidcError("provider_unreachable", `Could not reach ${p.label}. Try again in a moment.`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.id_token) throw new OidcError("token_refused", `${p.label} did not accept the sign-in. Try again.`);

  const claims = decodeIdToken(body.id_token);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(p.clientId(env))) throw new OidcError("bad_token", "The identity was issued for a different application.");
  if (!p.issuerOk(claims.iss, claims)) throw new OidcError("bad_token", "The identity came from an unexpected issuer.");
  if (!claims.exp || claims.exp * 1000 < now) throw new OidcError("bad_token", "The identity has expired.");
  if (!claims.nonce || claims.nonce !== row.nonce) throw new OidcError("bad_token", "The sign-in could not be matched to your request.");
  if (!claims.sub) throw new OidcError("bad_token", "The provider did not say who you are.");

  const rawEmail = claims.email || (/@/.test(claims.preferred_username || "") ? claims.preferred_username : "");
  const email = String(rawEmail || "").trim().toLowerCase();
  return {
    provider,
    subject: String(claims.sub),
    email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : "",
    emailVerified: p.emailVerified(claims),
    name: String(claims.name || "").trim().slice(0, 120),
    next: safeNext(row.next_path),
    invite: row.invite_token || null,
    linkUserId: row.link_user_id || null,
  };
}
