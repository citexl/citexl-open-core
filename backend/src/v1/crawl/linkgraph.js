import { isHtmlOk } from "./extract.js";

/**
 * Internal link graph (pure). Input rows are pages: {url, status, extra:{links:{internal}, final_url}}.
 *  - depth: fewest clicks from the homepage. A redirect is not a click, so redirect edges cost 0.
 *  - inbound: distinct crawled pages linking to the URL. Links to a redirecting URL also count for its final target.
 *  - outbound: distinct internal URLs the page links to (self-links excluded).
 * A page the walk never reaches has depth null (an orphan if it also has no inbound links).
 */

const isRedirect = (p) => p.status >= 300 && p.status < 400;

export function buildLinkGraph(pages, homeUrl) {
  const byUrl = new Map(pages.map((p) => [p.url, p]));
  const edges = new Map(); // url -> [{to, cost}]
  const rawInbound = new Map();
  const outbound = new Map();

  for (const p of pages) {
    const out = [];
    if (isRedirect(p) && p.extra?.final_url && p.extra.final_url !== p.url) out.push({ to: p.extra.final_url, cost: 0 });
    if (p.status >= 200 && p.status < 300) {
      const targets = [...new Set((p.extra?.links?.internal || []).filter((t) => t !== p.url))];
      outbound.set(p.url, targets.length);
      for (const to of targets) {
        out.push({ to, cost: 1 });
        if (!rawInbound.has(to)) rawInbound.set(to, new Set());
        rawInbound.get(to).add(p.url);
      }
    }
    edges.set(p.url, out);
  }

  const inbound = new Map();
  for (const p of pages) inbound.set(p.url, new Set(rawInbound.get(p.url) || []));
  for (const p of pages) {
    const final = p.extra?.final_url;
    if (isRedirect(p) && final && final !== p.url && inbound.has(final)) {
      for (const src of rawInbound.get(p.url) || []) if (src !== final) inbound.get(final).add(src);
    }
  }

  const depth = new Map();
  if (homeUrl && byUrl.has(homeUrl)) {
    depth.set(homeUrl, 0);
    let current = [homeUrl];
    let d = 0;
    while (current.length) {
      const next = [];
      for (let i = 0; i < current.length; i++) {
        for (const { to, cost } of edges.get(current[i]) || []) {
          if (depth.has(to) || !byUrl.has(to)) continue;
          depth.set(to, d + cost);
          (cost === 0 ? current : next).push(to);
        }
      }
      current = next;
      d += 1;
    }
  }

  const result = new Map();
  for (const p of pages) {
    result.set(p.url, { depth: depth.has(p.url) ? depth.get(p.url) : null, inbound: inbound.get(p.url).size, outbound: outbound.get(p.url) ?? 0 });
  }
  return result;
}

/** Summary for GET /projects/:id/links/internal, from stored columns: {summary, pages, orphan_urls}. */
export function summarizeLinks(rows) {
  const content = rows.filter(isHtmlOk).map((p) => ({
    url: p.url,
    depth: p.depth,
    inbound: p.inbound_internal ?? 0,
    outbound: new Set((p.extra?.links?.internal || []).filter((t) => t !== p.url)).size,
  }));
  const depths = content.map((p) => p.depth).filter((d) => d != null);
  const orphans = content.filter((p) => p.inbound === 0 && p.depth !== 0);
  return {
    summary: {
      pages: content.length,
      max_depth: depths.length ? Math.max(...depths) : null,
      avg_depth: depths.length ? Math.round((depths.reduce((a, b) => a + b, 0) / depths.length) * 100) / 100 : null,
      orphans: orphans.length,
      no_outbound: content.filter((p) => p.outbound === 0).length,
    },
    pages: content,
    orphan_urls: orphans.map((p) => p.url),
  };
}
