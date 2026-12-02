import { Router } from "express";
import { requireUser } from "../middleware/session.js";
import { listPlans, savePlan, syncPlanToStripe, listCoupons, createCoupon, updateCoupon, syncCouponToStripe, listOffers, saveOffer, deleteOffer, listGrants, grantPlan, revokeGrant } from "../v1/billing/plans-db.js";
import { stripeConfigured } from "../v1/billing/stripe.js";
import { query } from "../db/index.js";

/**
 * Platform admin: the plans, coupons, offers and grants that billing runs on. Everything here is data an admin edits in the app, and
 * "Sync to Stripe" links a plan or coupon to Stripe by id. Mounted at /api/admin.
 */
export const adminPlansRouter = Router();
adminPlansRouter.use(requireUser);
adminPlansRouter.use((req, res, next) => (req.user.role === "admin" ? next() : res.status(403).json({ error: "Admins only." })));

/** Runs a handler and answers with its result, or with the typed error as {error, code, details}. */
const handle = (fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    res.status(err.status && err.status < 600 ? err.status : 400).json({ error: err.message, code: err.code, details: err.details });
  }
};

/* ----- plans ----- */
adminPlansRouter.get("/plans", handle(async () => ({ stripe_configured: stripeConfigured(), plans: await listPlans({ all: true }) })));
adminPlansRouter.post("/plans", handle(async (req) => ({ plan: await savePlan(req.body?.id, req.body, req.user.id, { create: true }) })));
adminPlansRouter.put("/plans/:id", handle(async (req) => ({ plan: await savePlan(req.params.id, req.body, req.user.id) })));
// The app talks to the backend with GET and POST only, so each change is also available as a POST.
adminPlansRouter.post("/plans/:id/save", handle(async (req) => ({ plan: await savePlan(req.params.id, req.body, req.user.id) })));
adminPlansRouter.post("/plans/:id/sync", handle(async (req) => ({ synced: await syncPlanToStripe(req.params.id, req.user.id) })));

/* ----- coupons ----- */
adminPlansRouter.get("/coupons", handle(async () => ({ stripe_configured: stripeConfigured(), coupons: await listCoupons() })));
adminPlansRouter.post("/coupons", handle(async (req) => ({ coupon: await createCoupon(req.body, req.user.id) })));
adminPlansRouter.put("/coupons/:id", handle(async (req) => ({ coupon: await updateCoupon(req.params.id, req.body, req.user.id) })));
adminPlansRouter.post("/coupons/:id/save", handle(async (req) => ({ coupon: await updateCoupon(req.params.id, req.body, req.user.id) })));
adminPlansRouter.post("/coupons/:id/sync", handle(async (req) => ({ synced: await syncCouponToStripe(req.params.id, req.user.id) })));

/* ----- offers: banners, pop-ups and limit prompts ----- */
adminPlansRouter.get("/offers", handle(async () => ({ offers: await listOffers() })));
adminPlansRouter.post("/offers", handle(async (req) => ({ offer: await saveOffer(null, req.body, req.user.id) })));
adminPlansRouter.put("/offers/:id", handle(async (req) => ({ offer: await saveOffer(req.params.id, req.body, req.user.id) })));
adminPlansRouter.post("/offers/:id/save", handle(async (req) => ({ offer: await saveOffer(req.params.id, req.body, req.user.id) })));
adminPlansRouter.post("/offers/:id/delete", handle(async (req) => ({ deleted: await deleteOffer(req.params.id, req.user.id) })));
adminPlansRouter.delete("/offers/:id", handle(async (req) => ({ deleted: await deleteOffer(req.params.id, req.user.id) })));

/* ----- grants: a plan given to one organisation for a time ----- */
adminPlansRouter.get("/grants", handle(async (req) => ({ grants: await listGrants({ orgId: req.query.org_id || null, activeOnly: req.query.all !== "1" }) })));
adminPlansRouter.post("/organizations/:id/grant", handle(async (req) => ({ grant: await grantPlan(req.params.id, req.body?.plan_id, { days: req.body?.days, endsAt: req.body?.ends_at, reason: req.body?.reason }, req.user.id) })));
adminPlansRouter.post("/grants/:id/revoke", handle(async (req) => ({ grant: await revokeGrant(req.params.id, req.user.id) })));

/** What the plans admin shows next to the editable tables: how many organisations are on each plan. */
adminPlansRouter.get("/plans-summary", handle(async () => ({
  by_plan: await query("SELECT COALESCE(plan_id, 'free') AS plan_id, status, count(*)::int AS orgs FROM customers GROUP BY 1, 2 ORDER BY 1, 2"),
})));
