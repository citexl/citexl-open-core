import * as cheerio from "cheerio";
import { normalizeUrl, hostOf } from "./extract.js";

/**
 * robots.txt and sitemap parsing (pure). collectSitemaps() takes an injected fetchText(url) -> {status, body} so the
 * crawler's fetcher (redirects, timeouts, user agent) is reused and the logic is testable without a network.
 */

export function parseRobots(text) {
  const groups = [];
  const sitemaps = [];
  let current = null;
  let lastWasAgent = false;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (key === "sitemap") {
      if (value) sitemaps.push(value);
    } else if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    } else if ((key === "allow" || key === "disallow") && current) {
      current.rules.push({ type: key, path: value });
    } else if (key === "crawl-delay" && current) {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.crawlDelay = seconds;
    }
    lastWasAgent = false;
  }
  return { groups, sitemaps };
}

const ruleRegex = (path) => new RegExp("^" + path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$"));

/** Group for a user agent: the most specific named group, else "*". */
function groupFor(parsed, userAgent) {
  const ua = String(userAgent || "").toLowerCase();
  const named = parsed.groups.find((g) => g.agents.some((a) => a !== "*" && ua.includes(a)));
  return named || parsed.groups.find((g) => g.agents.includes("*")) || null;
}

/** Longest matching rule wins; Allow wins ties; no rule means allowed. */
export function robotsAllows(parsed, userAgent, pathAndQuery) {
  const group = groupFor(parsed, userAgent);
  if (!group) return true;
  let best = null;
  for (const rule of group.rules) {
    if (!rule.path) continue; // "Disallow:" with no path allows everything
    if (!ruleRegex(rule.path).test(pathAndQuery)) continue;
    if (!best || rule.path.length > best.path.length || (rule.path.length === best.path.length && rule.type === "allow")) best = rule;
  }
  return !best || best.type === "allow";
}

/** Crawl-delay in seconds that applies to this user agent (named group first, then *), or null when none is declared. */
export function crawlDelayFor(parsed, userAgent) {
  const group = groupFor(parsed, userAgent);
  return group && typeof group.crawlDelay === "number" ? group.crawlDelay : null;
}

/** True when User-agent: * has `Disallow: /` and nothing allowing any part of the site. */
export function disallowsAll(parsed) {
  const star = parsed.groups.filter((g) => g.agents.includes("*"));
  return star.some((g) => g.rules.some((r) => r.type === "disallow" && r.path === "/") && !g.rules.some((r) => r.type === "allow" && r.path));
}

/** {kind: 'index'|'urlset'|'unknown', sitemaps: [loc], urls: [{loc, lastmod}]} */
export function parseSitemap(xml) {
  const $ = cheerio.load(String(xml || ""), { xmlMode: true });
  const text = (el, tag) => $(el).children(tag).first().text().trim();
  const sitemaps = $("sitemapindex > sitemap").map((_, el) => text(el, "loc")).get().filter(Boolean);
  const urls = $("urlset > url")
    .map((_, el) => ({ loc: text(el, "loc"), lastmod: text(el, "lastmod") || null }))
    .get()
    .filter((u) => u.loc);
  const kind = $("sitemapindex").length ? "index" : $("urlset").length ? "urlset" : "unknown";
  return { kind, sitemaps, urls };
}

/**
 * Walks sitemap files (index files expand to children), at most `maxFiles` files and `maxUrls` URLs.
 * Returns {files:[{url,status,kind,urls}], entries:[{url, lastmod}]} with same-host, normalised, de-duplicated entries.
 */
export async function collectSitemaps(startUrls, fetchText, { host, maxFiles = 5, maxUrls = 5000 } = {}) {
  const queue = [...new Set(startUrls)];
  const seen = new Set();
  const files = [];
  const entries = new Map();
  while (queue.length && files.length < maxFiles && entries.size < maxUrls) {
    const fileUrl = queue.shift();
    if (seen.has(fileUrl)) continue;
    seen.add(fileUrl);
    const res = await fetchText(fileUrl);
    const parsed = res.status === 200 ? parseSitemap(res.body) : { kind: "unknown", sitemaps: [], urls: [] };
    files.push({ url: fileUrl, status: res.status, kind: parsed.kind, urls: parsed.urls.length });
    for (const child of parsed.sitemaps) {
      const abs = normalizeUrl(child, fileUrl);
      if (abs && !seen.has(abs)) queue.push(abs);
    }
    for (const u of parsed.urls) {
      if (entries.size >= maxUrls) break;
      const abs = normalizeUrl(u.loc, fileUrl);
      if (!abs || (host && hostOf(abs) !== host) || entries.has(abs)) continue;
      entries.set(abs, u.lastmod);
    }
  }
  return { files, entries: [...entries].map(([url, lastmod]) => ({ url, lastmod })) };
}
