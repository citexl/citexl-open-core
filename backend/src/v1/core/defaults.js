import { query, one } from "../../db/index.js";
import { badRequest } from "./errors.js";

export const SERVICES = [];
export const serviceOf = () => null;
export const serviceCaps = async () => [];

export async function getDefaults() {
  const row = await one("SELECT max_projects, max_members, monthly_cap_usd FROM platform_defaults WHERE id = 1").catch(() => null);
  return {
    max_projects: row?.max_projects ?? null,
    max_members: row?.max_members ?? null,
    monthly_cap_usd: row?.monthly_cap_usd != null ? Number(row.monthly_cap_usd) : Number(process.env.DEFAULT_ORG_MONTHLY_CAP_USD || 25),
  };
}

export async function setDefaults({ max_projects, max_members, monthly_cap_usd }) {
  const cap = monthly_cap_usd != null ? Number(monthly_cap_usd) : 25;
  if (!Number.isFinite(cap) || cap < 0) throw badRequest("monthly_cap_usd must be >= 0.");
  await query(
    "INSERT INTO platform_defaults (id, max_projects, max_members, monthly_cap_usd) VALUES (1,$1,$2,$3) ON CONFLICT (id) DO UPDATE SET max_projects=$1, max_members=$2, monthly_cap_usd=$3",
    [max_projects ?? null, max_members ?? null, cap]
  );
  return getDefaults();
}

// Per-service spend caps are not part of the open-core edition: there are no outside services to cap. These keep the shape the admin and
// organisation routes expect, with nothing in it, and refuse to set a cap.
export const SERVICE_KEYS = [];
export const serviceLabel = (key) => String(key || "");
export const getServiceDefaults = async () => ({});
export async function setServiceDefault() {
  throw badRequest("Per-service caps are not part of the open-core edition.");
}
export async function setOrgServiceCap() {
  throw badRequest("Per-service caps are not part of the open-core edition.");
}
