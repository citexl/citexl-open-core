import { query, one } from "../../db/index.js";
import { snapshotEntity } from "../core/versions.js";
import { badRequest } from "../core/errors.js";
import { extractPage, normalizeUrl, foldFilterUrl, hostOf, pathOf, isCrawlableUrl } from "./extract.js";
import { parseRobots, robotsAllows, collectSitemaps } from "./sitemap.js";
import { buildLinkGraph } from "./linkgraph.js";
import { computePageFacts } from "./facts.js";
import { maybeRender, renderMode } from "./render.js";
import { registerRendererFromEnv } from "./render-http.js";

/**
 * The crawler. Fetches robots.txt, sitemaps and llms.txt, walks the site breadth-first from the homepage plus sitemap URLs
 * (same host only), follows redirects by hand so the chain is recorded, fills every pages column, upserts by (project, url),
 * snapshots each page into entity_versions, and writes one crawl_runs row. Page rows are never deleted.
 * All network access goes through an injectable fetch (opts.fetchImpl), so tests and callers control it.
 */

export const DEFAULTS = { sampledMax: 60, fullMax: 500, concurrency: 4, timeoutMs: 15000, userAgent: "CiteXLBot/1.0", timeBudgetMs: 120000, delayMs: 25, maxHops: 5, maxBytes: 2_000_000 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const defined = (o) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v !== undefined));

export function startUrlOf(project, override) {
  const raw = String(override || project.url || project.domain || "").trim();
  if (!raw) throw badRequest("Project has no URL to crawl.");
  const norm = normalizeUrl(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (!norm) throw badRequest(`Not a crawlable URL: ${raw}`);
  return norm;
}

/** example.com and www.example.com are the same site: a redirect between them is followed, not treated as leaving the site. */
export const bareHost = (h) => String(h || "").toLowerCase().replace(/^www\./, "");
export const sameSite = (a, b) => {
  const x = hostOf(a) ?? String(a || "").toLowerCase();
  const y = hostOf(b) ?? String(b || "").toLowerCase();
  return Boolean(x && y) && bareHost(x) === bareHost(y);
};

/** The crawl cannot start because the site cannot be read. `code` is stable for the app; `message` is written for the person who owns the site. */
export class CrawlProblem extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = "CrawlProblem";
    this.code = code;
    this.detail = detail;
  }
}

/**
 * Fetches the start URL first, following redirects between the apex and www host (and http to https), and returns the address the site
 * really serves. The crawl then runs on that address: robots.txt, the sitemap and the page walk all use it. Throws a CrawlProblem when the
 * start page cannot be read: unreachable, refused, an HTTP error, a redirect loop, or a redirect to a different website.
 */
export async function resolveStart(fetcher, start) {
  const got = await fetcher.get(start, { allow: (u) => sameSite(u, start) });
  const origin = (u) => { try { return new URL(u).origin; } catch { return u; } };
  if (!got.final) {
    if (got.note === "redirect_off_host") {
      const to = origin(got.finalUrl);
      throw new CrawlProblem("redirects_elsewhere", `${start} redirects to ${to}, which is a different website. Change the project address to ${to} and run the audit again.`, { from: start, to: got.finalUrl });
    }
    if (got.note === "too_many_redirects") throw new CrawlProblem("redirect_loop", `${start} redirects too many times without reaching a page. Check the redirect rules on the site.`, { from: start });
    throw new CrawlProblem("bad_redirect", `${start} redirects to an address we cannot read. Check the redirect rules on the site.`, { from: start });
  }
  const { status, error } = got.final;
  if (status == null) throw new CrawlProblem("unreachable", `We could not connect to ${origin(got.finalUrl)}${error ? ` (${error})` : ""}. Check the address and that the site is online, then run the audit again.`, { url: got.finalUrl, error: error || null });
  if (status >= 200 && status < 300) return { start: got.finalUrl, redirected: got.hops.length > 0, hops: got.hops.map((h) => ({ url: h.url, status: h.status, location: h.location })) };
  if (status === 401 || status === 403 || status === 429) throw new CrawlProblem("blocked", `${origin(got.finalUrl)} refused our crawler (HTTP ${status}). Allow the CiteXLBot user agent in your firewall or bot protection, then run the audit again.`, { url: got.finalUrl, status });
  throw new CrawlProblem("http_error", `${got.finalUrl} answered HTTP ${status}, so there is no page to read. Fix the address or the page and run the audit again.`, { url: got.finalUrl, status });
}

/** fetch with manual redirects (max hops), a timeout, and the crawler's user agent. Never throws. */
export function makeFetcher({ fetchImpl = fetch, timeoutMs, userAgent, maxHops, maxBytes, render = null }) {
  async function once(url) {
    const started = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, {
        redirect: "manual",
        signal: ac.signal,
        headers: { "user-agent": userAgent, accept: "text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5" },
      });
      const headers = Object.fromEntries(res.headers.entries());
      let body = "";
      if (res.status >= 300 && res.status < 400) {
        try { await res.body?.cancel(); } catch { /* body already consumed */ }
      } else {
        body = (await res.text()).slice(0, maxBytes);
      }
      return { status: res.status, headers, body, ms: Date.now() - started };
    } catch (err) {
      return { status: null, headers: {}, body: "", ms: Date.now() - started, error: err.name === "AbortError" ? "timeout" : err.cause?.code || err.message };
    } finally {
      clearTimeout(timer);
    }
  }

  /** {hops:[{url,status,location,headers,ms}], final: {url,...response}|null, finalUrl, note} */
  async function get(url, { allow = () => true } = {}) {
    const hops = [];
    let current = url;
    for (;;) {
      const r = await once(current);
      const location = r.status >= 300 && r.status < 400 ? r.headers.location : null;
      if (!location) return { hops, final: { url: current, ...r }, finalUrl: current, note: null };
      const next = normalizeUrl(location, current);
      hops.push({ url: current, status: r.status, location: next || location, headers: r.headers, ms: r.ms });
      if (!next) return { hops, final: null, finalUrl: location, note: "bad_redirect_target" };
      if (!allow(next)) return { hops, final: null, finalUrl: next, note: "redirect_off_host" };
      if (hops.length >= maxHops) return { hops, final: null, finalUrl: next, note: "too_many_redirects" };
      current = next;
    }
  }
  // Rendering is opt-in (CRAWL_RENDER) and needs a renderer (RENDER_URL). `render` can be passed in tests.
  const mode = render?.mode ?? renderMode();
  if (mode !== "off") registerRendererFromEnv();
  return { get, userAgent, timeoutMs, render: mode === "off" ? null : { mode, budget: { used: 0 }, renderer: render?.renderer, timeoutMs: render?.timeoutMs } };
}

/** One fetch sequence as page records: a row per redirect hop, plus the final response. */
export async function fetchRecords(fetcher, url, host) {
  const got = await fetcher.get(url, { allow: (u) => bareHost(hostOf(u)) === bareHost(host) });
  const records = got.hops.map((hop, i) => ({
    url: hop.url,
    status: hop.status,
    headers: hop.headers,
    body: "",
    ms: hop.ms,
    redirect_chain: got.hops.slice(i).map(({ url: from, status, location }) => ({ url: from, status, location })),
    final_url: got.finalUrl,
    note: i === got.hops.length - 1 ? got.note : null,
  }));
  if (got.final) {
    const rec = { ...got.final, redirect_chain: [], final_url: got.final.url, note: null };
    if (fetcher.render && rec.status >= 200 && rec.status < 300 && rec.body && /html/i.test(rec.headers?.["content-type"] || "")) {
      try {
        const suspect = Boolean(computePageFacts({ html: rec.body, url: rec.url, headers: rec.headers, ms: rec.ms ?? null })?.js_dependent?.suspect);
        const out = await maybeRender({ url: rec.url, html: rec.body, suspect, mode: fetcher.render.mode, budget: fetcher.render.budget, renderer: fetcher.render.renderer || undefined, timeoutMs: fetcher.render.timeoutMs || fetcher.timeoutMs || 20000, userAgent: fetcher.userAgent });
        if (suspect) rec.render = { mode: fetcher.render.mode, rendered: out.rendered, ...(out.reason ? { reason: out.reason } : {}), ...(out.ms != null ? { ms: out.ms } : {}), raw_words: rec.body.replace(/<[^>]+>/g, " ").split(/\s+/).filter(Boolean).length };
        if (out.rendered) rec.body = out.html;
      } catch { /* rendering is best effort: the raw HTML stays */ }
    }
    records.push(rec);
  }
  return records;
}

function buildRow(rec, sitemap) {
  const headers = rec.headers || {};
  const contentType = headers["content-type"] || null;
  const headerExtra = { etag: headers.etag || null, last_modified: headers["last-modified"] || null, x_robots_tag: headers["x-robots-tag"] || null, content_type: contentType };
  const extra = { final_url: rec.final_url, redirect_chain: rec.redirect_chain, headers: headerExtra, response_ms: rec.ms ?? null };
  if (rec.error) extra.error = rec.error;
  if (rec.note) extra.redirect_note = rec.note;
  if (rec.render) extra.render = rec.render;
  let columns = {};
  const looksHtml = rec.body && (/html/i.test(contentType || "") || (!contentType && /^\s*</.test(rec.body)));
  if (looksHtml) {
    try {
      const parsed = extractPage({ html: rec.body, url: rec.url, headers });
      columns = parsed.columns;
      Object.assign(extra, parsed.extra);
      /* Richer page facts (redirect-independent): weight, canonical, hreflang, images, security headers, simhash. Never fails a page. */
      try { extra.facts = computePageFacts({ html: rec.body, url: rec.url, headers, ms: rec.ms ?? null }); } catch { /* facts are optional */ }
    } catch (err) {
      extra.extract_error = err.message;
      extra.is_html = false;
    }
  } else if (rec.status >= 200 && rec.status < 300) {
    extra.is_html = false;
  }
  if (sitemap) {
    extra.in_sitemap = sitemap.has(rec.url);
    extra.sitemap_lastmod = sitemap.get(rec.url) ?? null;
  }
  return { columns, extra };
}

/** Upserts one page and snapshots it. A recrawl (no sitemap map) keeps the sitemap facts of the last full crawl. */
export async function savePage({ project, rec, sitemap }) {
  const { columns, extra } = buildRow(rec, sitemap);
  if (!sitemap) {
    const prev = await one("SELECT extra FROM pages WHERE project_id = $1 AND url = $2", [project.id, rec.url]);
    if (prev?.extra) {
      extra.in_sitemap = prev.extra.in_sitemap ?? false;
      extra.sitemap_lastmod = prev.extra.sitemap_lastmod ?? null;
    }
  }
  const row = await one(
    `INSERT INTO pages (project_id, url, status, canonical, robots_meta, title, meta_description, h1_count, heading_outline, schema_types,
                        word_count, content_hash, date_modified, extra, last_crawled)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14, now())
     ON CONFLICT (project_id, url) DO UPDATE SET
       status = EXCLUDED.status, canonical = EXCLUDED.canonical, robots_meta = EXCLUDED.robots_meta, title = EXCLUDED.title,
       meta_description = EXCLUDED.meta_description, h1_count = EXCLUDED.h1_count, heading_outline = EXCLUDED.heading_outline,
       schema_types = EXCLUDED.schema_types, word_count = EXCLUDED.word_count, content_hash = EXCLUDED.content_hash,
       date_modified = EXCLUDED.date_modified, extra = EXCLUDED.extra, last_crawled = now()
     RETURNING *`,
    [
      project.id, rec.url, rec.status ?? null, columns.canonical ?? null, columns.robots_meta ?? null, columns.title ?? null,
      columns.meta_description ?? null, columns.h1_count ?? null, JSON.stringify(columns.heading_outline || []), columns.schema_types || [],
      columns.word_count ?? null, columns.content_hash ?? null, columns.date_modified ?? null, JSON.stringify(extra),
    ]
  );
  const snapshot = await snapshotEntity({
    entityType: "page",
    entityId: row.id,
    projectId: project.id,
    source: "crawl",
    snapshot: {
      status: row.status,
      title: row.title,
      meta_description: row.meta_description,
      canonical: row.canonical,
      robots_meta: row.robots_meta,
      h1_count: row.h1_count,
      heading_outline: row.heading_outline,
      schema_types: row.schema_types,
      word_count: row.word_count,
      content_hash: row.content_hash,
      date_modified: row.date_modified ? new Date(row.date_modified).toISOString() : null,
    },
  });
  return { page: row, snapshot };
}

/** Recomputes depth and inbound_internal from stored links. `since` limits it to pages crawled in this run. */
export async function refreshLinkGraph(projectId, { homeUrl, since = null } = {}) {
  const params = [projectId];
  let where = "project_id = $1";
  if (since) {
    params.push(since);
    where += ` AND last_crawled >= $${params.length}`;
  }
  const rows = await query(`SELECT id, url, status, extra FROM pages WHERE ${where}`, params);
  const graph = buildLinkGraph(rows, homeUrl);
  const ids = rows.map((r) => r.id);
  await query(
    `UPDATE pages p SET depth = v.depth, inbound_internal = v.inbound
       FROM unnest($1::uuid[], $2::int[], $3::int[]) AS v(id, depth, inbound) WHERE p.id = v.id`,
    [ids, rows.map((r) => graph.get(r.url).depth), rows.map((r) => graph.get(r.url).inbound)]
  );
  return graph;
}

async function homeUrlFor(project) {
  const run = await one("SELECT site FROM crawl_runs WHERE project_id = $1 AND status = 'done' ORDER BY started_at DESC LIMIT 1", [project.id]);
  return run?.site?.homepage_url || startUrlOf(project);
}

export async function scanSite(fetcher, start, host, cfg) {
  const origin = new URL(start).origin;
  const sameHost = (u) => bareHost(hostOf(u)) === bareHost(host);
  const getText = async (u) => {
    const g = await fetcher.get(u, { allow: sameHost });
    return { status: g.final?.status ?? 0, body: g.final?.body || "", headers: g.final?.headers || {} };
  };
  const robots = await getText(`${origin}/robots.txt`);
  const robotsText = robots.status === 200 ? robots.body : null;
  const parsedRobots = parseRobots(robotsText || "");
  const startUrls = [...parsedRobots.sitemaps.map((s) => normalizeUrl(s, origin)).filter(Boolean), `${origin}/sitemap.xml`];
  const sitemaps = await collectSitemaps(startUrls, getText, { host, maxFiles: 5, maxUrls: 5000 });
  const llms = await getText(`${origin}/llms.txt`);
  return {
    parsedRobots,
    sitemapEntries: sitemaps.entries,
    site: {
      homepage_url: start,
      robots_txt: robotsText ? robotsText.slice(0, 100000) : null,
      robots_status: robots.status || null,
      sitemap_urls: sitemaps.entries.slice(0, 2000).map((e) => e.url),
      sitemap_lastmods: Object.fromEntries(sitemaps.entries.slice(0, 2000).filter((e) => e.lastmod).map((e) => [e.url, e.lastmod])),
      sitemap_url_total: sitemaps.entries.length,
      sitemaps_found: sitemaps.files.filter((f) => f.status === 200 && f.kind !== "unknown").length,
      sitemap_files: sitemaps.files,
      llms_txt: { present: llms.status === 200 && llms.body.trim().length > 0, status: llms.status || null, bytes: llms.status === 200 ? Buffer.byteLength(llms.body) : 0 },
      homepage_headers: {},
    },
  };
}

/**
 * Full or sampled crawl of a project. Returns {crawl_run_id, pages, stats, site}.
 * opts: mode, maxPages, url, jobId, concurrency, timeoutMs, userAgent, fetchImpl, timeBudgetMs, delayMs, log
 */
export async function crawlProject({ project, mode = "sampled", maxPages, url, jobId = null, log, ...rest }) {
  const cfg = { ...DEFAULTS, ...defined(rest) };
  let start = startUrlOf(project, url);
  let host = hostOf(start);
  const cap = Math.max(1, Number(maxPages) || (mode === "full" ? cfg.fullMax : cfg.sampledMax));
  const run = await one("INSERT INTO crawl_runs (project_id, job_id, mode, status) VALUES ($1,$2,$3,'running') RETURNING *", [project.id, jobId, mode]);
  const t0 = Date.now();
  const fetcher = makeFetcher(cfg);

  try {
    // The address the site really serves (apex to www, http to https) is where robots.txt, the sitemap and the page walk happen.
    const resolved = await resolveStart(fetcher, start);
    start = resolved.start;
    host = hostOf(start);
    const { parsedRobots, sitemapEntries, site } = await scanSite(fetcher, start, host, cfg);
    const sitemap = new Map(sitemapEntries.map((e) => [e.url, e.lastmod]));
    const deadline = t0 + cfg.timeBudgetMs;
    const queue = [start];
    const seen = new Set([start]);
    const saved = new Set();
    const blocked = [];
    let startFinal = null;
    const statusCounts = {};
    const stats = { redirects: 0, fetch_errors: 0, blocked_by_robots: 0, folded_filter_urls: 0, capped: false, stopped_reason: "complete" };
    const scopeCfg = project.settings?.crawl_scope || {};
    const foldEnabled = scopeCfg.fold_filters !== false;
    const foldOpts = { enabled: foldEnabled, extraParams: scopeCfg.ignore_params || [], keepParams: scopeCfg.keep_params || [] };

    const enqueue = (raw) => {
      const { url: u, folded } = foldFilterUrl(raw, foldOpts);
      if (folded) stats.folded_filter_urls++;
      if (!u || seen.has(u) || !isCrawlableUrl(u)) return;
      if (seen.size >= cap) {
        stats.capped = true;
        return;
      }
      seen.add(u);
      queue.push(u);
    };
    for (const e of sitemapEntries) enqueue(e.url);

    const handle = async (target) => {
      if (target !== start && !robotsAllows(parsedRobots, cfg.userAgent, pathOf(target))) {
        stats.blocked_by_robots++;
        if (blocked.length < 50) blocked.push(target);
        return;
      }
      for (const rec of await fetchRecords(fetcher, target, host)) {
        seen.add(rec.url);
        if (rec.url === start) startFinal = rec.final_url;
        if (startFinal && rec.url === startFinal && rec.status >= 200 && rec.status < 300) site.homepage_headers = rec.headers;
        if (saved.has(rec.url)) continue;
        saved.add(rec.url);
        const key = rec.status == null ? "error" : String(rec.status);
        statusCounts[key] = (statusCounts[key] || 0) + 1;
        if (rec.status >= 300 && rec.status < 400) stats.redirects++;
        if (rec.error) stats.fetch_errors++;
        const { page } = await savePage({ project, rec, sitemap });
        if (page.status >= 200 && page.status < 300) for (const link of page.extra?.links?.internal || []) enqueue(link);
        // Progress for a caller that shows it (the audit screen): pages saved so far and how many are known so far, capped.
        if (typeof cfg.onProgress === "function") {
          try { await cfg.onProgress({ done: saved.size, total: Math.min(cap, seen.size), last_url: rec.url }); } catch { /* progress never fails a crawl */ }
        }
      }
    };

    let active = 0;
    const worker = async () => {
      for (;;) {
        if (Date.now() > deadline) {
          stats.stopped_reason = "time_budget";
          return;
        }
        const next = queue.shift();
        if (!next) {
          if (active === 0) return;
          await sleep(5);
          continue;
        }
        active++;
        try {
          await handle(next);
        } catch (err) {
          stats.fetch_errors++;
          log?.warn(`crawl of ${next} failed: ${err.message}`, { url: next });
        } finally {
          active--;
        }
        if (cfg.delayMs) await sleep(cfg.delayMs);
      }
    };
    await Promise.all(Array.from({ length: cfg.concurrency }, worker));
    if (stats.stopped_reason === "complete" && stats.capped) stats.stopped_reason = "max_pages";

    await refreshLinkGraph(project.id, { homeUrl: start, since: run.started_at });
    const finalStats = { ...stats, status_counts: statusCounts, max_pages: cap, duration_ms: Date.now() - t0, sitemap_urls_total: site.sitemap_url_total, queued_unfetched: queue.length };
    site.robots_blocked = blocked;
    await query("UPDATE crawl_runs SET status = 'done', pages_crawled = $2, stats = $3, site = $4, finished_at = now() WHERE id = $1", [run.id, saved.size, JSON.stringify(finalStats), JSON.stringify(site)]);
    log?.info(`crawl finished: ${saved.size} pages`, { crawl_run_id: run.id, ...finalStats });
    return { crawl_run_id: run.id, pages: saved.size, stats: finalStats, site };
  } catch (err) {
    await failCrawlRun(run.id, err);
    throw err;
  }
}

/** Marks a crawl run failed. A CrawlProblem keeps its stable code and detail so the app can show what to do about it. */
export async function failCrawlRun(runId, err) {
  const site = err instanceof CrawlProblem ? JSON.stringify({ start_problem: { code: err.code, message: err.message, ...err.detail } }) : null;
  await query("UPDATE crawl_runs SET status = 'failed', error = $2, site = COALESCE($3::jsonb, site), finished_at = now() WHERE id = $1", [runId, String(err.message).slice(0, 500), site]);
}

/** Fetches only `url` (and any redirect hops), upserts and snapshots it, refreshes the link graph. No crawl_runs row. */
export async function crawlSingleUrl({ project, url, log, ...rest }) {
  const cfg = { ...DEFAULTS, ...defined(rest) };
  const start = startUrlOf(project);
  const target = normalizeUrl(url, start);
  if (!target || !sameSite(target, start)) throw badRequest("URL must be on the project's host.");
  const fetcher = makeFetcher(cfg);
  const records = await fetchRecords(fetcher, target, hostOf(start));
  let primary = null;
  for (const rec of records) {
    const saved = await savePage({ project, rec });
    if (rec.url === target) primary = saved;
  }
  await refreshLinkGraph(project.id, { homeUrl: await homeUrlFor(project) });
  log?.info(`recrawled ${target}`, { url: target });
  return { ...primary, url: target };
}
