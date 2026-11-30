import { query, one } from "../../db/index.js";
import { badRequest } from "../core/errors.js";
import { requireAction } from "../billing/org.js";
import { FEATURES, featureMapFor } from "../core/features.js";
import { getOrgCap, setOrgCap, totalSpend, currentPeriod, serviceSpend } from "../core/usage.js";
import { serviceCaps, setOrgServiceCap, serviceLabel } from "../core/defaults.js";
import { getLimits } from "../core/limits.js";

/**
 * The organisation's own settings page: general preferences, this month's spend against its cap, and which pages it has.
 * Everyone in the organisation can read it; owners and admins change the preferences, only the owner changes the cap, and only the
 * platform turns features on or off (see routes/admin.js).
 */

const round = (n) => Math.round(n * 100) / 100;
const validTimezone = (tz) => {
  try { new Intl.DateTimeFormat("en", { timeZone: tz }); return true; } catch { return false; }
};

export async function organisationOverview(ctx) {
  const who = await requireAction(ctx, "members.view");
  const org = await one("SELECT id, name, created_at, settings FROM organizations WHERE id = $1", [ctx.orgId]);
  const flags = await featureMapFor(ctx); // for the person asking: what the organisation has, minus anything switched off for them
  const [cap, spent] = await Promise.all([getOrgCap(ctx.orgId), totalSpend(ctx.orgId)]);
  return {
    organisation: { id: org.id, name: org.name, created_at: org.created_at },
    settings: { country: org.settings?.country || "", timezone: org.settings?.timezone || "", logo_url: org.settings?.logo_url || "", brand_color: org.settings?.brand_color || "" },
    features: FEATURES.map((f) => ({ key: f.key, label: f.label, pages: f.pages, enabled: flags[f.key] })),
    spend: { period: currentPeriod(), cap_usd: cap, spent_usd: round(spent), remaining_usd: round(Math.max(0, cap - spent)), over_cap: spent > cap },
    limits: await getLimits(ctx.orgId),
    services: await servicesWithSpend(ctx.orgId),
    your_role: who.role,
    can_edit_settings: ["owner", "admin"].includes(who.role),
    can_edit_cap: who.role === "owner",
  };
}

/** Each service with its monthly cap (the organisation's own, else the CiteXL default, else none) and what it has used this month. */
export async function servicesWithSpend(orgId) {
  const caps = await serviceCaps(orgId);
  return Promise.all(caps.map(async (s) => ({ ...s, spent_usd: round(await serviceSpend(orgId, s.key)) })));
}

/** Country (two letters, used as the market of new projects) and timezone (used to show dates). Owner or admin. */
export async function setOrgSettings(ctx, { country, timezone, logo_url, brand_color }) {
  await requireAction(ctx, "organisation.settings");
  const next = {};
  if (country !== undefined) {
    const c = String(country || "").trim().toUpperCase();
    if (c && !/^[A-Z]{2}$/.test(c)) throw badRequest("Use a two-letter country code such as IN or US.");
    next.country = c;
  }
  if (timezone !== undefined) {
    const tz = String(timezone || "").trim();
    if (tz && !validTimezone(tz)) throw badRequest("That is not a known timezone. Use a name such as Asia/Kolkata or America/New_York.");
    next.timezone = tz;
  }
  if (logo_url !== undefined) {
    const u = String(logo_url || "").trim();
    if (u && !/^https:\/\/[^\s]+$/i.test(u)) throw badRequest("The logo is the address of an image, starting with https://.");
    next.logo_url = u.slice(0, 500);
  }
  if (brand_color !== undefined) {
    const c = String(brand_color || "").trim();
    if (c && !/^#[0-9a-fA-F]{6}$/.test(c)) throw badRequest("The brand colour is a hex colour such as #0f5fd7.");
    next.brand_color = c;
  }
  const before = await one("SELECT settings FROM organizations WHERE id = $1", [ctx.orgId]);
  await query("UPDATE organizations SET settings = settings || $2::jsonb WHERE id = $1", [ctx.orgId, JSON.stringify(next)]);
  await ctx.audit({ action: "organisation.settings_changed", entityType: "organisation", entityId: ctx.orgId, before: before?.settings || {}, after: next });
  return { settings: { country: "", timezone: "", ...(before?.settings || {}), ...next } };
}

/** The monthly spend cap. Paid jobs are parked once the month's spend would pass it. Owner only. */
export async function setSpendCap(ctx, capUsd) {
  await requireAction(ctx, "spend.cap");
  const cap = Number(capUsd);
  if (!Number.isFinite(cap) || cap < 0 || cap > 100000) throw badRequest("The cap is an amount in dollars between 0 and 100,000.");
  const before = await getOrgCap(ctx.orgId);
  await setOrgCap(ctx.orgId, round(cap));
  await ctx.audit({ action: "organisation.spend_cap_changed", entityType: "organisation", entityId: ctx.orgId, before: { cap_usd: before }, after: { cap_usd: round(cap) } });
  return { cap_usd: round(cap), spent_usd: round(await totalSpend(ctx.orgId)) };
}

/**
 * Monthly cap for one service. Owner only. An empty amount goes back to the CiteXL default. A service cap can only lower what is spent
 * on that service: the organisation's overall monthly cap still applies to everything together.
 */
export async function setServiceCap(ctx, service, capUsd) {
  await requireAction(ctx, "spend.cap");
  const before = (await serviceCaps(ctx.orgId)).find((s) => s.key === service);
  await setOrgServiceCap(ctx.orgId, service, capUsd, ctx.actor?.type === "user" ? ctx.actor.id : null);
  const after = (await serviceCaps(ctx.orgId)).find((s) => s.key === service);
  await ctx.audit({ action: "organisation.service_cap_changed", entityType: "organisation", entityId: ctx.orgId, before: { service: serviceLabel(service), cap_usd: before?.cap_usd ?? null }, after: { service: serviceLabel(service), cap_usd: after?.cap_usd ?? null } });
  return { services: await servicesWithSpend(ctx.orgId) };
}
