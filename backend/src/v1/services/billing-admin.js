import crypto from "node:crypto";
import { query, one } from "../../db/index.js";
import { badRequest } from "../core/errors.js";
import { recordAudit } from "../core/audit.js";
import { requireAction } from "../billing/org.js";
import { billingConfig, round6, periodKey } from "../billing/pricing.js";
import { creditBalance, freeCreditRemaining, postLedger, ensureCustomer } from "../billing/credits.js";
import { getOrgCap, spendByConnector, totalSpend, currentPeriod } from "../core/usage.js";
import { getLimits } from "../core/limits.js";

/**
 * Tracking what an organisation spends, without real payments: this month's spend against the cap, by connector and by website, the
 * recent charges, and (when billing is switched on for the deployment) the credit balance and ledger. Platform admins can add or
 * remove credit by hand with a note, so credit can be handed out before any payment provider is connected.
 */

const money = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** What the organisation's billing page shows. Owners and admins. */
export async function spendOverview(ctx) {
  await requireAction(ctx, "billing.read");
  const monthStart = new Date(`${currentPeriod()}-01T00:00:00Z`);
  const [cap, spent, byConnector, byProject, recent, limits] = await Promise.all([
    getOrgCap(ctx.orgId),
    totalSpend(ctx.orgId),
    spendByConnector(ctx.orgId),
    query(
      `SELECT p.id, p.name, COALESCE(SUM(e.cost), 0) AS spend FROM usage_events e
         JOIN jobs j ON j.id = e.job_id JOIN projects p ON p.id = j.project_id
        WHERE e.org_id = $1 AND e.created_at >= $2 GROUP BY p.id, p.name ORDER BY spend DESC`,
      [ctx.orgId, monthStart]
    ),
    query(
      `SELECT e.connector, e.cost, e.note, e.created_at, p.name AS project FROM usage_events e
         LEFT JOIN jobs j ON j.id = e.job_id LEFT JOIN projects p ON p.id = j.project_id
        WHERE e.org_id = $1 ORDER BY e.id DESC LIMIT 25`,
      [ctx.orgId]
    ),
    getLimits(ctx.orgId),
  ]);
  const attributed = byProject.reduce((s, r) => s + Number(r.spend), 0);
  return {
    period: currentPeriod(),
    cap_usd: cap,
    spent_usd: money(spent),
    remaining_usd: money(Math.max(0, cap - spent)),
    over_cap: spent > cap,
    by_connector: byConnector.map((r) => ({ connector: r.connector, spend_usd: money(r.spend) })),
    by_project: byProject.map((r) => ({ id: r.id, name: r.name, spend_usd: money(r.spend) })),
    unattributed_usd: money(Math.max(0, spent - attributed)),
    recent: recent.map((r) => ({ connector: r.connector, cost_usd: round6(Number(r.cost)), note: r.note, project: r.project, at: r.created_at })),
    limits,
    billing_enabled: billingConfig().enabled,
  };
}

/** Credit balance and the ledger, for the organisation's own billing page and for platform admins. */
export async function creditOverview(orgId, limit = 25) {
  const cfg = billingConfig();
  if (!cfg.enabled) return { enabled: false, balance_usd: null, free_credit_remaining_usd: null, ledger: [], period: periodKey() };
  const [balance, free, ledger] = await Promise.all([
    creditBalance(orgId),
    freeCreditRemaining(orgId),
    query(
      "SELECT id, kind, amount_usd, balance_after, connector, note, created_at FROM credit_ledger WHERE org_id = $1 ORDER BY id DESC LIMIT $2",
      [orgId, Math.min(Math.max(Number(limit) || 25, 1), 200)]
    ),
  ]);
  return {
    enabled: true,
    period: periodKey(),
    balance_usd: balance,
    free_credit_remaining_usd: free,
    ledger: ledger.map((r) => ({ id: Number(r.id), kind: r.kind, amount_usd: Number(r.amount_usd), balance_after_usd: Number(r.balance_after), connector: r.connector, note: r.note, at: r.created_at })),
  };
}

/** Platform admin: add (positive) or remove (negative) credit with a note. Recorded in the ledger and in the activity log. */
export async function adjustCredit(actorUserId, orgId, amountUsd, note) {
  const amount = Number(amountUsd);
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 10000) throw badRequest("The amount is a dollar value other than zero, up to 10,000 either way.");
  const why = String(note || "").trim();
  if (why.length < 3) throw badRequest("Add a short note saying why, for the record.");
  if (!(await one("SELECT 1 AS x FROM organizations WHERE id = $1", [orgId]))) throw badRequest("Organisation not found.");
  await ensureCustomer(orgId);
  const { entry } = await postLedger({ orgId, kind: "adjustment", amountUsd: amount, idempotencyKey: `admin-adjust:${crypto.randomUUID()}`, note: why.slice(0, 300) });
  await recordAudit({ actor: { type: "user", id: actorUserId }, orgId, action: "billing.credit_adjusted", entityType: "billing", entityId: String(entry.id ?? ""), after: { amount_usd: round6(amount), note: why.slice(0, 300) } }).catch(() => {});
  return { entry, balance_usd: await creditBalance(orgId) };
}
