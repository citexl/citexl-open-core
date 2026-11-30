import { z } from "zod";
import { defineRoute } from "../core/registry.js";
import { createProject, getOverview, listProjects } from "../services/projects.js";
import { archiveProject, restoreProject, deleteProject, archivedProjects } from "../services/project-manage.js";

defineRoute({
  method: "post",
  path: "/projects",
  tool: "create_project",
  group: "Projects",
  summary: "Create a project from a domain or URL. Idempotent per domain.",
  entity: "project",
  input: z.object({
    domain: z.string().optional(),
    url: z.string().optional(),
    name: z.string().optional(),
  }),
  handler: (ctx, input) => createProject(ctx, input),
});

defineRoute({
  method: "get",
  path: "/projects",
  tool: "list_projects",
  group: "Projects",
  summary: "List this organisation's projects with their ids and domains. Start here to find a project; every other project tool accepts the id or the domain (for example example.com).",
  handler: (ctx) => listProjects(ctx),
});

defineRoute({
  method: "get",
  path: "/projects/:id/overview",
  tool: "get_overview",
  group: "Projects",
  summary: "A short overview of a project: how many pages have been crawled and the state of the latest crawl. id may be the project id or its domain, for example example.com.",
  input: z.object({ id: z.string() }),
  handler: (ctx, input) => getOverview(ctx, input.id),
});

/* ---------- looking after old websites (owners and admins; REST only, no agent tools for deleting) ---------- */

defineRoute({
  method: "get",
  path: "/projects-archived",
  group: "Projects",
  summary: "The organisation's archived projects, newest archived first. Owners and admins.",
  handler: (ctx) => archivedProjects(ctx),
});

defineRoute({
  method: "post",
  path: "/projects/:id/archive",
  group: "Projects",
  entity: "project",
  summary: "Archive a project: hidden from lists and from members and viewers, read-only, and its schedules stop. Owners and admins.",
  input: z.object({ id: z.string() }),
  handler: (ctx, input) => archiveProject(ctx, input.id),
});

defineRoute({
  method: "post",
  path: "/projects/:id/restore",
  group: "Projects",
  entity: "project",
  summary: "Bring an archived project back (it counts toward the organisation's website limit again). Owners and admins.",
  input: z.object({ id: z.string() }),
  handler: (ctx, input) => restoreProject(ctx, input.id),
});

defineRoute({
  method: "post",
  path: "/projects/:id/delete",
  group: "Projects",
  entity: "project",
  summary: "Delete a project for good, with everything under it. The project's name must be typed in confirm. Owners and admins.",
  input: z.object({ id: z.string(), confirm: z.string() }),
  handler: (ctx, input) => deleteProject(ctx, input.id, input.confirm),
});
