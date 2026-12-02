import { query, one } from "../../db/index.js";
import { foldFilterUrl, hostOf, pathOf, isCrawlableUrl } from "./extract.js";
import { parseRobots, robotsAllows, crawlDelayFor } from "./sitemap.js";
import { DEFAULTS, makeFetcher, fetchRecords, savePage, refreshLinkGraph, scanSite, startUrlOf, resolveStart, failCrawlRun, bareHost } from "./crawler.js";
import { limitsForOrg, limitsFor } from "./tiers.js";
import { HostGate, effectiveDelayMs } from "./politeness.js";
import { writeProgress } from "./progress.js";

/**
 * Resumable large crawl (R5.1). The crawl's memory is the crawl_frontier table, so it survives a restart and can be worked in
 * slices: each slice is one `crawl_large` job that fetches pages until its time budget is spent, then the job handler queues the
 * next slice while the frontier still has pending URLs and the page cap is not reached. The sampled (60) and full (500)
 * modes keep using crawlProject unchanged.
 *
 *   crawlSlice({ project, runId?, orgId, maxPages?, log, fetchImpl? })
 *     -> { run_id, done: boolean, pages, pending, skipped, errors, stopped_reason }
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startRun(project, orgId, requestedMaxPages) {
  const limits = await limitsForOrg(orgId, requestedMaxPages).catch(() => limitsFor({ requestedMaxPages }));
  const config = { page_cap: limits.maxPages, max_depth: limits.maxDepth, tier: limits.tier || null, concurrency: limits.concurrency, slice_ms: limits.sliceMaxMs, min_delay_ms: limits.minDelayMs };
  const run = await one(
    "INSERT INTO crawl_runs (project_id, mode, status, resumable, config) VALUES ($1,'large','running',true,$2) RETURNING *",
    [project.id, JSON.stringify(config)]
  );
  return run;
}

async function seedFrontier(run, project, fetcher, host, start) {
  const { sitemapEntries, site } = await scanSite(fetcher, start, host, DEFAULTS);
  const rows = [{ url: start, depth: 0, from: null }, ...sitemapEntries.map((e) => ({ url: e.url, depth: 1, from: "sitemap" }))]
    .filter((r) => isCrawlableUrl(r.url) && hostOf(r.url) === host);
  for (const r of rows) {
    await query("INSERT INTO crawl_frontier (project_id, run_id, url, depth, discovered_from) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (run_id, url) DO NOTHING", [project.id, run.id, r.url, r.depth, r.from]);
  }
  await query("UPDATE crawl_runs SET site = $2 WHERE id = $1", [run.id, JSON.stringify(site)]);
  return new Map(sitemapEntries.map((e) => [e.url, e.lastmod]));
}

export async function crawlSlice({ project, runId = null, orgId, maxPages, log, fetchImpl = fetch, onProgress = null }) {
  const cfgBase = { ...DEFAULTS, fetchImpl };
  let start = startUrlOf(project);
  let host = hostOf(start);
  const fetcher = makeFetcher(cfgBase);

  let run = runId ? await one("SELECT * FROM crawl_runs WHERE id = $1 AND project_id = $2", [runId, project.id]) : null;
  let sitemap;
  if (!run) {
    run = await startRun(project, orgId, maxPages);
    try {
      // The address the site really serves (apex to www, http to https) is where robots.txt, the sitemap and every page are read.
      start = (await resolveStart(fetcher, start)).start;
      host = hostOf(start);
      sitemap = await seedFrontier(run, project, fetcher, host, start);
    } catch (err) {
      await failCrawlRun(run.id, err);
      throw err;
    }
  } else {
    // A resumed run keeps the address it resolved when it started.
    start = run.site?.homepage_url || start;
    host = hostOf(start);
    // A slice that died mid-way left rows as 'fetching'; they are simply tried again.
    await query("UPDATE crawl_frontier SET status = 'pending' WHERE run_id = $1 AND status = 'fetching'", [run.id]);
    const site = run.site || {};
    sitemap = new Map((site.sitemap_urls || []).map((u) => [u, (site.sitemap_lastmods || {})[u] ?? null]));
  }

  const cfg = run.config || {};
  const cap = Number(cfg.page_cap) || 1000;
  const maxDepth = Number(cfg.max_depth) || 8;
  const sliceMs = Number(cfg.slice_ms) || 45000;

  // robots.txt every slice (small), so a policy change is honoured; Crawl-delay raises the gap between requests to this host.
  const robotsRes = await fetcher.get(`${new URL(start).origin}/robots.txt`, { allow: (u) => bareHost(hostOf(u)) === bareHost(host) });
  const parsedRobots = parseRobots(robotsRes.final?.status === 200 ? robotsRes.final.body : "");
  const gate = new HostGate({ minDelayMs: effectiveDelayMs(cfg.min_delay_ms ?? 150, crawlDelayFor(parsedRobots, cfgBase.userAgent) ?? null) });

  const deadline = Date.now() + sliceMs;
  const counts = async () => one(
    `SELECT count(*) FILTER (WHERE status = 'done')::int AS done, count(*) FILTER (WHERE status = 'pending')::int AS pending,
            count(*) FILTER (WHERE status = 'skipped')::int AS skipped, count(*) FILTER (WHERE status = 'error')::int AS errors,
            count(*)::int AS total FROM crawl_frontier WHERE run_id = $1`, [run.id]);

  let stopped = "slice_budget";
  const work = async () => {
    for (;;) {
      if (Date.now() > deadline) return;
      const c = await counts();
      if (c.done >= cap) { stopped = "page_cap"; return; }
      const next = await one(
        `UPDATE crawl_frontier SET status = 'fetching', attempts = attempts + 1
          WHERE id = (SELECT id FROM crawl_frontier WHERE run_id = $1 AND status = 'pending' ORDER BY depth, id LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING *`, [run.id]);
      if (!next) { stopped = "frontier_empty"; return; }
      try {
        if (next.url !== start && !robotsAllows(parsedRobots, cfgBase.userAgent, pathOf(next.url))) {
          await query("UPDATE crawl_frontier SET status = 'skipped', skip_reason = 'robots' WHERE id = $1", [next.id]);
          continue;
        }
        await gate.wait?.(host);
        const recs = await fetchRecords(fetcher, next.url, host);
        for (const rec of recs) {
          const { page } = await savePage({ project, rec, sitemap });
          if (page.status >= 200 && page.status < 300 && next.depth < maxDepth) {
            for (const link of page.extra?.links?.internal || []) {
              const { url: u } = foldFilterUrl(link, {
                enabled: project.settings?.crawl_scope?.fold_filters !== false,
                extraParams: project.settings?.crawl_scope?.ignore_params || [],
                keepParams: project.settings?.crawl_scope?.keep_params || [],
              });
              if (u && isCrawlableUrl(u) && hostOf(u) === host) {
                await query("INSERT INTO crawl_frontier (project_id, run_id, url, depth, discovered_from) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (run_id, url) DO NOTHING", [project.id, run.id, u, next.depth + 1, next.url]);
              }
            }
          }
        }
        await query("UPDATE crawl_frontier SET status = 'done', http_status = $2, fetched_at = now() WHERE id = $1", [next.id, recs[0]?.status ?? null]);
      } catch (err) {
        log?.warn(`large crawl: ${next.url} failed: ${err.message}`, { url: next.url });
        await query("UPDATE crawl_frontier SET status = $2, error = $3 WHERE id = $1", [next.id, next.attempts >= 3 ? "error" : "pending", String(err.message).slice(0, 300)]);
      }
      const now = await counts();
      await writeProgress({ runId: run.id, projectId: project.id, phase: "crawl", pagesDone: now.done, pagesTotalEstimate: Math.min(cap, now.total), lastUrl: next.url });
      if (onProgress) { try { await onProgress({ done: now.done, total: Math.min(cap, now.total), last_url: next.url }); } catch { /* progress never fails a crawl */ } }
    }
  };
  const width = Math.max(1, Number(cfg.concurrency) || 3);
  await Promise.all(Array.from({ length: width }, async (_, i) => { await sleep(i * 50); await work(); }));

  const c = await counts();
  const finished = c.pending === 0 || c.done >= cap;
  await query("UPDATE crawl_runs SET pages_crawled = $2, slices = slices + 1 WHERE id = $1", [run.id, c.done]);
  if (finished) {
    await refreshLinkGraph(project.id, { homeUrl: start, since: run.started_at });
    const stats = { stopped_reason: c.done >= cap && c.pending > 0 ? "page_cap" : "complete", frontier_total: c.total, skipped: c.skipped, errors: c.errors, page_cap: cap, max_depth: maxDepth };
    await query("UPDATE crawl_runs SET status = 'done', stats = $2, finished_at = now() WHERE id = $1", [run.id, JSON.stringify(stats)]);
    await writeProgress({ runId: run.id, projectId: project.id, phase: "done", pagesDone: c.done, pagesTotalEstimate: c.done }, { force: true });
  }
  return { run_id: run.id, done: finished, pages: c.done, pending: c.pending, skipped: c.skipped, errors: c.errors, stopped_reason: finished ? "complete" : stopped };
}

/** Marks resumable runs that have been 'running' longer than `olderThanMinutes` without a slice as failed (the audit reconciler). */
export async function reconcileStuckCrawls({ olderThanMinutes = 30 } = {}) {
  const rows = await query(
    `UPDATE crawl_runs SET status = 'failed', error = 'No crawl slice finished for ' || $1::text || ' minutes; the run was abandoned.', finished_at = now()
      WHERE status = 'running' AND resumable AND started_at < now() - make_interval(mins => $1::int)
        AND NOT EXISTS (SELECT 1 FROM crawl_frontier f WHERE f.run_id = crawl_runs.id AND f.fetched_at > now() - make_interval(mins => $1::int))
      RETURNING id`, [olderThanMinutes]);
  return rows.map((r) => r.id);
}
