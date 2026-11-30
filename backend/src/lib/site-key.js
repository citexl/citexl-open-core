import { one } from "../db/index.js";

/**
 * One website is one project per organisation. "The same website" ignores the protocol, a leading www, upper case and anything after the
 * host (path, query), so example.com, https://www.example.com/ and example.com/pricing are one site. A non-default port stays part of the
 * key (a staging site is a different site). Another organisation can track the same website: the rule is per organisation only.
 *
 * Every way a project can be created (the screen, the audit, the API and MCP) goes through findProjectBySite, and the database refuses a
 * second row with the same key (see schema.teams7.sql).
 */

/** The SQL for the same key, for a column holding the site's url. */
export const SITE_KEY_SQL = (col = "url") => `lower(regexp_replace(regexp_replace(${col}, '^https?://(www\\.)?', '', 'i'), '[/?#].*$', ''))`;

/** The key of a typed address, or null when it is not an address. */
export function siteKeyOf(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    return u.host.toLowerCase().replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

/** The organisation's project for that website (archived ones included), or null. */
export async function findProjectBySite(orgId, input) {
  const key = siteKeyOf(input);
  if (!key || !orgId) return null;
  return one(`SELECT * FROM projects WHERE org_id = $1 AND ${SITE_KEY_SQL("url")} = $2 ORDER BY created_at LIMIT 1`, [orgId, key]);
}

/** True when a unique-violation came from the one-site-per-organisation index (a race between two requests adding the same site). */
export const isSiteConflict = (err) => err?.code === "23505" && /projects_org_site_key/.test(String(err.constraint || err.message || ""));

/**
 * The name a project shows. A name left empty, or typed as an address (https://example.com/, www.example.com, example.com/pricing), becomes
 * the plain host (example.com): no protocol, no www, no slash. A real name ("Techdome", "Acme Ltd") is kept as typed.
 */
export function cleanSiteName(typed, address) {
  const n = String(typed || "").trim();
  const addressLike = n && !/\s/.test(n) && (/^https?:\/\//i.test(n) || /^www\./i.test(n) || n.includes("/"));
  if (n && !addressLike) return n.slice(0, 120);
  return siteKeyOf(addressLike ? n : address) || siteKeyOf(address) || n || "Website";
}
