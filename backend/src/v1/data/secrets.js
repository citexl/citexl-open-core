import crypto from "node:crypto";
import { badRequest } from "../core/errors.js";

/**
 * AES-256-GCM for secrets the platform stores, for example the settings of a sign-in provider. The key comes from CITEXL_SECRET_KEY and is
 * stretched with scrypt, so a short passphrase still yields a 32-byte key. With no CITEXL_SECRET_KEY nothing is stored.
 * Format: v1.<iv>.<tag>.<ciphertext>, each base64url.
 */
const SALT = "citexl-connection-secrets-v1";
const keyCache = new Map();

export const SECRET_KEY_MESSAGE = "CITEXL_SECRET_KEY is required to store connection secrets";

function keyFrom(env) {
  const secret = env.CITEXL_SECRET_KEY;
  if (!secret) throw badRequest(SECRET_KEY_MESSAGE);
  if (!keyCache.has(secret)) keyCache.set(secret, crypto.scryptSync(secret, SALT, 32));
  return keyCache.get(secret);
}

export const secretKeyConfigured = (env = process.env) => Boolean(env.CITEXL_SECRET_KEY);

export function encryptSecret(plain, env = process.env) {
  const key = keyFrom(env);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["v1", iv.toString("base64url"), tag.toString("base64url"), ct.toString("base64url")].join(".");
}

export function decryptSecret(blob, env = process.env) {
  const key = keyFrom(env);
  const [version, iv, tag, ct] = String(blob || "").split(".");
  if (version !== "v1" || !iv || !tag || !ct) throw new Error("Stored secret has an unknown format.");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
}

/** A hint that is safe to show: the last four characters only. */
export const secretHint = (plain) => `••••${String(plain).slice(-4)}`;
