import { getPool, query, one } from "../../db/index.js";
import { ApiError } from "../core/errors.js";
import { logger } from "../core/logger.js";
import { orgIsExempt } from "./exempt.js";
import { billingConfig, priceOf, freeCreditFor, splitDebit, coversEstimate, isLowCredit, periodKey, round6 } from "./pricing.js";
import { sendLifecycleToOwners } from "./emails.js";

/**
 * The credit ledger: grants, usage debits, top-ups, refunds, adjustments. Rules:
 *  - Every row has a unique idempotency_key, so a replayed usage event, webhook or grant cannot post twice.
 *  - Rows of one organisation are written under an advisory lock, so balance_after is always the true running balance.
 *  - The free monthly credit is granted lazily the first time an organisation is touched in a new month, and what is
 *    left of the previous month's free credit expires at the same moment (it does not roll over).
 *  - A usage debit comes out of the month's free credit first, then paid credit. A balance may dip below zero by the size
 *    of the last call (cost is only known after the call); the next paid job is refused until credit is added.
 *  - Nothing here runs unless BILLING_ENABLED=true (callers check; the hook in core/usage.js and queue.js do).
 */

const n = (v) => (v == null ? v : Number(v));
const mapRow = (r) => r && { ...r, amount_usd: n(r.amount_usd), balance_after: n(r.balance_after), free_part_usd: n(r.free_part_usd), paid_part_usd: n(r.paid_part_usd), vendor_cost_usd: n(r.vendor_cost_usd) };

/* ---------- customers and plans ---------- */

/** The billing customer of an organisation, created on first use. `fromEventId`: only usage events after it are billed. */
export async function ensureCustomer(orgId, { fromEventId = null } = {}) {
  await query(
    `INSERT INTO customers (org_id, metering_from_event_id)
     VALUES ($1, COALESCE($2::bigint, (SELECT COALESCE(MAX(id), 0) FROM usage_events WHERE org_id = $1)))
     ON CONFLICT (org_id) DO NOTHING`,
    [orgId, fromEventId]
  );
  return one("SELECT * FROM customers WHERE org_id = $1", [orgId]);
}

export const getPlan = (planId) => one("SELECT * FROM plans WHERE id = $1", [planId]);

const CUSTOMER_FIELDS = new Set(["plan_id", "provider_customer_id", "provider_subscription_id", "status", "current_period_start", "current_period_end", "cancel_at_period_end", "billing_email", "trial_ends_at", "trial_used", "auto_reload_enabled", "auto_reload_below_usd", "auto_reload_amount_usd", "auto_reload_monthly_cap_usd", "auto_reload_last_at", "auto_reload_last_error", "invoice_emails_enabled", "invoice_email_extra"]);

/** Updates only the known customer columns. */
export async function updateCustomer(orgId, patch) {
  await ensureCustomer(orgId);
  const sets = [];
  const params = [orgId];
  for (const [k, v] of Object.entries(patch)) {
    if (!CUSTOMER_FIELDS.has(k) || v === undefined) continue;
    params.push(v);
    sets.push(`${k} = $${params.length}`);
  }
  if (!sets.length) return one("SELECT * FROM customers WHERE org_id = $1", [orgId]);
  // The grace period for a failed payment runs from the first failure and ends when the customer is in good standing again.
  if (patch.status === "past_due") sets.push("past_due_since = COALESCE(past_due_since, now())");
  else if (patch.status !== undefined) sets.push("past_due_since = NULL");
  return one(`UPDATE customers SET ${sets.join(", ")}, updated_at = now() WHERE org_id = $1 RETURNING *`, params);
}

export const orgForProviderCustomer = async (customerId) => (customerId ? (await one("SELECT org_id FROM customers WHERE provider_customer_id = $1", [customerId]))?.org_id || null : null);

/* ---------- the ledger ---------- */

const freeRemainingSql = `
  SELECT COALESCE((SELECT SUM(amount_usd) FROM credit_ledger WHERE org_id = $1 AND period = $2 AND kind = 'grant'), 0)
       - COALESCE((SELECT SUM(free_part_usd) FROM credit_ledger WHERE org_id = $1 AND period = $2 AND kind <> 'grant'), 0) AS remaining`;

export async function creditBalance(orgId) {
  const row = await one("SELECT COALESCE(SUM(amount_usd), 0) AS b FROM credit_ledger WHERE org_id = $1", [orgId]);
  return round6(Number(row.b));
}

/** What is left of the free credit of one month (never negative). */
export async function freeCreditRemaining(orgId, period = periodKey()) {
  const row = await one(freeRemainingSql, [orgId, period]);
  return round6(Math.max(0, Number(row.remaining)));
}

/**
 * Appends one ledger row. Returns {duplicate:false, entry} or, when the idempotency key already exists,
 * {duplicate:true, entry: the existing row} without writing anything.
 * kind 'usage' splits the debit into free and paid parts; for other kinds pass freePartUsd only to mark expired free credit.
 */
export async function postLedger({ orgId, kind, amountUsd, idempotencyKey, period = periodKey(), connector = null, vendorCostUsd = null, refType = null, refId = null, note = null, freePartUsd = 0, at = null }) {
  if (!orgId || !idempotencyKey) throw new Error("postLedger needs orgId and idempotencyKey.");
  const amount = round6(amountUsd);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`credit:${orgId}`]);
    const existing = await client.query("SELECT * FROM credit_ledger WHERE idempotency_key = $1", [idempotencyKey]);
    if (existing.rows[0]) {
      await client.query("COMMIT");
      return { duplicate: true, entry: mapRow(existing.rows[0]) };
    }
    const bal = Number((await client.query("SELECT COALESCE(SUM(amount_usd), 0) AS b FROM credit_ledger WHERE org_id = $1", [orgId])).rows[0].b);
    let free = round6(freePartUsd);
    let paid = 0;
    if (kind === "usage") {
      const remaining = Number((await client.query(freeRemainingSql, [orgId, period])).rows[0].remaining);
      ({ free, paid } = splitDebit(-amount, remaining));
    } else if (kind === "topup") paid = amount;
    const inserted = await client.query(
      `INSERT INTO credit_ledger (org_id, kind, amount_usd, balance_after, period, free_part_usd, paid_part_usd, connector, vendor_cost_usd, ref_type, ref_id, note, idempotency_key, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, COALESCE($14::timestamptz, now())) RETURNING *`,
      [orgId, kind, amount, round6(bal + amount), period, free, paid, connector, vendorCostUsd == null ? null : round6(vendorCostUsd), refType, refId == null ? null : String(refId), note, idempotencyKey, at]
    );
    if (kind === "topup" || kind === "grant") await client.query("UPDATE customers SET low_credit_notified_at = NULL WHERE org_id = $1", [orgId]);
    await client.query("COMMIT");
    return { duplicate: false, entry: mapRow(inserted.rows[0]) };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    // Two writers racing on one key: the loser finds the winner's row.
    if (err.code === "23505" && /idempotency_key/.test(String(err.detail || err.message))) {
      const row = await one("SELECT * FROM credit_ledger WHERE idempotency_key = $1", [idempotencyKey]);
      if (row) return { duplicate: true, entry: mapRow(row) };
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Grants the month's free credit if it has not been granted yet, and expires what was left of earlier months' free
 * credit. Safe to call on every request: once the month's grant exists it is a single indexed lookup.
 */
export async function ensureMonthlyGrant(orgId, { cfg = billingConfig(), now = new Date() } = {}) {
  const period = periodKey(now);
  const key = `grant:${orgId}:${period}`;
  if (await one("SELECT 1 FROM credit_ledger WHERE idempotency_key = $1", [key])) return { granted: false, period };

  const customer = await ensureCustomer(orgId);
  const plan = await getPlan(customer.plan_id);
  const amount = freeCreditFor(plan, cfg);

  const stale = await query(
    `SELECT g.period, g.amount_usd - COALESCE((SELECT SUM(u.free_part_usd) FROM credit_ledger u WHERE u.org_id = g.org_id AND u.period = g.period AND u.kind <> 'grant'), 0) AS remaining
       FROM credit_ledger g WHERE g.org_id = $1 AND g.kind = 'grant' AND g.period < $2`,
    [orgId, period]
  );
  for (const s of stale) {
    const remaining = round6(Number(s.remaining));
    if (remaining > 0) {
      await postLedger({ orgId, kind: "adjustment", amountUsd: -remaining, period: s.period, freePartUsd: remaining, idempotencyKey: `expire:${orgId}:${s.period}`, refType: "free_credit_expiry", refId: s.period, note: `Unused free credit from ${s.period} expired` });
    }
  }
  if (!(amount > 0)) return { granted: false, period };
  const { duplicate, entry } = await postLedger({ orgId, kind: "grant", amountUsd: amount, period, idempotencyKey: key, refType: "monthly_free_credit", refId: period, note: `Free credit for ${period}` });
  return { granted: !duplicate, period, entry };
}

/* ---------- metering ---------- */

/**
 * Debits one usage event: billed = priceOf(vendor cost). Idempotent by usage event id, so replaying the same event (the
 * hook and the reconciler can both see it) never charges twice.
 */
export async function debitUsage({ orgId, usageEventId, connector, vendorCostUsd, at = null, note = null }, cfg = billingConfig()) {
  await ensureCustomer(orgId, { fromEventId: usageEventId != null ? Number(usageEventId) - 1 : null });
  await ensureMonthlyGrant(orgId, { cfg });
  const billed = priceOf(vendorCostUsd, cfg);
  if (!(billed > 0)) return { skipped: true, billed_usd: 0 };
  const result = await postLedger({
    orgId, kind: "usage", amountUsd: -billed, vendorCostUsd, connector, at,
    refType: "usage_event", refId: usageEventId, note,
    idempotencyKey: `usage:${usageEventId}`,
  });
  if (!result.duplicate) {
    // Below the owner's auto-reload level: top up from the card on file. Only when that did not happen does a low balance warn the owners.
    let reloaded = false;
    try { reloaded = (await (await import("./auto-reload.js")).maybeAutoReload(orgId, result.entry.balance_after, cfg)).reloaded; } catch (err) { logger.warn({ err: err.message, orgId }, "billing: auto-reload check failed"); }
    if (!reloaded && isLowCredit(result.entry.balance_after, cfg)) await notifyLowCredit(orgId, result.entry.balance_after, cfg);
  }
  return { ...result, billed_usd: billed };
}

/** The hook core/usage.js calls after it records a usage event. Never throws: a billing fault must not lose the spend record. */
export async function meterUsage({ orgId, usageEventId, connector, cost, at = null, note = null }, cfg = billingConfig()) {
  if (!cfg.enabled || !orgId || usageEventId == null || (await orgIsExempt(orgId, cfg)) || !(Number(cost) > 0)) return null;
  try {
    return await debitUsage({ orgId, usageEventId, connector, vendorCostUsd: Number(cost), at, note }, cfg);
  } catch (err) {
    logger.warn({ err: err.message, orgId, usageEventId }, "billing: could not debit usage; the reconciler will retry");
    return null;
  }
}

/** Debits any usage events the hook missed (after an outage, say). Returns how many were posted. */
export async function reconcileUsage(orgId, { limit = 500, cfg = billingConfig() } = {}) {
  if (!cfg.enabled || (await orgIsExempt(orgId, cfg))) return 0;
  await ensureCustomer(orgId);
  const missing = await query(
    `SELECT e.id, e.connector, e.cost, e.note, e.created_at
       FROM usage_events e JOIN customers c ON c.org_id = e.org_id
      WHERE e.org_id = $1 AND e.id > c.metering_from_event_id
        AND NOT EXISTS (SELECT 1 FROM credit_ledger l WHERE l.idempotency_key = 'usage:' || e.id::text)
      ORDER BY e.id LIMIT $2`,
    [orgId, limit]
  );
  let posted = 0;
  for (const e of missing) {
    const r = await debitUsage({ orgId, usageEventId: e.id, connector: e.connector, vendorCostUsd: Number(e.cost), at: e.created_at, note: e.note }, cfg);
    if (r && !r.duplicate && !r.skipped) posted++;
  }
  return posted;
}

/* ---------- the credit check before paid work ---------- */

/** {ok, skipped?, balance, required, shortfall}. Skipped (ok) when billing is off, the org is exempt or the estimate is zero. */
export async function checkCredit(orgId, vendorEstimateUsd, cfg = billingConfig()) {
  if (!cfg.enabled || !orgId || (await orgIsExempt(orgId, cfg)) || !(Number(vendorEstimateUsd) > 0)) return { ok: true, skipped: true };
  await ensureCustomer(orgId);
  await ensureMonthlyGrant(orgId, { cfg });
  return { skipped: false, ...coversEstimate(await creditBalance(orgId), vendorEstimateUsd, cfg) };
}

export const insufficientCreditError = (check) =>
  new ApiError(402, "insufficient_credit", `Not enough credit for this job: it needs about $${check.required.toFixed(2)} and the balance is $${check.balance.toFixed(2)}. Add credit on the Billing page.`, {
    balance_usd: check.balance,
    required_usd: check.required,
    shortfall_usd: check.shortfall,
  });

/** Throws the typed 402 `insufficient_credit` error when the balance would not cover the estimate. No-op when billing is off. */
export async function assertCredit(orgId, vendorEstimateUsd, cfg = billingConfig()) {
  const check = await checkCredit(orgId, vendorEstimateUsd, cfg);
  if (!check.ok) throw insufficientCreditError(check);
  return check;
}

/* ---------- reporting ---------- */

export async function listInvoices(orgId, limit = 50) {
  const rows = await query(
    `SELECT id, number, status, amount_usd, currency, description, hosted_url, pdf_url, period_start, period_end, created_at
       FROM invoices WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [orgId, Math.min(Number(limit) || 50, 200)]
  );
  return rows.map((r) => ({ ...r, amount_usd: Number(r.amount_usd) }));
}

/**
 * Spend per day and connector over the last `days` days. With billing on it reads the ledger (what was really billed);
 * with billing off it reads usage_events and prices them at the current markup, flagged `estimate: true`.
 */
export async function usageByDay(orgId, days = 30, cfg = billingConfig()) {
  const d = Math.min(Math.max(Math.floor(Number(days)) || 30, 1), 366);
  if (cfg.enabled) {
    const rows = await query(
      `SELECT (created_at AT TIME ZONE 'UTC')::date AS date, connector,
              COALESCE(SUM(vendor_cost_usd), 0) AS vendor, COALESCE(SUM(-amount_usd), 0) AS billed
         FROM credit_ledger
        WHERE org_id = $1 AND kind = 'usage' AND created_at >= now() - ($2 || ' days')::interval
        GROUP BY 1, 2 ORDER BY 1, 2`,
      [orgId, String(d)]
    );
    return { days: d, estimate: false, rows: rows.map((r) => ({ date: r.date, connector: r.connector, vendor_cost_usd: round6(Number(r.vendor)), billed_usd: round6(Number(r.billed)) })) };
  }
  const rows = await query(
    `SELECT (created_at AT TIME ZONE 'UTC')::date AS date, connector, COALESCE(SUM(cost), 0) AS vendor
       FROM usage_events WHERE org_id = $1 AND created_at >= now() - ($2 || ' days')::interval
      GROUP BY 1, 2 ORDER BY 1, 2`,
    [orgId, String(d)]
  );
  return { days: d, estimate: true, rows: rows.map((r) => ({ date: r.date, connector: r.connector, vendor_cost_usd: round6(Number(r.vendor)), billed_usd: priceOf(Number(r.vendor), cfg) })) };
}

/** Sent once per drop below the threshold; a top-up or the next monthly grant re-arms it. */
async function notifyLowCredit(orgId, balance, cfg) {
  try {
    const claimed = await one("UPDATE customers SET low_credit_notified_at = now() WHERE org_id = $1 AND low_credit_notified_at IS NULL RETURNING org_id", [orgId]);
    if (claimed) await sendLifecycleToOwners(orgId, "low_credit", { balanceUsd: balance, thresholdUsd: cfg.lowCreditUsd });
  } catch (err) {
    logger.warn({ err: err.message, orgId }, "billing: low-credit notice failed");
  }
}

