import { Router } from "express";
import { adminStats, listOrganizations, listProjects } from "../lib/projects.js";
import { requireUser } from "../middleware/session.js";
import { listPlatformSettings, setPlatformSetting, clearPlatformSetting } from "../v1/data/platform-settings.js";
import { query, one } from "../db/index.js";
import { recordAudit } from "../v1/core/audit.js";
import { FEATURES, FEATURE_KEYS, featureMap } from "../v1/core/features.js";
import { getOrgCap, setOrgCap, clearOrgCap, ownOrgCap, totalSpend, currentPeriod } from "../v1/core/usage.js";
import { getDefaults, setDefaults, getServiceDefaults, setServiceDefault, setOrgServiceCap, SERVICES, SERVICE_KEYS } from "../v1/core/defaults.js";
import { servicesWithSpend } from "../v1/services/org-settings.js";
import { mergeOrganisations } from "../v1/services/org-merge.js";
import { deleteOrganisation, listAllUsers, deleteUser, deleteEmptyOrganisations } from "../v1/services/org-lifecycle.js";
import { getLimits, setLimits } from "../v1/core/limits.js";
import { creditOverview, adjustCredit } from "../v1/services/billing-admin.js";

export const adminRouter = Router();
adminRouter.use(requireUser);

function requireAdmin(req, res, next) {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Admins only." });
  next();
}
adminRouter.use(requireAdmin);

/** Platform settings (the Meta app CiteXL signs customers in with). Admin only; secret values are never returned. */
adminRouter.get("/settings", async (req, res) => {
  res.json({ settings: await listPlatformSettings() });
});
adminRouter.put("/settings/:key", async (req, res) => {
  try {
    await setPlatformSetting(req.params.key, req.body?.value, req.user.id);
    res.json({ settings: await listPlatformSettings() });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});
adminRouter.delete("/settings/:key", async (req, res) => {
  try {
    await clearPlatformSetting(req.params.key);
    res.json({ settings: await listPlatformSettings() });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

adminRouter.get("/stats", async (req, res) => {
  res.json({ stats: await adminStats() });
});

adminRouter.get("/organizations", async (req, res) => {
  res.json({ organizations: await listOrganizations() });
});

/** One organisation: who is in it, its projects, and whether it is suspended. */
adminRouter.get("/organizations/:id", async (req, res) => {
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(404).json({ error: "Organisation not found." });
  const org = await one("SELECT id, name, created_at, suspended_at, deleted_at FROM organizations WHERE id = $1", [req.params.id]);
  if (!org) return res.status(404).json({ error: "Organisation not found." });
  const members = await query(
    `SELECT u.id AS user_id, u.email, u.name, m.role, m.disabled_at, m.created_at AS joined_at, u.last_login_at
       FROM org_members m JOIN users u ON u.id = m.user_id WHERE m.org_id = $1
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END, m.created_at`,
    [org.id]
  );
  const projects = await query(
    `SELECT p.id, p.name, p.url, p.created_at,
            0 AS audit_count, NULL::int AS last_seo
       FROM projects p WHERE p.org_id = $1 ORDER BY p.created_at DESC`,
    [org.id]
  );
  const spent = await totalSpend(org.id);
  const cap = await getOrgCap(org.id);
  res.json({
    organization: org, members, projects,
    features: FEATURES.map((f) => ({ key: f.key, label: f.label, pages: f.pages })),
    feature_state: await featureMap(org.id),
    spend: { period: currentPeriod(), cap_usd: cap, own_cap_usd: await ownOrgCap(org.id), spent_usd: Math.round(spent * 100) / 100 },
    limits: await getLimits(org.id),
    services: await servicesWithSpend(org.id),
    credit: await creditOverview(org.id, 20),
  });
});

/** How many websites and people the organisation may have. An empty value means no limit. */
adminRouter.post("/organizations/:id/limits", async (req, res) => {
  if (!(await one("SELECT 1 AS x FROM organizations WHERE id = $1", [req.params.id]))) return res.status(404).json({ error: "Organisation not found." });
  try {
    res.json({ limits: await setLimits(req.params.id, { max_projects: req.body?.max_projects, max_members: req.body?.max_members }, req.user.id) });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

/** Add or remove credit by hand, with a note. The ledger and the activity log record who did it. */
adminRouter.post("/organizations/:id/credit", async (req, res) => {
  try {
    res.json(await adjustCredit(req.user.id, req.params.id, req.body?.amount_usd, req.body?.note));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

/** Delete an organisation for good (its name must be typed). Refused while paid billing exists or someone would be left with no organisation. */
adminRouter.post("/organizations/:id/delete", async (req, res) => {
  try {
    res.json(await deleteOrganisation(req.user.id, req.params.id, req.body?.confirm));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

/** Delete every organisation with nobody in it (phrase "delete empty"). Not the admin's own, and not one with paid billing. */
adminRouter.post("/organizations/delete-empty", async (req, res) => {
  try {
    res.json(await deleteEmptyOrganisations(req.user.id, req.user.org_id, req.body?.confirm));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

/** Delete one person (their email is typed to confirm). An organisation only they were in goes with them. */
adminRouter.post("/users/:id/delete", async (req, res) => {
  try {
    res.json(await deleteUser(req.user.id, req.params.id, req.body?.confirm));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

/** Everyone on the platform, with their organisations, last sign-in and whether their email is confirmed. */
adminRouter.get("/users", async (req, res) => {
  res.json({ users: await listAllUsers({ q: req.query.q, limit: req.query.limit }) });
});

/** Turn a page (feature) on or off for one organisation. Everything is on until turned off. */
adminRouter.post("/organizations/:id/features", async (req, res) => {
  const feature = String(req.body?.feature || "");
  if (!FEATURE_KEYS.includes(feature)) return res.status(400).json({ error: "Unknown feature." });
  if (!(await one("SELECT 1 AS x FROM organizations WHERE id = $1", [req.params.id]))) return res.status(404).json({ error: "Organisation not found." });
  const enabled = Boolean(req.body?.enabled);
  await query(
    `INSERT INTO org_features (org_id, feature, enabled, updated_by) VALUES ($1,$2,$3,$4)
     ON CONFLICT (org_id, feature) DO UPDATE SET enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [req.params.id, feature, enabled, req.user.id]
  );
  await recordAudit({ actor: { type: "user", id: req.user.id }, orgId: req.params.id, action: enabled ? "feature.enabled" : "feature.disabled", entityType: "organisation", entityId: req.params.id, after: { feature } }).catch(() => {});
  res.json({ feature_state: await featureMap(req.params.id) });
});

/** What every organisation gets until it has its own value: websites, people, the monthly cap, and a cap per service. */
adminRouter.get("/defaults", async (_req, res) => {
  res.json({ defaults: await getDefaults(), services: SERVICES.map((s) => ({ key: s.key, label: s.label })), service_caps: await getServiceDefaults() });
});

adminRouter.post("/defaults", async (req, res) => {
  try {
    const b = req.body || {};
    await setDefaults({ max_projects: b.max_projects, max_members: b.max_members, monthly_cap_usd: b.monthly_cap_usd }, req.user.id);
    for (const key of SERVICE_KEYS) if (b.service_caps && key in b.service_caps) await setServiceDefault(key, b.service_caps[key], req.user.id);
    await recordAudit({ actor: { type: "user", id: req.user.id }, orgId: null, action: "platform.defaults_changed", entityType: "platform", entityId: "defaults", after: { defaults: await getDefaults(), service_caps: await getServiceDefaults() } }).catch(() => {});
    res.json({ defaults: await getDefaults(), service_caps: await getServiceDefaults() });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

/** One organisation's own cap for one service. An empty amount goes back to the default. */
adminRouter.post("/organizations/:id/service-caps", async (req, res) => {
  if (!(await one("SELECT 1 AS x FROM organizations WHERE id = $1", [req.params.id]))) return res.status(404).json({ error: "Organisation not found." });
  try {
    await setOrgServiceCap(req.params.id, String(req.body?.service || ""), req.body?.cap_usd, req.user.id);
    res.json({ services: await servicesWithSpend(req.params.id) });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

adminRouter.post("/organizations/:id/spend-cap", async (req, res) => {
  if (req.body?.cap_usd === "" || req.body?.cap_usd === null) {
    if (!(await one("SELECT 1 AS x FROM organizations WHERE id = $1", [req.params.id]))) return res.status(404).json({ error: "Organisation not found." });
    await clearOrgCap(req.params.id);
    return res.json({ cap_usd: await getOrgCap(req.params.id), own_cap_usd: null });
  }
  const cap = Number(req.body?.cap_usd);
  if (!Number.isFinite(cap) || cap < 0 || cap > 100000) return res.status(400).json({ error: "The cap is an amount in dollars between 0 and 100,000." });
  if (!(await one("SELECT 1 AS x FROM organizations WHERE id = $1", [req.params.id]))) return res.status(404).json({ error: "Organisation not found." });
  await setOrgCap(req.params.id, Math.round(cap * 100) / 100);
  res.json({ cap_usd: Math.round(cap * 100) / 100 });
});

/** Merge this organisation into another (it is removed afterwards). The old organisation's name must be typed to confirm. */
adminRouter.post("/organizations/:id/merge", async (req, res) => {
  const from = await one("SELECT id, name FROM organizations WHERE id = $1", [req.params.id]);
  if (!from) return res.status(404).json({ error: "Organisation not found." });
  if (String(req.body?.confirm || "").trim() !== from.name) return res.status(400).json({ error: "Type the name of the organisation being merged to confirm." });
  try {
    res.json(await mergeOrganisations(req.user.id, from.id, String(req.body?.into || "")));
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

adminRouter.post("/organizations/:id/rename", async (req, res) => {
  const name = String(req.body?.name || "").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 80) return res.status(400).json({ error: "The name must be 2 to 80 characters." });
  const row = await one("UPDATE organizations SET name = $2 WHERE id = $1 RETURNING id, name", [req.params.id, name]);
  if (!row) return res.status(404).json({ error: "Organisation not found." });
  await recordAudit({ actor: { type: "user", id: req.user.id }, orgId: row.id, action: "organisation.renamed", entityType: "organisation", entityId: row.id, after: { name } }).catch(() => {});
  res.json({ organization: row });
});

/** A suspended organisation cannot be used by anyone in it (platform admins excepted) until restored. */
for (const [path, suspend] of [["suspend", true], ["restore", false]]) {
  adminRouter.post(`/organizations/:id/${path}`, async (req, res) => {
    const row = await one("UPDATE organizations SET suspended_at = $2, deleted_at = CASE WHEN $3 THEN deleted_at ELSE NULL END WHERE id = $1 RETURNING id, name, suspended_at", [req.params.id, suspend ? new Date() : null, suspend]);
    if (!row) return res.status(404).json({ error: "Organisation not found." });
    await recordAudit({ actor: { type: "user", id: req.user.id }, orgId: row.id, action: suspend ? "organisation.suspended" : "organisation.restored", entityType: "organisation", entityId: row.id, after: { suspended: suspend } }).catch(() => {});
    res.json({ organization: row });
  });
}

adminRouter.get("/projects", async (req, res) => {
  res.json({ projects: await listProjects(req.user, { everyClient: true }) });
});
