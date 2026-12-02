import { query } from "../../db/index.js";
import { hostOf } from "./extract.js";
import { HostGate, withRetry } from "./politeness.js";

/**
 * Capped, polite HEAD checks of links the crawl did not fetch as pages: external links and image files (R5.3).
 * One request per URL (HEAD, with a single GET fallback for servers that refuse HEAD), at most `maxChecks` URLs, a gap between
 * requests to the same host, a short timeout, redirects not followed (a 3xx counts as alive). Everything goes through the
 * injected fetchImpl, so tests never touch a network. Results are stored in link_checks and read by rules/crawl/links.js.
 *
 * class: ok | redirect | broken | blocked | timeout | error | unverifiable
 *   broken        404, 410 and other 4xx/5xx that mean the target is gone or failing
 *   blocked       401, 403, 429, 999 and similar: the site refuses bots, so we cannot say the link is broken
 *   unverifiable  hosts known to refuse every crawler (social networks): never requested
 */

const UNVERIFIABLE_HOSTS = /(^|\.)(linkedin\.com|facebook\.com|fb\.com|instagram\.com|x\.com|twitter\.com|t\.co|tiktok\.com|wa\.me|whatsapp\.com)$/i;
const BLOCKED = new Set([401, 403, 405, 406, 429, 451, 999]);

export function classifyLinkResult({ status, error }) {
  if (status == null) return /timeout/i.test(String(error || "")) ? "timeout" : "error";
  if (status >= 200 && status < 300) return "ok";
  if (status >= 300 && status < 400) return "redirect";
  if (BLOCKED.has(status)) return "blocked";
  return "broken";
}

/** [{url, sources[], count}] of off-host links, most linked first, social hosts excluded, at most `maxUrls`. */
export function collectExternalLinks(pages, { host, maxUrls = 200 } = {}) {
  const found = new Map();
  for (const p of pages) {
    if (p.status < 200 || p.status >= 300) continue;
    for (const url of p.extra?.links?.external || []) {
      const h = hostOf(url);
      if (!h || h.replace(/^www\./, "") === String(host || "").replace(/^www\./, "") || UNVERIFIABLE_HOSTS.test(h)) continue;
      if (!found.has(url)) found.set(url, { url, sources: [], count: 0 });
      const entry = found.get(url);
      entry.count++;
      if (entry.sources.length < 5) entry.sources.push(p.url);
    }
  }
  return [...found.values()].sort((a, b) => b.count - a.count || (a.url < b.url ? -1 : 1)).slice(0, maxUrls);
}

/** Same-host image files, most used first: [{url, sources[], count}]. Weight is measured with the same HEAD pass. */
export function collectImageUrls(pages, { maxUrls = 50 } = {}) {
  const found = new Map();
  for (const p of pages) {
    for (const url of p.extra?.facts?.images?.sources || []) {
      if (!found.has(url)) found.set(url, { url, sources: [], count: 0 });
      const entry = found.get(url);
      entry.count++;
      if (entry.sources.length < 5) entry.sources.push(p.url);
    }
  }
  return [...found.values()].sort((a, b) => b.count - a.count || (a.url < b.url ? -1 : 1)).slice(0, maxUrls);
}

async function probe(fetchImpl, url, method, { timeoutMs, userAgent }) {
  const started = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method, redirect: "manual", signal: ac.signal, headers: { "user-agent": userAgent, accept: "*/*" } });
    try { await res.body?.cancel(); } catch { /* nothing to cancel */ }
    const headers = Object.fromEntries(res.headers.entries());
    return { status: res.status, headers, ms: Date.now() - started, final_url: res.status >= 300 && res.status < 400 ? headers.location || null : null };
  } catch (err) {
    return { status: null, headers: {}, ms: Date.now() - started, error: err.name === "AbortError" ? "timeout" : err.cause?.code || err.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Checks up to `maxChecks` of `items` ([{url, sources, count}]). Returns [{url, status, class, error, bytes, final_url, sources, source_count}].
 * opts: fetchImpl, userAgent, timeoutMs, concurrency, minDelayMs (per host), retries, now, sleep
 */
export async function checkLinks(items, { fetchImpl = fetch, userAgent = "CiteXLBot/1.0", timeoutMs = 8000, concurrency = 4, minDelayMs = 400, retries = 1, maxChecks = 200, sleep, now } = {}) {
  const list = items.slice(0, maxChecks);
  const gate = new HostGate({ minDelayMs, ...(sleep ? { sleep } : {}), ...(now ? { now } : {}) });
  const results = new Array(list.length);
  let cursor = 0;
  const one = async (item) => {
    const host = hostOf(item.url);
    const attempt = async () => {
      await gate.wait(host);
      let r = await probe(fetchImpl, item.url, "HEAD", { timeoutMs, userAgent });
      if ([403, 405, 501].includes(r.status)) {
        await gate.wait(host);
        r = await probe(fetchImpl, item.url, "GET", { timeoutMs, userAgent });
      }
      return r;
    };
    // retry only transport failures and 5xx: a 404 is an answer
    const r = await withRetry(() => attempt(), { retries, ...(sleep ? { sleep } : {}), base: 300, cap: 2000 });
    const bytes = r.headers?.["content-length"] != null && /^\d+$/.test(r.headers["content-length"]) ? Number(r.headers["content-length"]) : null;
    return { url: item.url, status: r.status, class: classifyLinkResult(r), error: r.error || null, bytes, final_url: r.final_url || null, sources: item.sources || [], source_count: item.count || (item.sources || []).length };
  };
  const worker = async () => {
    for (;;) {
      const i = cursor++;
      if (i >= list.length) return;
      results[i] = await one(list[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, list.length || 1)) }, worker));
  return results;
}

export async function saveLinkChecks(projectId, kind, results) {
  for (const r of results) {
    await query(
      `INSERT INTO link_checks (project_id, url, kind, status, final_url, error, class, bytes, sources, source_count, checked_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, now())
       ON CONFLICT (project_id, url) DO UPDATE SET kind = EXCLUDED.kind, status = EXCLUDED.status, final_url = EXCLUDED.final_url,
         error = EXCLUDED.error, class = EXCLUDED.class, bytes = EXCLUDED.bytes, sources = EXCLUDED.sources, source_count = EXCLUDED.source_count, checked_at = now()`,
      [projectId, r.url, kind, r.status, r.final_url, r.error, r.class, r.bytes, JSON.stringify(r.sources || []), r.source_count || 0]
    );
  }
  return results.length;
}

export const loadLinkChecks = (projectId, kind = null) =>
  query(`SELECT url, kind, status, class, error, bytes, final_url, sources, source_count, checked_at FROM link_checks WHERE project_id = $1 ${kind ? "AND kind = $2" : ""} ORDER BY source_count DESC, url`, kind ? [projectId, kind] : [projectId]);
