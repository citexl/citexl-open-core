import { z } from "zod";
import { defineRoute } from "../core/registry.js";
import { integrationsOverview, setOrgApiAccess, setProjectApiAccess } from "../services/integrations.js";

// No `tool` on these: they manage who may use the tools, so Claude itself cannot change them.

defineRoute({
  method: "get",
  path: "/integrations",
  group: "Team",
  entity: "organisation",
  summary: "How Claude (MCP) and n8n reach this organisation: the access switches, the tools, the websites they may reach. Owner or admin.",
  handler: (ctx) => integrationsOverview(ctx),
});

defineRoute({
  method: "post",
  path: "/integrations/access",
  group: "Team",
  entity: "organisation",
  summary: "Switch API, MCP and automation access on or off for the whole organisation. Owner or admin.",
  input: z.object({ enabled: z.union([z.boolean(), z.string()]) }),
  handler: (ctx, input) => setOrgApiAccess(ctx, input.enabled === true || input.enabled === "1" || input.enabled === "true"),
});

defineRoute({
  method: "post",
  path: "/projects/:id/api-access",
  group: "Team",
  entity: "project",
  summary: "Allow or stop API keys (Claude over MCP, n8n) reaching one website. Owner or admin.",
  input: z.object({ id: z.string(), enabled: z.union([z.boolean(), z.string()]) }),
  handler: (ctx, input) => setProjectApiAccess(ctx, input.id, input.enabled === true || input.enabled === "1" || input.enabled === "true"),
});
