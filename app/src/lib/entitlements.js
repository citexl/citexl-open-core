import { backend } from "./backend.js";

/**
 * What the organisation's plan allows and how much is used (GET /api/v1/billing/entitlements). Never throws: a failure is null, and
 * a page then simply shows nothing about plans. `enforced` is false while billing is off, so nothing is ever disabled in that case.
 */
export async function loadEntitlements(cookie) {
  try {
    const r = await backend.get("/api/v1/billing/entitlements", cookie);
    return r.ok ? r.data : null;
  } catch {
    return null;
  }
}

/** True when nothing more of `key` (websites, members, keywords, ai_answers, email_reveals) fits the plan. People count open invitations too. */
export function isFull(e, key) {
  const it = e?.enforced ? e.items?.[key] : null;
  if (!it || it.limit === null || it.limit === undefined) return false;
  return it.used + (key === "members" ? it.invited || 0 : 0) >= it.limit;
}

/** "3 of 5", or "No limit". */
export function usedOf(it) {
  if (!it) return "";
  return it.limit === null || it.limit === undefined ? `${it.used} (no limit)` : `${it.used} of ${it.limit}`;
}

/** One sentence for a thing that is full, naming the plan and what to do. */
export function fullText(e, key) {
  const it = e?.items?.[key];
  const plan = e?.plan?.name || "current";
  const who = e?.can_manage_billing ? "Upgrade your plan to add more." : "Ask the organisation owner to upgrade the plan.";
  if (key === "websites") return `The ${plan} plan includes ${it.limit} website${it.limit === 1 ? "" : "s"} and you have ${it.used}. ${who}`;
  if (key === "members") return `The ${plan} plan includes ${it.limit} ${it.limit === 1 ? "person" : "people"} (${it.used} in${it.invited ? `, ${it.invited} invited` : ""}). ${who}`;
  return `The ${plan} plan limit was reached. ${who}`;
}
