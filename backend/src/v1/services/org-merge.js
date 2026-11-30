import { getPool } from "../../db/index.js";
import { badRequest, conflict, notFound } from "../core/errors.js";
import { recordAudit } from "../core/audit.js";

/**
 * Merges one organisation into another (platform admins only): the same company ended up with two organisations, one is moved into
 * the other and then removed.
 *
 * Moves: members (the higher role wins when a person is in both), projects with everything under them, ad accounts and drafts,
 * API keys, invitations, domains, jobs, runs, usage and the activity log. People whose active organisation was the old one are moved
 * to the new one.
 * Does not move: the old organisation's credit ledger, invoices and billing events (their running balance cannot be joined to another
 * ledger), and its spend cap (the target keeps its own). A merge is refused while the old organisation has a paid subscription or
 * paid credit, so no money is ever lost by a merge.
 */

// Tables that carry org_id and simply change owner. Ledgers, invoices and billing events are left to go with the old organisation.
const MOVE = ["projects", "api_keys", "jobs", "usage_events", "org_invitations", "org_domains", "audit_log"];

const RANK = "CASE role WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'member' THEN 2 ELSE 1 END";

export async function mergeOrganisations(actorUserId, fromId, intoId) {
  if (!fromId || !intoId || fromId === intoId) throw badRequest("Choose two different organisations.");
  const client = await getPool().connect();
  let summary;
  try {
    await client.query("BEGIN");
    // Lock both in a fixed order so two merges cannot deadlock each other.
    for (const id of [fromId, intoId].sort()) await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`org:${id}`]);
    const { rows: found } = await client.query("SELECT id, name FROM organizations WHERE id = ANY($1::uuid[])", [[fromId, intoId]]);
    const from = found.find((o) => o.id === fromId);
    const into = found.find((o) => o.id === intoId);
    if (!from || !into) throw notFound("Organisation");

    const { rows: paid } = await client.query(
      `SELECT (SELECT status FROM customers WHERE org_id = $1) AS status,
              (SELECT count(*)::int FROM credit_ledger WHERE org_id = $1 AND kind = 'topup') AS topups`,
      [fromId]
    );
    if (["active", "past_due"].includes(paid[0].status) || paid[0].topups > 0) {
      throw conflict(`${from.name} has a paid subscription or paid credit. Settle it before merging.`, { code: "paid_billing" });
    }

    // Accounts older than the membership table have no row yet: give them one first (the first becomes owner), so nobody is lost.
    await client.query(
      `INSERT INTO org_members (org_id, user_id, role)
       SELECT $1, u.id, CASE WHEN EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = $1 AND m.role = 'owner') THEN 'member' ELSE 'owner' END
         FROM users u WHERE u.org_id = $1 AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = $1 AND m.user_id = u.id)
       ON CONFLICT DO NOTHING`,
      [fromId]
    );

    // People: keep the higher role when someone is in both.
    const moved = await client.query("SELECT user_id FROM org_members WHERE org_id = $1", [fromId]);
    await client.query(
      `INSERT INTO org_members (org_id, user_id, role, invited_by, created_at, disabled_at)
       SELECT $2, user_id, role, invited_by, created_at, disabled_at FROM org_members WHERE org_id = $1
       ON CONFLICT (org_id, user_id) DO UPDATE SET role = CASE WHEN (CASE EXCLUDED.role WHEN 'owner' THEN 4 WHEN 'admin' THEN 3 WHEN 'member' THEN 2 ELSE 1 END) > (${RANK.replace(/role/g, "org_members.role")}) THEN EXCLUDED.role ELSE org_members.role END`,
      [fromId, intoId]
    );
    await client.query("DELETE FROM org_members WHERE org_id = $1", [fromId]);
    await client.query("UPDATE users SET org_id = $2 WHERE org_id = $1", [fromId, intoId]);

    const counts = {};
    for (const t of MOVE) {
      const r = await client.query(`UPDATE ${t} SET org_id = $2 WHERE org_id = $1`, [fromId, intoId]);
      counts[t] = r.rowCount;
    }
    // Spend this month and earlier adds up (one row per connector and month).
    await client.query(
      `INSERT INTO usage_ledger (org_id, connector, period, spend)
       SELECT $2, connector, period, spend FROM usage_ledger WHERE org_id = $1
       ON CONFLICT (org_id, connector, period) DO UPDATE SET spend = usage_ledger.spend + EXCLUDED.spend`,
      [fromId, intoId]
    );

    const { rows: dup } = await client.query("SELECT count(*)::int AS n FROM (SELECT domain FROM projects WHERE org_id = $1 AND domain IS NOT NULL GROUP BY domain HAVING count(*) > 1) d", [intoId]);
    // The old organisation now owns nothing that matters; what is left (ledgers, invoices, its cap and subscription row) goes with it.
    await client.query("DELETE FROM organizations WHERE id = $1", [fromId]);
    summary = { merged: from.name, into: into.name, into_id: into.id, members_moved: moved.rowCount, projects_moved: counts.projects, api_keys_moved: counts.api_keys, duplicate_domains: dup[0].n };
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await recordAudit({ actor: { type: "user", id: actorUserId }, orgId: intoId, action: "organisation.merged", entityType: "organisation", entityId: intoId, after: summary }).catch(() => {});
  return summary;
}
