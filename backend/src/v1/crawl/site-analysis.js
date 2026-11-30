import { isHtmlOk, isNoindex, hostOf } from "./extract.js";
import { hamming } from "./facts.js";

/**
 * Cross-page analysis (R5.3), all pure. Input is rows of the pages table: {url, status, canonical, robots_meta, word_count,
 * content_hash, depth, inbound_internal, extra}. Each function returns plain data with evidence; rules/crawl/* turn it into
 * findings, services/health.js and the coverage report read the same numbers, so every figure has one definition.
 */

const stripSlash = (u) => String(u || "").replace(/\/$/, "");
export const sameUrl = (a, b) => stripSlash(a) === stripSlash(b);
const byUrlMap = (pages) => new Map(pages.map((p) => [p.url, p]));
const isRedirect = (p) => p.status >= 300 && p.status < 400;
const isBroken = (p) => p.status == null || p.status >= 400;
const factsOf = (p) => p.extra?.facts || null;

/** Redirect chains of 2 or more hops, loops, and redirects that end on an error. Intermediate hops are not reported twice. */
export function redirectIssues(pages) {
  const redirects = pages.filter((p) => isRedirect(p) || ["redirect_loop", "too_many_redirects"].includes(p.extra?.redirect_note));
  const targets = new Set(redirects.flatMap((p) => (p.extra?.redirect_chain || []).slice(1).map((h) => h.url)));
  const byUrl = byUrlMap(pages);
  const out = { chains: [], loops: [], to_error: [] };
  for (const p of redirects) {
    const chain = p.extra?.redirect_chain || [];
    const note = p.extra?.redirect_note;
    // a loop is recorded on the last hop it reached, so it is looked for before intermediate hops are skipped
    if (note === "redirect_loop" || note === "too_many_redirects") {
      out.loops.push({ url: p.url, note, chain: chain.map((h) => h.url).slice(0, 8), final_url: p.extra?.final_url || null });
      continue;
    }
    if (targets.has(p.url)) continue; // an intermediate hop of a chain reported from its first URL
    if (chain.length >= 2) out.chains.push({ url: p.url, hops: chain.length, statuses: chain.map((h) => h.status), final_url: p.extra?.final_url || null, chain: chain.map((h) => h.url).slice(0, 8) });
    const final = p.extra?.final_url ? byUrl.get(p.extra.final_url) : null;
    if (final && isBroken(final)) out.to_error.push({ url: p.url, final_url: final.url, final_status: final.status });
  }
  return out;
}

/** Canonical problems per page: conflicts with the target page's own state, chains, duplicates of the tag, and sitemap mismatches. */
export function canonicalIssues(pages) {
  const byUrl = byUrlMap(pages);
  const issues = [];
  for (const p of pages.filter(isHtmlOk)) {
    const facts = factsOf(p);
    const canonical = p.canonical;
    if (facts?.canonical?.count > 1) issues.push({ url: p.url, check: "multiple_canonicals", evidence: { count: facts.canonical.count, hrefs: facts.canonical.hrefs } });
    if (facts?.canonical?.in_body) issues.push({ url: p.url, check: "canonical_in_body", evidence: { hrefs: facts.canonical.hrefs } });
    if (!canonical) continue;
    const self = sameUrl(canonical, p.url);
    if (!self && hostOf(canonical) !== hostOf(p.url)) issues.push({ url: p.url, check: "canonical_other_domain", evidence: { canonical, host: hostOf(canonical) } });
    if (self) continue;
    const target = byUrl.get(canonical);
    if (target) {
      if (isBroken(target)) issues.push({ url: p.url, check: "canonical_to_error", evidence: { canonical, target_status: target.status } });
      else if (isRedirect(target)) issues.push({ url: p.url, check: "canonical_to_redirect", evidence: { canonical, target_status: target.status, redirects_to: target.extra?.final_url || null } });
      else if (isHtmlOk(target) && isNoindex(target)) issues.push({ url: p.url, check: "canonical_to_noindex", evidence: { canonical } });
      else if (isHtmlOk(target) && target.canonical && !sameUrl(target.canonical, target.url) && !sameUrl(target.canonical, p.url)) {
        issues.push({ url: p.url, check: "canonical_chain", evidence: { canonical, target_canonical: target.canonical } });
      }
    }
    if (p.extra?.in_sitemap) issues.push({ url: p.url, check: "noncanonical_in_sitemap", evidence: { canonical, in_sitemap: true } });
  }
  return issues;
}

/** hreflang: invalid codes, duplicates, missing self reference, missing return links, targets that are broken or noindex. */
export function hreflangIssues(pages) {
  const byUrl = byUrlMap(pages);
  const issues = [];
  let unverified = 0;
  for (const p of pages.filter(isHtmlOk)) {
    const h = factsOf(p)?.hreflang;
    if (!h || h.entries.length === 0) continue;
    if (h.invalid.length) issues.push({ url: p.url, check: "hreflang_invalid_code", evidence: { invalid: h.invalid } });
    if (h.duplicates.length) issues.push({ url: p.url, check: "hreflang_duplicate", evidence: { languages: h.duplicates } });
    if (!h.self_ref) issues.push({ url: p.url, check: "hreflang_missing_self", evidence: { entries: h.entries.length } });
    for (const e of h.entries) {
      if (!e.href || sameUrl(e.href, p.url)) continue;
      const target = byUrl.get(e.href);
      if (!target) {
        unverified++;
        continue;
      }
      if (isBroken(target) || isRedirect(target)) {
        issues.push({ url: p.url, check: "hreflang_target_error", evidence: { lang: e.lang, target: e.href, target_status: target.status } });
        continue;
      }
      if (isNoindex(target)) issues.push({ url: p.url, check: "hreflang_target_noindex", evidence: { lang: e.lang, target: e.href } });
      const back = factsOf(target)?.hreflang?.entries || [];
      if (isHtmlOk(target) && factsOf(target) && !back.some((b) => b.href && sameUrl(b.href, p.url))) {
        issues.push({ url: p.url, check: "hreflang_no_return", evidence: { lang: e.lang, target: e.href } });
      }
    }
  }
  return { issues, unverified };
}

/** rel prev/next pointing at pages that were crawled and are broken. Targets not crawled are counted, not guessed. */
export function paginationIssues(pages) {
  const byUrl = byUrlMap(pages);
  const issues = [];
  let unverified = 0;
  for (const p of pages.filter(isHtmlOk)) {
    const pg = factsOf(p)?.pagination;
    if (!pg) continue;
    for (const [dir, href] of [["prev", pg.prev], ["next", pg.next]]) {
      if (!href) continue;
      const target = byUrl.get(href);
      if (!target) unverified++;
      else if (isBroken(target) || isRedirect(target)) issues.push({ url: p.url, check: `pagination_${dir}_broken`, evidence: { direction: dir, target: href, target_status: target.status } });
    }
  }
  return { issues, unverified };
}

/** Internal links whose target was crawled and is broken (4xx, 5xx or a fetch error), grouped by target. */
export function brokenInternalLinks(pages) {
  const byUrl = byUrlMap(pages);
  const found = new Map();
  for (const p of pages.filter(isHtmlOk)) {
    for (const to of p.extra?.links?.internal || []) {
      const target = byUrl.get(to);
      if (!target || !isBroken(target)) continue;
      if (!found.has(to)) found.set(to, { target: to, status: target.status, error: target.extra?.error || null, sources: [] });
      found.get(to).sources.push(p.url);
    }
  }
  return [...found.values()].map((f) => ({ ...f, source_count: f.sources.length, sources: f.sources.slice(0, 10) })).sort((a, b) => b.source_count - a.source_count);
}

const hashOf = (p) => factsOf(p)?.main_hash || p.content_hash || null;
const canonicalised = (p) => p.canonical && !sameUrl(p.canonical, p.url);

/** Groups of pages with identical main text. Pages that canonicalise elsewhere or are noindex are already handled and skipped. */
export function duplicateGroups(pages, { minWords = 50 } = {}) {
  const groups = new Map();
  for (const p of pages.filter(isHtmlOk)) {
    if (canonicalised(p) || isNoindex(p) || (p.word_count || 0) < minWords) continue;
    const key = hashOf(p);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  return [...groups.values()].filter((g) => g.length > 1).map((g) => ({ urls: g.map((p) => p.url).sort(), words: g[0].word_count || null }));
}

/**
 * Near-duplicates by simhash. A 64-bit hash split in four 16-bit bands: two hashes within 3 bits must share a whole band
 * (pigeonhole), so only pages sharing a band are compared. Groups are connected components of pairs within `maxDistance`.
 */
export function nearDuplicateGroups(pages, { maxDistance = 3, minWords = 80, maxBucket = 60 } = {}) {
  const eligible = pages.filter((p) => isHtmlOk(p) && !canonicalised(p) && !isNoindex(p) && (p.word_count || 0) >= minWords && factsOf(p)?.simhash);
  const buckets = new Map();
  for (const p of eligible) {
    const sig = factsOf(p).simhash;
    for (let band = 0; band < 4; band++) {
      const key = `${band}:${sig.slice(band * 4, band * 4 + 4)}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(p);
    }
  }
  const parent = new Map(eligible.map((p) => [p.url, p.url]));
  const find = (x) => {
    while (parent.get(x) !== x) {
      parent.set(x, parent.get(parent.get(x)));
      x = parent.get(x);
    }
    return x;
  };
  const seen = new Set();
  const distances = new Map(); // root-agnostic: url -> max distance seen with any partner
  let compared = 0;
  for (const list of buckets.values()) {
    if (list.length < 2 || list.length > maxBucket) continue;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i], b = list[j];
        const key = a.url < b.url ? `${a.url}|${b.url}` : `${b.url}|${a.url}`;
        if (seen.has(key)) continue;
        seen.add(key);
        compared++;
        const d = hamming(factsOf(a).simhash, factsOf(b).simhash);
        if (d > maxDistance) continue;
        parent.set(find(a.url), find(b.url));
        distances.set(a.url, Math.max(distances.get(a.url) || 0, d));
        distances.set(b.url, Math.max(distances.get(b.url) || 0, d));
      }
    }
  }
  const comps = new Map();
  for (const p of eligible) {
    if (!distances.has(p.url)) continue;
    const root = find(p.url);
    if (!comps.has(root)) comps.set(root, []);
    comps.get(root).push(p.url);
  }
  const exact = new Set(duplicateGroups(pages).flatMap((g) => g.urls));
  const groups = [...comps.values()]
    .filter((urls) => urls.length > 1 && !urls.every((u) => exact.has(u)))
    .map((urls) => ({ urls: urls.sort(), max_distance: Math.max(...urls.map((u) => distances.get(u) || 0)) }));
  return { groups, compared };
}

/** Pages listed in the sitemap that no crawled page links to. */
export function sitemapOrphans(pages) {
  return pages.filter((p) => isHtmlOk(p) && p.extra?.in_sitemap === true && p.depth !== 0 && (p.inbound_internal || 0) === 0).map((p) => p.url);
}

/** Pages the crawl reached that the sitemap does not list (indexable HTML only). Empty when no sitemap was read, because there is nothing to compare with. */
export function crawledNotInSitemap(pages) {
  if (!pages.some((p) => p.extra?.in_sitemap === true)) return [];
  return pages.filter((p) => isHtmlOk(p) && p.extra?.in_sitemap === false && !isNoindex(p)).map((p) => p.url);
}

/** Per-page weight outliers: big HTML, slow response. */
export function weightOutliers(pages, { maxHtmlBytes = 1_000_000, slowMs = 2000, verySlowMs = 5000 } = {}) {
  const heavy = [], slow = [];
  for (const p of pages.filter(isHtmlOk)) {
    const w = factsOf(p)?.weight;
    const ms = w?.response_ms ?? p.extra?.response_ms ?? null;
    if (w?.html_bytes > maxHtmlBytes) heavy.push({ url: p.url, html_bytes: w.html_bytes });
    if (ms != null && ms > slowMs) slow.push({ url: p.url, response_ms: ms, very_slow: ms > verySlowMs });
  }
  return { heavy, slow };
}

/** Click depth distribution and the orphan count from the stored link graph columns. */
export function depthDistribution(pages) {
  const dist = {};
  let unreachable = 0;
  for (const p of pages.filter(isHtmlOk)) {
    if (p.depth == null) unreachable++;
    else dist[p.depth] = (dist[p.depth] || 0) + 1;
  }
  return { by_depth: dist, unreachable, orphans: pages.filter((p) => isHtmlOk(p) && p.depth !== 0 && (p.inbound_internal || 0) === 0).length };
}

/** Security headers of the homepage (or the shallowest HTML page), and the share of pages missing each header. */
export function securityHeaderReport(pages) {
  const html = pages.filter((p) => isHtmlOk(p) && factsOf(p)?.security_headers);
  if (html.length === 0) return null;
  const home = html.find((p) => p.depth === 0) || [...html].sort((a, b) => (a.depth ?? 99) - (b.depth ?? 99))[0];
  const checks = ["hsts", "csp", "frame_protection", "nosniff", "referrer_policy", "permissions_policy"];
  const missing_share = Object.fromEntries(checks.map((c) => [c, Math.round((html.filter((p) => !factsOf(p).security_headers[c]).length / html.length) * 1000) / 1000]));
  return { sample_url: home.url, home: factsOf(home).security_headers, missing_share, pages: html.length, https: String(home.url).startsWith("https:") };
}

/** Pages with mixed content, split into active (script, css, iframe) and passive (images, media). */
export function mixedContentPages(pages) {
  const out = [];
  for (const p of pages.filter(isHtmlOk)) {
    const m = factsOf(p)?.mixed_content;
    if (m && m.total > 0) out.push({ url: p.url, active: m.active, passive: m.passive, total: m.total });
  }
  return out;
}

/** Image facts rolled up per page: only pages with at least one image lacking alt text. */
export function imageAltIssues(pages) {
  const out = [];
  for (const p of pages.filter(isHtmlOk)) {
    const im = factsOf(p)?.images;
    if (im && im.missing_alt > 0) out.push({ url: p.url, total: im.total, missing_alt: im.missing_alt, sample: im.missing_alt_sample });
  }
  return out;
}
