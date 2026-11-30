import { query, one } from "../../db/index.js";
import { accessibleProjectIds, orgRoleOf } from "../core/access.js";
import { cancelJob } from "../core/queue.js";
import { notFound, requireUuid } from "../core/errors.js";
import { totalSpend, getOrgCap, currentPeriod } from "../core/usage.js";

/**
 * What is running across the websites a person can see: the queue of crawls (the jobs table),
 * what is waiting, what stopped and why. Members and viewers see only the websites shared with them; the cost column is for owners
 * and admins. Reading it changes nothing.
 */

const LABELS = {
  crawl: "Site crawl",
  crawl_large: "Large site crawl",
};

/** The report page that shows the result of each kind of job. */
const PAGE = {
  crawl: "site", crawl_large: "site",
};

/** What the View button says it opens. */
const VIEW = {
  site: "site crawl",
};

/**
 * The work worth watching: the crawls a person starts or schedules.
 */
const SHOWN = ["crawl", "crawl_large"];

const ACTIVE = ["queued", "running"];
const STALE_MS = 2 * 3600 * 1000;

export const jobLabel = (kind) => LABELS[kind] || String(kind || "Job").replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

const shape = (r, showCost) => {
  const started = r.started_at ? new Date(r.started_at).getTime() : null;
  const ended = r.ended_at ? new Date(r.ended_at).getTime() : null;
  const page = PAGE[r.kind] || null;
  return {
    id: r.id,
    kind: r.kind,
    label: jobLabel(r.kind),
    status: r.status,
    project_id: r.project_id,
    project_name: r.project_name || null,
    created_at: r.created_at,
    started_at: r.started_at,
    ended_at: r.ended_at,
    seconds: started && ended ? Math.max(0, Math.round((ended - started) / 1000)) : null,
    stuck: r.status === "running" && started !== null && Date.now() - started > STALE_MS,
    note: r.status === "parked" ? (r.parked_reason === "service_cap" ? "Paused: the cap on this service was reached." : r.parked_reason === "insufficient_credit" ? "Paused: not enough credit." : "Paused: the monthly spend cap was reached.") : r.status === "failed" ? String(r.error || "Failed.").slice(0, 160) : r.status === "not_configured" ? "Not set up for this organisation yet." : null,
    cost_usd: showCost && r.cost_actual != null ? Math.round(Number(r.cost_actual) * 1e4) / 1e4 : null,
    // Where to look: the report page when the website has an audit, else the website's own page.
    view: r.audit_id && page ? VIEW[page] || "" : "website",
    href: r.project_id ? (r.audit_id && page ? `/audit/${r.audit_id}/${page}` : `/app/projects/${r.project_id}`) : null,
  };
};

export async function activityOverview(ctx, { limit = 12 } = {}) {
  const [reach, role] = await Promise.all([accessibleProjectIds(ctx), orgRoleOf(ctx)]);
  const showCost = role === "owner" || role === "admin";
  const cols = `j.id, j.kind, j.status, j.project_id, p.name AS project_name, j.created_at, j.started_at, j.ended_at, j.cost_actual, j.error, j.parked_reason,
      NULL::uuid AS audit_id`;
  const scope = `FROM jobs j LEFT JOIN projects p ON p.id = j.project_id
     WHERE j.org_id = $1 AND (p.id IS NULL OR p.archived_at IS NULL)
       AND ($2::uuid[] IS NULL OR j.project_id = ANY($2::uuid[])) AND j.kind = ANY($4::text[])`;
  const n = Math.min(Math.max(Number(limit) || 12, 1), 50);
  const [active, recent] = await Promise.all([
    query(`SELECT ${cols} ${scope} AND j.status = ANY($3::text[]) ORDER BY j.created_at DESC LIMIT 50`, [ctx.orgId, reach, ACTIVE, SHOWN]),
    query(`SELECT ${cols} ${scope} AND NOT (j.status = ANY($3::text[])) ORDER BY COALESCE(j.ended_at, j.created_at) DESC LIMIT $5`, [ctx.orgId, reach, ACTIVE, SHOWN, n]),
  ]);
  const spend = showCost ? await spendOverview(ctx, reach) : null;
  return { running: active.filter((r) => r.status === "running").length, queued: active.filter((r) => r.status === "queued").length, active: active.map((r) => shape(r, showCost)), recent: recent.map((r) => shape(r, showCost)), spend };
}

const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

/** This month at a glance for owners and admins: runs, what the organisation spent against its cap, and where the job spend went by kind. */
async function spendOverview(ctx, reach) {
  const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1));
  const [spent, cap, rows] = await Promise.all([
    totalSpend(ctx.orgId),
    getOrgCap(ctx.orgId),
    query(
      `SELECT j.kind, count(*)::int AS runs, COALESCE(sum(j.cost_actual), 0) AS usd
         FROM jobs j LEFT JOIN projects p ON p.id = j.project_id
        WHERE j.org_id = $1 AND j.created_at >= $2 AND j.kind = ANY($3::text[]) AND j.status IN ('succeeded','failed','running','queued')
          AND (p.id IS NULL OR p.archived_at IS NULL) AND ($4::uuid[] IS NULL OR j.project_id = ANY($4::uuid[]))
        GROUP BY j.kind ORDER BY sum(j.cost_actual) DESC NULLS LAST, count(*) DESC`,
      [ctx.orgId, monthStart, SHOWN, reach]
    ),
  ]);
  return {
    period: currentPeriod(),
    spent_usd: round2(spent),
    cap_usd: round2(cap),
    runs: rows.reduce((n, r) => n + r.runs, 0),
    by_kind: byKind(rows, spent),
  };
}

/**
 * The six biggest kinds of work, then one "Other" line for everything else, so the lines add up to the totals shown above them:
 * the runs of the kinds left out, and any spend the jobs do not account for (other direct calls).
 */
export function byKind(rows, spentUsd) {
  const used = rows.filter((r) => r.runs > 0);
  const top = used.slice(0, 6);
  const out = top.map((r) => ({ kind: r.kind, label: jobLabel(r.kind), runs: r.runs, usd: round2(r.usd) }));
  const restRuns = used.slice(6).reduce((n, r) => n + r.runs, 0);
  const restUsd = round2(Math.max(0, Number(spentUsd || 0) - top.reduce((n, r) => n + Number(r.usd || 0), 0)));
  if (restRuns > 0 || restUsd >= 0.01) out.push({ kind: "other", label: "Other", runs: restRuns, usd: restUsd });
  return out;
}

/** Stops a queued or running job, for a person who can see its website (members only reach the websites shared with them). */
export async function stopJob(ctx, jobId) {
  requireUuid(jobId, "job id");
  const row = await one("SELECT project_id FROM jobs WHERE id = $1 AND org_id = $2", [jobId, ctx.orgId]);
  if (!row) throw notFound("Job");
  const reach = await accessibleProjectIds(ctx);
  if (reach !== null && (!row.project_id || !reach.includes(row.project_id))) throw notFound("Job");
  return cancelJob(ctx.orgId, jobId);
}

/** Just the numbers, for the badge in the sidebar: how many jobs run and wait on the websites this person can see. */
export async function activityCounts(ctx) {
  const reach = await accessibleProjectIds(ctx);
  const rows = await query(
    `SELECT j.status, count(*)::int AS n FROM jobs j LEFT JOIN projects p ON p.id = j.project_id
      WHERE j.org_id = $1 AND j.status IN ('queued','running') AND (p.id IS NULL OR p.archived_at IS NULL)
        AND ($2::uuid[] IS NULL OR j.project_id = ANY($2::uuid[])) AND j.kind = ANY($3::text[]) GROUP BY j.status`,
    [ctx.orgId, reach, SHOWN]
  );
  const n = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  return { running: n.running || 0, queued: n.queued || 0 };
}
