import { Router } from "express";
import { createApiKey, listApiKeys, revokeApiKey, listKeyActivity } from "../lib/api-keys.js";
import { requireUser } from "../middleware/session.js";

export const apiKeysRouter = Router();
apiKeysRouter.use(requireUser);
// API keys reach every project of the organisation, so only an owner or admin may see, make or revoke them.
apiKeysRouter.use((req, res, next) => {
  if (req.user.role !== "admin" && !["owner", "admin"].includes(req.user.org_role || "owner")) {
    return res.status(403).json({ error: "Only an owner or admin can manage API keys." });
  }
  next();
});

apiKeysRouter.get("/", async (req, res) => {
  res.json({ keys: await listApiKeys(req.user), activity: await listKeyActivity(req.user, 15) });
});

apiKeysRouter.post("/", async (req, res) => {
  try {
    const created = await createApiKey(req.user, req.body?.name || "n8n automation", req.body?.scope || "read_write");
    res.json({ key: created });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

apiKeysRouter.post("/:id/revoke", async (req, res) => {
  try {
    await revokeApiKey(req.user, req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});
