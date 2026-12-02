import crypto from "node:crypto";
import QRCode from "qrcode";
import { query, one } from "../db/index.js";
import { encryptSecret, decryptSecret, secretKeyConfigured, SECRET_KEY_MESSAGE } from "../v1/data/secrets.js";

/**
 * Two-factor sign-in with an authenticator app (TOTP, RFC 6238: 6 digits, 30 seconds, SHA-1, so any authenticator works).
 * The secret is stored encrypted (CITEXL_SECRET_KEY). Recovery codes are shown once and stored only as hashes. Signing in with Google or
 * Microsoft is not asked for a code here: those providers have their own sign-in protection.
 */

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export const base32 = (buf) => { let bits = 0, v = 0, out = ""; for (const b of buf) { v = (v << 8) | b; bits += 8; while (bits >= 5) { out += B32[(v >>> (bits - 5)) & 31]; bits -= 5; } } if (bits > 0) out += B32[(v << (5 - bits)) & 31]; return out; };
export const unbase32 = (s) => { let bits = 0, v = 0; const out = []; for (const ch of String(s).replace(/=+$/, "").toUpperCase()) { const i = B32.indexOf(ch); if (i < 0) continue; v = (v << 5) | i; bits += 5; if (bits >= 8) { out.push((v >>> (bits - 8)) & 255); bits -= 8; } } return Buffer.from(out); };

export function totpAt(secretB32, time = Date.now(), step = 30, digits = 6) {
  const counter = Math.floor(time / 1000 / step);
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", unbase32(secretB32)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const code = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(code % 10 ** digits).padStart(digits, "0");
}
/** A code is good for the current 30 seconds and one step either side (clock drift). Each step is only accepted once. */
export function verifyTotp(secretB32, code, time = Date.now()) {
  const c = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(c)) return null;
  for (const d of [0, -1, 1]) { const at = time + d * 30000; if (crypto.timingSafeEqual(Buffer.from(totpAt(secretB32, at)), Buffer.from(c))) return Math.floor(at / 1000 / 30); }
  return null;
}

const hashRecovery = (c) => crypto.createHash("sha256").update(String(c).replace(/[\s-]/g, "").toLowerCase()).digest("hex");
const newRecoveryCodes = () => Array.from({ length: 8 }, () => { const r = crypto.randomBytes(5).toString("hex"); return `${r.slice(0, 5)}-${r.slice(5)}`; });

export async function mfaStatus(userId) {
  const row = await one("SELECT enabled_at, recovery_hashes FROM user_mfa WHERE user_id = $1", [userId]);
  return { enabled: Boolean(row?.enabled_at), pending: Boolean(row && !row.enabled_at), recovery_left: row?.enabled_at ? (row.recovery_hashes || []).length : 0 };
}
export const mfaEnabled = async (userId) => Boolean((await one("SELECT 1 AS x FROM user_mfa WHERE user_id = $1 AND enabled_at IS NOT NULL", [userId]))?.x);

/** Starts (or restarts) setup: a fresh secret that is not active until a code from the app is confirmed. */
export async function startMfa(user) {
  if (!secretKeyConfigured()) throw Object.assign(new Error("Two-factor sign-in needs CITEXL_SECRET_KEY on the server. " + SECRET_KEY_MESSAGE), { status: 503 });
  if (await mfaEnabled(user.id)) throw Object.assign(new Error("Two-factor sign-in is already on. Turn it off first to set it up again."), { status: 409 });
  const secret = base32(crypto.randomBytes(20));
  await query(
    `INSERT INTO user_mfa (user_id, secret_enc) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET secret_enc = EXCLUDED.secret_enc, enabled_at = NULL, recovery_hashes = '{}', last_step = NULL`,
    [user.id, encryptSecret(secret)]
  );
  const uri = `otpauth://totp/${encodeURIComponent("CiteXL:" + user.email)}?secret=${secret}&issuer=CiteXL&algorithm=SHA1&digits=6&period=30`;
  return { secret, otpauth: uri, qr_svg: await QRCode.toString(uri, { type: "svg", margin: 1, width: 192 }) };
}

/** Confirms the first code, turns it on and returns the recovery codes (the only time they are shown). */
export async function enableMfa(user, code) {
  const row = await one("SELECT secret_enc, enabled_at FROM user_mfa WHERE user_id = $1", [user.id]);
  if (!row || row.enabled_at) throw Object.assign(new Error("Start the setup first."), { status: 400 });
  const step = verifyTotp(decryptSecret(row.secret_enc), code);
  if (step === null) throw Object.assign(new Error("That code is not right. Check the time on your phone and try the next code."), { status: 400 });
  const codes = newRecoveryCodes();
  await query("UPDATE user_mfa SET enabled_at = now(), recovery_hashes = $2, last_step = $3 WHERE user_id = $1", [user.id, codes.map(hashRecovery), step]);
  return { recovery_codes: codes };
}

/** A sign-in code: the six digits from the app, or one recovery code (used once). Replaying a code from the same 30 seconds is refused. */
export async function checkMfaCode(userId, code) {
  const row = await one("SELECT secret_enc, recovery_hashes, last_step FROM user_mfa WHERE user_id = $1 AND enabled_at IS NOT NULL", [userId]);
  if (!row) return false;
  const step = verifyTotp(decryptSecret(row.secret_enc), code);
  if (step !== null) {
    if (row.last_step !== null && step <= Number(row.last_step)) return false;
    await query("UPDATE user_mfa SET last_step = $2 WHERE user_id = $1", [userId, step]);
    return true;
  }
  const h = hashRecovery(code);
  if ((row.recovery_hashes || []).includes(h)) {
    await query("UPDATE user_mfa SET recovery_hashes = array_remove(recovery_hashes, $2) WHERE user_id = $1", [userId, h]);
    return true;
  }
  return false;
}
export const disableMfa = (userId) => query("DELETE FROM user_mfa WHERE user_id = $1", [userId]);

/* ---- the short-lived "password was right, now the code" token ---- */
const KEY = () => process.env.CITEXL_SECRET_KEY || (globalThis.__geoMfaKey ||= crypto.randomBytes(32).toString("hex"));
export function makeChallenge(userId, ttlMs = 5 * 60 * 1000) {
  const body = Buffer.from(JSON.stringify({ u: userId, e: Date.now() + ttlMs })).toString("base64url");
  return `${body}.${crypto.createHmac("sha256", KEY()).update(body).digest("base64url")}`;
}
export function readChallenge(token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const good = crypto.createHmac("sha256", KEY()).update(body).digest("base64url");
  if (good.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return null;
  try { const p = JSON.parse(Buffer.from(body, "base64url").toString()); return p.e > Date.now() ? p.u : null; } catch { return null; }
}

/** At most 5 wrong codes per person in 10 minutes. */
const tries = new Map();
export function tooManyTries(userId) { const now = Date.now(); const l = (tries.get(userId) || []).filter((t) => now - t < 600000); tries.set(userId, l); return l.length >= 5; }
export const noteFailure = (userId) => tries.set(userId, [...(tries.get(userId) || []), Date.now()]);
