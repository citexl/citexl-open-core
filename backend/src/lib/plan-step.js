/* New organisations are asked to pick a plan (Free included) right after sign-up, but only where billing is switched on. Without billing there is
   nothing to choose, and the open-source build has no plan screen, so the flag is never set there. */
export const planStepOn = () => ["true", "1", "yes"].includes(String(process.env.BILLING_ENABLED || "").trim().toLowerCase());

/** The settings a new organisation starts with. `named` is false when the owner has not named it yet (sign-in with Google). */
export function newOrgSettings({ named }) {
  const s = {};
  if (!named) s.setup_pending = true;
  if (planStepOn()) s.plan_pending = true;
  return JSON.stringify(s);
}
