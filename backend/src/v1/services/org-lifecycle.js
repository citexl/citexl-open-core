import { getPool, query } from "../../db/index.js";
import { badRequest, conflict, notFound } from "../core/errors.js";
import { recordAudit } from "../core/audit.js";
import { requireAction } from "../billing/org.js";

/** Platform admin tools for the organisation list: delete an empty or abandoned one, and see every person on the platform. */

/**
 * Deletes an organisation for good (typed name). Refused while it has a paid subscription or paid credit, and while any of its people
 * would be left without an organisation (merge it into another instead). People who also belong to another organisation keep their
 * account and are moved to it. Everything under the organisation (projects, ad accounts, keys, ledgers, history) goes with it.
 */
export async function deleteOrganisation(actorUserId, orgId, confirm, { hard = false } = {}) {
  const client = await getPool().connect();
  let summary;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`org:${orgId}`]);
    const { rows: found } = await client.query("SELECT id, name, deleted_at FROM organizations WHERE id = $1", [orgId]);
    const org = found[0];
    if (!org) throw notFound("Organisation");
    if (String(confirm || "").trim() !== org.name) throw badRequest("Type the organisation's name exactly to confirm.");

    // First delete is soft: the organisation is suspended and marked deleted, and can be restored. Deleting it again removes it for good.
    if (!hard && !org.deleted_at) {
      await client.query("UPDATE organizations SET deleted_at = now(), suspended_at = COALESCE(suspended_at, now()) WHERE id = $1", [orgId]);
      await client.query("COMMIT");
      await recordAudit({ actor: { type: "user", id: actorUserId }, orgId, action: "organisation.soft_deleted", entityType: "organisation", entityId: orgId, before: { name: org.name }, after: { deleted: true } }).catch(() => {});
      return { deleted: org.name, soft: true, projects_removed: 0, members_removed: 0 };
    }

    const { rows: paid } = await client.query(
      `SELECT (SELECT status FROM customers WHERE org_id = $1) AS status, (SELECT count(*)::int FROM credit_ledger WHERE org_id = $1 AND kind = 'topup') AS topups`,
      [orgId]
    );
    if (["active", "past_due"].includes(paid[0].status) || paid[0].topups > 0) throw conflict(`${org.name} has a paid subscription or paid credit. Settle it first.`, { code: "paid_billing" });

    // Everyone whose only organisation this is would lose their account with it: refuse and point at merging.
    const { rows: stranded } = await client.query(
      `SELECT u.email FROM users u
        WHERE (u.org_id = $1 OR EXISTS (SELECT 1 FROM org_members m WHERE m.user_id = u.id AND m.org_id = $1))
          AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.user_id = u.id AND m.org_id <> $1 AND m.disabled_at IS NULL)`,
      [orgId]
    );
    if (stranded.length) {
      throw conflict(`${stranded.length} ${stranded.length === 1 ? "person has" : "people have"} no other organisation (${stranded.slice(0, 3).map((s) => s.email).join(", ")}${stranded.length > 3 ? ", and more" : ""}). Merge ${org.name} into another organisation instead, so nobody loses an account.`, { code: "people_would_be_stranded" });
    }
    // Anyone acting in it moves to one they also belong to (the deletion would otherwise remove their account).
    await client.query(
      `UPDATE users u SET org_id = (SELECT m.org_id FROM org_members m WHERE m.user_id = u.id AND m.org_id <> $1 AND m.disabled_at IS NULL ORDER BY m.created_at LIMIT 1)
        WHERE u.org_id = $1`,
      [orgId]
    );
    const { rows: counts } = await client.query("SELECT (SELECT count(*)::int FROM projects WHERE org_id = $1) AS projects, (SELECT count(*)::int FROM org_members WHERE org_id = $1) AS members", [orgId]);
    await client.query("DELETE FROM organizations WHERE id = $1", [orgId]);
    summary = { deleted: org.name, projects_removed: counts[0].projects, members_removed: counts[0].members };
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await recordAudit({ actor: { type: "user", id: actorUserId }, orgId: null, action: "organisation.deleted", entityType: "organisation", entityId: orgId, before: { name: summary.deleted }, after: summary }).catch(() => {});
  return summary;
}

/** Everyone on the platform with the organisations they belong to, for the admin's Users tab. `q` filters by name or email. */
export async function listAllUsers({ q = "", limit = 500 } = {}) {
  const like = `%${String(q || "").trim().toLowerCase().replace(/[%_]/g, "")}%`;
  const rows = await query(
    `SELECT u.id, u.email, u.name, u.role, u.created_at, u.last_login_at, (u.email_verified_at IS NOT NULL) AS email_verified,
            COALESCE((SELECT json_agg(json_build_object('org_id', o.id, 'org', o.name, 'role', m.role, 'suspended', m.disabled_at IS NOT NULL) ORDER BY o.name)
                        FROM org_members m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = u.id), '[]'::json) AS memberships
       FROM users u WHERE ($1 = '%%' OR lower(u.email) LIKE $1 OR lower(u.name) LIKE $1) ORDER BY u.last_login_at DESC NULLS LAST, u.created_at DESC LIMIT $2`,
    [like, Math.min(Math.max(Number(limit) || 500, 1), 2000)]
  );
  return rows.map((r) => ({ ...r, memberships: r.memberships || [] }));
}

/**
 * The owner deletes their own organisation when nobody else is in it (an owner who is the only person cannot leave, so this is the
 * way out). The name is typed to confirm. Their account stays: they move to another organisation they belong to, or get a fresh empty
 * personal one. Refused while other people are in it (transfer ownership, or remove them first) and while paid billing exists.
 */
export async function deleteOwnOrganisation(ctx, confirm) {
  const who = await requireAction(ctx, "organisation.manage");
  if (!who.userId) throw badRequest("Deleting an organisation needs a signed-in owner.");
  const client = await getPool().connect();
  let summary;
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`org:${ctx.orgId}`]);
    const { rows: found } = await client.query("SELECT id, name FROM organizations WHERE id = $1", [ctx.orgId]);
    const org = found[0];
    if (!org) throw notFound("Organisation");
    if (String(confirm || "").trim() !== org.name) throw badRequest("Type the organisation's name exactly to confirm.");
    const { rows: others } = await client.query("SELECT u.email FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1 AND m.user_id <> $2 ORDER BY m.created_at", [ctx.orgId, who.userId]);
    if (others.length) {
      throw conflict(`${others.length} other ${others.length === 1 ? "person is" : "people are"} still in ${org.name}. Remove them, or transfer ownership and leave, before deleting it.`, { code: "organisation_not_empty" });
    }
    const { rows: paid } = await client.query(
      `SELECT (SELECT status FROM customers WHERE org_id = $1) AS status, (SELECT count(*)::int FROM credit_ledger WHERE org_id = $1 AND kind = 'topup') AS topups`,
      [ctx.orgId]
    );
    if (["active", "past_due"].includes(paid[0].status) || paid[0].topups > 0) throw conflict("This organisation has a paid subscription or paid credit. Contact CiteXL to settle it first.", { code: "paid_billing" });

    // The owner keeps their account: another organisation of theirs, or a new empty one.
    const { rows: next } = await client.query("SELECT org_id FROM org_members WHERE user_id = $1 AND org_id <> $2 AND disabled_at IS NULL ORDER BY created_at LIMIT 1", [who.userId, ctx.orgId]);
    let target = next[0]?.org_id;
    let created = false;
    if (!target) {
      const { rows: me } = await client.query("SELECT email, name FROM users WHERE id = $1", [who.userId]);
      const label = me[0]?.name || String(me[0]?.email || "My").split("@")[0];
      const { rows: made } = await client.query("INSERT INTO organizations (name) VALUES ($1) RETURNING id", [`${label}'s workspace`]);
      target = made[0].id;
      await client.query("INSERT INTO org_members (org_id, user_id, role) VALUES ($1,$2,'owner')", [target, who.userId]);
      created = true;
    }
    await client.query("UPDATE users SET org_id = $2 WHERE id = $1", [who.userId, target]);
    const { rows: counts } = await client.query("SELECT count(*)::int AS projects FROM projects WHERE org_id = $1", [ctx.orgId]);
    await client.query("DELETE FROM organizations WHERE id = $1", [ctx.orgId]);
    summary = { deleted: org.name, projects_removed: counts[0].projects, moved_to: target, new_workspace_created: created };
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await recordAudit({ actor: { type: "user", id: who.userId }, orgId: null, action: "organisation.deleted", entityType: "organisation", entityId: ctx.orgId, before: { name: summary.deleted }, after: summary }).catch(() => {});
  return summary;
}

/**
 * Platform admin: delete one person (their email is typed to confirm). Their memberships go. An organisation they were the only person in
 * goes with them (unless it has paid billing); one where other people remain is kept, except when they are its only owner (make someone
 * else an owner first). You cannot delete yourself or another platform admin here.
 */
export async function deleteUser(actorUserId, userId, confirm) {
  const client = await getPool().connect();
  let summary;
  try {
    await client.query("BEGIN");
    const { rows: found } = await client.query("SELECT id, email, name, role FROM users WHERE id = $1 FOR UPDATE", [userId]);
    const user = found[0];
    if (!user) throw notFound("User");
    if (String(user.id) === String(actorUserId)) throw badRequest("You cannot delete your own account here.");
    if (user.role === "admin") throw badRequest("That person runs the platform. Remove their platform role first.");
    if (String(confirm || "").trim().toLowerCase() !== String(user.email).toLowerCase()) throw badRequest("Type the person's email address exactly to confirm.");

    const { rows: memberships } = await client.query(
      `SELECT m.org_id, m.role, o.name,
              (SELECT count(*)::int FROM org_members x WHERE x.org_id = m.org_id AND x.user_id <> m.user_id) AS others,
              (SELECT count(*)::int FROM org_members x WHERE x.org_id = m.org_id AND x.user_id <> m.user_id AND x.role = 'owner') AS other_owners
         FROM org_members m JOIN organizations o ON o.id = m.org_id WHERE m.user_id = $1`,
      [userId]
    );
    const stuck = memberships.filter((m) => m.role === "owner" && m.others > 0 && m.other_owners === 0);
    if (stuck.length) throw conflict(`${user.email} is the only owner of ${stuck.map((s) => s.name).join(", ")}, which still has other people. Make someone else an owner first.`, { code: "sole_owner" });

    const empty = memberships.filter((m) => m.others === 0);
    for (const m of empty) {
      const { rows: paid } = await client.query(
        `SELECT (SELECT status FROM customers WHERE org_id = $1) AS status, (SELECT count(*)::int FROM credit_ledger WHERE org_id = $1 AND kind = 'topup') AS topups`,
        [m.org_id]
      );
      if (["active", "past_due"].includes(paid[0].status) || paid[0].topups > 0) throw conflict(`${m.name} has a paid subscription or paid credit. Settle it first.`, { code: "paid_billing" });
    }
    // Their home organisation must not point at them once they are gone: move anyone else acting in a kept organisation (none: they are the only user row of it).
    await client.query("DELETE FROM org_members WHERE user_id = $1", [userId]);
    const removedOrgs = [];
    for (const m of empty) {
      await client.query("DELETE FROM organizations WHERE id = $1", [m.org_id]);
      removedOrgs.push(m.name);
    }
    await client.query("DELETE FROM users WHERE id = $1", [userId]);
    summary = { deleted: user.email, organisations_removed: removedOrgs, left: memberships.length - empty.length };
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await recordAudit({ actor: { type: "user", id: actorUserId }, orgId: null, action: "user.deleted", entityType: "user", entityId: userId, before: { email: summary.deleted }, after: summary }).catch(() => {});
  return summary;
}

/**
 * Platform admin: delete every organisation that has nobody in it (no members and no user whose current organisation it is), except the
 * one the admin is working in and any with paid billing. The typed phrase is "delete empty". Each goes in its own transaction through
 * deleteOrganisation, so one that cannot be removed is reported and the rest still go.
 */
export async function deleteEmptyOrganisations(actorUserId, exceptOrgId, confirm, { only = null } = {}) {
  if (String(confirm || "").trim().toLowerCase() !== "delete empty") throw badRequest('Type "delete empty" to confirm.');
  const rows = await query(
    `SELECT o.id, o.name FROM organizations o
      WHERE o.id <> COALESCE($1::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
        AND NOT EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = o.id)
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.org_id = o.id)
        AND ($2::uuid[] IS NULL OR o.id = ANY($2::uuid[]))`,
    [exceptOrgId || null, only]
  );
  const deleted = [];
  const skipped = [];
  for (const o of rows) {
    try { await deleteOrganisation(actorUserId, o.id, o.name, { hard: true }); deleted.push(o.name); }
    catch (err) { skipped.push({ name: o.name, reason: err.message }); }
  }
  return { deleted: deleted.length, skipped };
}
