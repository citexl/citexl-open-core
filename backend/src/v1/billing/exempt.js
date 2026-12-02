import { one } from "../../db/index.js";
import { billingConfig, isExempt } from "./pricing.js";

/**
 * Internal organisations: never charged, metered or limited. Two ways in: the environment list (BILLING_EXEMPT_ORG_IDS, kept for
 * emergencies) and the "internal account" setting a platform admin turns on for an organisation (customers.billing_exempt). Every real
 * customer pays through Stripe, as before.
 */
export async function orgIsExempt(orgId, cfg = billingConfig()) {
  if (!orgId) return false;
  if (isExempt(orgId, cfg)) return true;
  try {
    const row = await one("SELECT billing_exempt FROM customers WHERE org_id = $1", [orgId]);
    return Boolean(row?.billing_exempt);
  } catch {
    return false; // the column is not installed yet: nobody is internal
  }
}
