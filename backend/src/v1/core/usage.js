import { query, one } from "../../db/index.js";
import { getDefaults } from "./defaults.js";

export const currentPeriod = (d = new Date()) => d.toISOString().slice(0, 7);

export async function getOrgCap(orgId) {
  const row = await one("SELECT monthly_cap_usd FROM org_caps WHERE org_id = $1", [orgId]);
  return row ? Number(row.monthly_cap_usd) : (await getDefaults()).monthly_cap_usd;
}

export async function setOrgCap(orgId, capUsd) {
  await query(
    "INSERT INTO org_caps (org_id, monthly_cap_usd) VALUES ($1,$2) ON CONFLICT (org_id) DO UPDATE SET monthly_cap_usd = EXCLUDED.monthly_cap_usd, updated_at = now()",
    [orgId, capUsd]
  );
  return capUsd;
}

export async function totalSpend(orgId, period = currentPeriod()) {
  const row = await one("SELECT COALESCE(SUM(spend), 0) AS s FROM usage_ledger WHERE org_id = $1 AND period = $2", [orgId, period]);
  return Number(row?.s || 0);
}

export async function canSpend(orgId, estimate = 0) {
  const [cap, spent] = await Promise.all([getOrgCap(orgId), totalSpend(orgId)]);
  return { ok: spent + estimate <= cap + 1e-9, cap, spent, remaining: Math.max(0, cap - spent), estimate };
}

export async function clearOrgCap(orgId) {
  await query("DELETE FROM org_caps WHERE org_id = $1", [orgId]);
}

export async function ownOrgCap(orgId) {
  const row = await one("SELECT monthly_cap_usd FROM org_caps WHERE org_id = $1", [orgId]);
  return row ? Number(row.monthly_cap_usd) : null;
}

export async function spendByConnector(orgId, period = currentPeriod()) {
  const rows = await query("SELECT connector, spend, cap FROM usage_ledger WHERE org_id = $1 AND period = $2 ORDER BY connector", [orgId, period]);
  return rows.map((r) => ({ connector: r.connector, spend: Number(r.spend), cap: r.cap == null ? null : Number(r.cap) }));
}

/** Spend on one outside service. The open-core edition has none, so this is always zero. */
export async function serviceSpend() {
  return 0;
}

const round = (n) => Math.round(n * 1e6) / 1e6;

export async function usageReport(orgId) {
  const period = currentPeriod();
  const [cap, byConnector, events, parked, statuses] = await Promise.all([
    getOrgCap(orgId),
    spendByConnector(orgId, period),
    query("SELECT job_id, connector, cost, note, created_at FROM usage_events WHERE org_id = $1 ORDER BY id DESC LIMIT 50", [orgId]),
    query(
      `SELECT id, kind, connector, cost_estimate, parked_reason, created_at FROM jobs
        WHERE org_id = $1 AND status = 'parked' ORDER BY created_at DESC LIMIT 50`,
      [orgId]
    ),
    query("SELECT status, count(*)::int AS n FROM jobs WHERE org_id = $1 GROUP BY status", [orgId]),
  ]);
  const spent = byConnector.reduce((s, r) => s + r.spend, 0);
  return {
    period,
    capUsd: cap,
    spentUsd: round(spent),
    remainingUsd: round(Math.max(0, cap - spent)),
    overCap: spent > cap,
    byConnector: byConnector.map((r) => ({ ...r, spend: round(r.spend) })),
    recentEvents: events.map((e) => ({ ...e, cost: Number(e.cost) })),
    parkedJobs: parked.map((j) => ({ ...j, cost_estimate: Number(j.cost_estimate) })),
    jobsByStatus: Object.fromEntries(statuses.map((s) => [s.status, s.n])),
  };
}
