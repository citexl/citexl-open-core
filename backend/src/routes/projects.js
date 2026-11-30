import { Router } from "express";
import { findProjectBySite, cleanSiteName, isSiteConflict } from "../lib/site-key.js";
import { requireUser } from "../middleware/session.js";
import { listProjects, getProject, createProject } from "../lib/projects.js";
import { userProjectLevel } from "../v1/core/access.js";
import { assertRoomForProject } from "../v1/core/limits.js";

export const projectsRouter = Router();
projectsRouter.use(requireUser);

projectsRouter.get("/", async (req, res) => {
  res.json({ projects: await listProjects(req.user) });
});

projectsRouter.post("/", async (req, res) => {
  try {
    const rawUrl = String(req.body?.url || req.body?.domain || "").trim();
    if (!rawUrl) return res.status(400).json({ error: "Website URL is required." });
    const existing = await findProjectBySite(req.user.org_id, rawUrl);
    if (existing) return res.json({ project: existing, existed: true });
    await assertRoomForProject(req.user.org_id);
    const name = String(req.body?.name || "").trim() || cleanSiteName(rawUrl);
    const project = await createProject(req.user, { url: rawUrl, name });
    res.json({ project, existed: false });
  } catch (err) {
    if (isSiteConflict(err)) return res.status(409).json({ error: "A project for that site already exists." });
    res.status(err.status || 400).json({ error: err.message });
  }
});

projectsRouter.get("/:id", async (req, res) => {
  const project = await getProject(req.user, req.params.id);
  if (!project) return res.status(404).json({ error: "Project not found." });
  const level = await userProjectLevel({ orgId: req.user.org_id, actor: { type: "user", id: req.user.id }, orgRole: req.user.org_role }, project.id);
  res.json({ project, level });
});
