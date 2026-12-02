import { query } from "../../db/index.js";
import { encryptSecret, decryptSecret, secretKeyConfigured, SECRET_KEY_MESSAGE } from "./secrets.js";
import { badRequest } from "../core/errors.js";

/**
 * Platform-wide settings an admin enters in CiteXL (Admin > Platform settings). They are stored encrypted and read here; the server
 * environment is only a fallback, so a hosted multi-customer deployment needs no config file edits. Never returned to the browser:
 * secret values are shown only as their last four characters.
 */
export const SETTINGS = {
  META_APP_ID: { label: "Meta app ID", secret: false, help: "Meta app dashboard, Settings, Basic." },
  META_APP_SECRET: { label: "Meta app secret", secret: true, help: "Meta app dashboard, Settings, Basic. Stored encrypted." },
  META_LOGIN_CONFIG_ID: { label: "Facebook Login for Business configuration ID", secret: false, help: "Meta app dashboard, Facebook Login for Business, Configurations. Choose the Business Integration System User access token with ads_read; customers then get a token that does not expire. Leave empty to use the classic ads_read sign-in." },
  META_OAUTH_REDIRECT_URI: { label: "OAuth redirect address", secret: false, help: "Must also be listed as a Valid OAuth Redirect URI in the Meta app. Usually https://<your app address>/api/oauth/meta/callback." },
};

/**
 * CITEXL_SETTINGS_PREFIX keeps a test run in its own rows ("test:META_APP_ID"), so tests can never read, overwrite or delete the settings an admin
 * saved. Real rows have no colon and are ignored whenever a prefix is set; prefixed rows are ignored when it is not.
 */
const prefix = () => process.env.CITEXL_SETTINGS_PREFIX || "";
const rowKey = (key) => prefix() + key;

let cache = null;
let cachedAt = 0;
const fresh = () => cache && Date.now() - cachedAt < 15000;
export const forgetSettings = () => { cache = null; };

async function all() {
  if (fresh()) return cache;
  const map = {};
  try {
    const p = prefix();
    for (const r of await query("SELECT key, value_enc FROM platform_settings")) {
      const own = p ? r.key.startsWith(p) : !r.key.includes(":");
      if (!own) continue;
      try { map[r.key.slice(p.length)] = decryptSecret(r.value_enc); } catch { /* an unreadable value (the secret key changed) counts as unset */ }
    }
  } catch { /* before the table exists */ }
  cache = map;
  cachedAt = Date.now();
  return map;
}

/** { KEY: value } for the keys that are set in CiteXL. Merge over the environment: settings win. */
export async function getPlatformSettings(keys = Object.keys(SETTINGS)) {
  const m = await all();
  return Object.fromEntries(keys.filter((k) => m[k]).map((k) => [k, m[k]]));
}

export async function setPlatformSetting(key, value, userId = null) {
  if (!SETTINGS[key]) throw badRequest(`Unknown setting ${key}.`);
  const v = String(value ?? "").trim();
  if (!v) throw badRequest("A value is required. Use remove to clear a setting.");
  if (v.length > 500) throw badRequest("That value is too long.");
  if (!secretKeyConfigured()) throw badRequest(SECRET_KEY_MESSAGE);
  await query(
    `INSERT INTO platform_settings (key, value_enc, updated_by) VALUES ($1,$2,$3)
     ON CONFLICT (key) DO UPDATE SET value_enc = EXCLUDED.value_enc, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [rowKey(key), encryptSecret(v), /^[0-9a-f-]{36}$/i.test(String(userId || "")) ? userId : null]
  );
  forgetSettings();
}

export async function clearPlatformSetting(key) {
  if (!SETTINGS[key]) throw badRequest(`Unknown setting ${key}.`);
  await query("DELETE FROM platform_settings WHERE key = $1", [rowKey(key)]);
  forgetSettings();
}

/** What the admin page shows: where each value comes from, never the secret itself. */
export async function listPlatformSettings(env = process.env) {
  const m = await all();
  return Object.entries(SETTINGS).map(([key, s]) => {
    const value = m[key] || env[key] || "";
    return { key, label: s.label, help: s.help, secret: s.secret, set: Boolean(value), source: m[key] ? "settings" : env[key] ? "environment" : null, value: !s.secret && value ? value : null, hint: s.secret && value ? `••••${value.slice(-4)}` : null };
  });
}
