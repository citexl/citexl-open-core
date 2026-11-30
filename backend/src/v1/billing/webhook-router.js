import express, { Router } from "express";
import { hasDatabase } from "../../db/index.js";
import { handleStripeWebhook } from "./webhook.js";

/**
 * POST /api/v1/webhooks/stripe. Mounted in server.js BEFORE express.json(), because the signature is an HMAC of the exact
 * bytes Stripe sent: a parsed-and-reserialised body would never verify. Authentication is the signature, not a session.
 */
export const stripeWebhookRouter = Router();

stripeWebhookRouter.post("/stripe", express.raw({ type: () => true, limit: "1mb" }), async (req, res) => {
  if (!hasDatabase()) return res.status(503).json({ error: { code: "unavailable", message: "The database is not configured." } });
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === "string" ? req.body : "");
  const { status, body } = await handleStripeWebhook({ rawBody, signature: req.headers["stripe-signature"] });
  res.status(status).json(body);
});
