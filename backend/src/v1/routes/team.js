import { z } from "zod";
import { defineRoute } from "../core/registry.js";
import {
  createInvitation,
  revokeInvitation,
  changeRole,
  removeMember,
  listOrganisations,
  switchOrganisation,
  previewInvitation,
  acceptInvitation,
} from "../billing/org.js";
import {
  teamOverview,
  projectAccess,
  setProjectAccess,
  removeProjectAccess,
  memberProjects,
  setMemberProjects,
  resendInvitation,
  createOrganisation,
  renameOrganisation,
  setupOrganisation,
  setMemberFeatures,
  transferOwnership,
  setMemberStatus,
  domainRules,
  setDomainRule,
  removeDomainRule,
  activity,
} from "../services/team.js";
import { organisationOverview, setOrgSettings, setSpendCap, setServiceCap } from "../services/org-settings.js";
import { SERVICE_KEYS } from "../core/defaults.js";
import { listCustomRoles, createCustomRole, deleteCustomRole, assignCustomRole } from "../services/custom-roles.js";
import { rolesOverview, bulkSetRole } from "../services/roles.js";
import { spendOverview, creditOverview } from "../services/billing-admin.js";
import { deleteOwnOrganisation } from "../services/org-lifecycle.js";

/**
 * Team: members, invitations, roles, sharing projects, switching and creating organisations. REST only (no MCP tools): inviting
 * and removing people is a decision for a signed-in person, not something to hand to an agent by default.
 */

const grants = z.array(z.object({ project_id: z.string(), role: z.enum(["editor", "viewer"]).optional() })).max(200);

defineRoute({
  method: "get",
  path: "/team",
  group: "Team",
  summary: "Members of the organisation with their roles and how many projects each reaches, pending invitations (owners and admins), the projects that can be shared, and your own role.",
  handler: (ctx) => teamOverview(ctx),
});

defineRoute({
  method: "post",
  path: "/team/invitations",
  group: "Team",
  entity: "invitation",
  summary: "Invite someone by email as admin, member or viewer. For a member or viewer, project_grants lists the projects they get ({project_id, role editor|viewer}); owners and admins reach every project. The email carries a link that works once and expires.",
  input: z.object({ email: z.string(), role: z.enum(["admin", "member", "viewer"]).default("member"), project_grants: grants.optional() }),
  handler: (ctx, input) => createInvitation(ctx, input),
});

defineRoute({
  method: "post",
  path: "/team/invitations/:id/revoke",
  group: "Team",
  entity: "invitation",
  summary: "Withdraw a pending invitation; its link stops working.",
  input: z.object({ id: z.string() }),
  handler: (ctx, input) => revokeInvitation(ctx, input.id),
});

defineRoute({
  method: "post",
  path: "/team/invitations/:id/resend",
  group: "Team",
  entity: "invitation",
  summary: "Send a pending invitation again with a fresh link and a fresh expiry (the earlier link stops working).",
  input: z.object({ id: z.string() }),
  handler: (ctx, input) => resendInvitation(ctx, input.id),
});

defineRoute({
  method: "post",
  path: "/team/members/:user_id/role",
  group: "Team",
  entity: "member",
  summary: "Change a member's role (owner, admin, member or viewer). Only an owner can; the organisation always keeps at least one owner.",
  input: z.object({ user_id: z.string(), role: z.enum(["owner", "admin", "member", "viewer"]) }),
  handler: (ctx, input) => changeRole(ctx, input.user_id, input.role),
});

defineRoute({
  method: "post",
  path: "/team/members/:user_id/remove",
  group: "Team",
  entity: "member",
  allowViewer: true, // a viewer may remove themselves (leave)
  summary: "Remove a member from the organisation. Owners remove anyone, admins remove members and viewers, anyone may remove themselves.",
  input: z.object({ user_id: z.string() }),
  handler: (ctx, input) => removeMember(ctx, input.user_id),
});

defineRoute({
  method: "get",
  path: "/team/members/:user_id/projects",
  group: "Team",
  summary: "The projects one member can reach and their level on each, with every project of the organisation to choose from.",
  input: z.object({ user_id: z.string() }),
  handler: (ctx, input) => memberProjects(ctx, input.user_id),
});

defineRoute({
  method: "post",
  path: "/team/members/:user_id/projects",
  group: "Team",
  entity: "member",
  summary: "Set exactly which projects a member or viewer can reach: a list of {project_id, role editor|viewer}. Projects not in the list are unshared.",
  input: z.object({ user_id: z.string(), grants }),
  handler: (ctx, input) => setMemberProjects(ctx, input.user_id, input.grants),
});

defineRoute({
  method: "get",
  path: "/team/organisations",
  group: "Team",
  summary: "The organisations the signed-in person belongs to, with their role in each and which one is active.",
  handler: (ctx) => listOrganisations(ctx),
});

defineRoute({
  method: "post",
  path: "/team/organisations/switch",
  group: "Team",
  allowViewer: true,
  summary: "Make another organisation of yours the active one.",
  input: z.object({ organisation_id: z.string() }),
  handler: (ctx, input) => switchOrganisation(ctx, input.organisation_id),
});

defineRoute({
  method: "post",
  path: "/team/organisations",
  group: "Team",
  entity: "organisation",
  allowViewer: true,
  summary: "Start a new organisation. You own it and it becomes your active one.",
  input: z.object({ name: z.string() }),
  handler: (ctx, input) => createOrganisation(ctx, input.name),
});

defineRoute({
  method: "post",
  path: "/team/organisation/rename",
  group: "Team",
  entity: "organisation",
  summary: "Rename the active organisation (owner only).",
  input: z.object({ name: z.string() }),
  handler: (ctx, input) => renameOrganisation(ctx, input.name),
});

/* ---------- project sharing ---------- */

defineRoute({
  method: "get",
  path: "/projects/:id/access",
  group: "Team",
  summary: "Who can reach one project: owners and admins (always), the members and viewers it is shared with, and the people it could still be shared with. Owners and admins only.",
  input: z.object({ id: z.string() }),
  handler: (ctx, input) => projectAccess(ctx, input.id),
});

defineRoute({
  method: "post",
  path: "/projects/:id/access",
  group: "Team",
  entity: "project",
  summary: "Share a project with a member or viewer as editor or viewer, or change their level. A viewer is always read only.",
  input: z.object({ id: z.string(), user_id: z.string(), role: z.enum(["editor", "viewer"]).default("editor") }),
  handler: (ctx, input) => setProjectAccess(ctx, input.id, input.user_id, input.role),
});

defineRoute({
  method: "post",
  path: "/projects/:id/access/remove",
  group: "Team",
  entity: "project",
  summary: "Stop sharing a project with a person.",
  input: z.object({ id: z.string(), user_id: z.string() }),
  handler: (ctx, input) => removeProjectAccess(ctx, input.id, input.user_id),
});

/* ---------- invitation links (the preview is public: the person may not have an account yet) ---------- */

defineRoute({
  method: "get",
  path: "/invitations/:token",
  group: "Team",
  public: true,
  summary: "What an invitation link is for: the organisation, the role, the projects shared and whether the address already has an account. Public.",
  input: z.object({ token: z.string().max(200) }),
  handler: (_ctx, input) => previewInvitation(input.token),
});

defineRoute({
  method: "post",
  path: "/invitations/:token/accept",
  group: "Team",
  entity: "invitation",
  allowViewer: true,
  summary: "Accept an invitation while signed in with the invited address; the organisation becomes your active one.",
  input: z.object({ token: z.string().min(10).max(200) }),
  handler: (ctx, input) => acceptInvitation(ctx, input.token),
});

defineRoute({
  method: "post",
  path: "/team/transfer-ownership",
  group: "Team",
  entity: "organisation",
  summary: "Hand the organisation to another active member, who becomes owner; you become an admin. Owner only; type the organisation name to confirm.",
  input: z.object({ user_id: z.string(), confirm: z.string() }),
  handler: (ctx, input) => transferOwnership(ctx, input.user_id, input.confirm),
});

defineRoute({
  method: "post",
  path: "/team/members/:user_id/suspend",
  group: "Team",
  entity: "member",
  summary: "Suspend a member: they keep their history but cannot use this organisation until restored. Owners suspend anyone but the last owner; admins suspend members and viewers.",
  input: z.object({ user_id: z.string() }),
  handler: (ctx, input) => setMemberStatus(ctx, input.user_id, true),
});

defineRoute({
  method: "post",
  path: "/team/members/:user_id/restore",
  group: "Team",
  entity: "member",
  summary: "Restore a suspended member.",
  input: z.object({ user_id: z.string() }),
  handler: (ctx, input) => setMemberStatus(ctx, input.user_id, false),
});

defineRoute({
  method: "get",
  path: "/team/domains",
  group: "Team",
  summary: "The email domains whose verified owners join this organisation automatically, and the domain you could claim.",
  handler: (ctx) => domainRules(ctx),
});

defineRoute({
  method: "post",
  path: "/team/domains",
  group: "Team",
  entity: "organisation",
  summary: "Let people with a verified email on a domain join automatically as member or viewer. Owner only, and only the domain of your own verified email.",
  input: z.object({ domain: z.string(), join_role: z.enum(["member", "viewer"]).default("viewer") }),
  handler: (ctx, input) => setDomainRule(ctx, input.domain, input.join_role),
});

defineRoute({
  method: "post",
  path: "/team/domains/remove",
  group: "Team",
  entity: "organisation",
  summary: "Stop joining by this email domain. People who already joined stay.",
  input: z.object({ domain: z.string() }),
  handler: (ctx, input) => removeDomainRule(ctx, input.domain),
});

defineRoute({
  method: "get",
  path: "/team/activity",
  group: "Team",
  summary: "Who invited, shared, changed a role, suspended or transferred ownership in this organisation, newest first. Owners and admins.",
  input: z.object({ limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().optional() }),
  handler: (ctx, input) => activity(ctx, input),
});

/* ---------- the organisation's own page: settings, spend cap, features, roles ---------- */

defineRoute({
  method: "get",
  path: "/organisation",
  group: "Team",
  summary: "The organisation's settings page: name, country and timezone, this month's spend against its cap, which features are on, and what you may change.",
  handler: (ctx) => organisationOverview(ctx),
});

defineRoute({
  method: "post",
  path: "/organisation/settings",
  group: "Team",
  entity: "organisation",
  summary: "Set the organisation's country (two letters, the market of new projects) and timezone. Owner or admin.",
  input: z.object({ country: z.string().max(2).optional(), timezone: z.string().max(60).optional(), logo_url: z.string().max(500).optional(), brand_color: z.string().max(7).optional() }),
  handler: (ctx, input) => setOrgSettings(ctx, input),
});

defineRoute({
  method: "post",
  path: "/organisation/spend-cap",
  group: "Team",
  entity: "organisation",
  summary: "Set the monthly spend cap in dollars; paid jobs are parked once a month's spend would pass it. Owner only.",
  input: z.object({ cap_usd: z.coerce.number() }),
  handler: (ctx, input) => setSpendCap(ctx, input.cap_usd),
});

defineRoute({
  method: "post",
  path: "/team/members/:id/features",
  group: "Team",
  entity: "member",
  summary: "Switch pages off for one member or viewer (the keys listed in off are off, the rest on). Owner or admin; never for owners or admins.",
  input: z.object({ id: z.string(), off: z.array(z.string()).optional() }),
  handler: (ctx, input) => setMemberFeatures(ctx, input.id, input.off || []),
});

defineRoute({ method: "get", path: "/team/roles/custom", group: "Team", entity: "role", summary: "The organisation's custom roles: named presets that start from member or viewer and switch pages off.", handler: (ctx) => listCustomRoles(ctx) });
defineRoute({
  method: "post", path: "/team/roles/custom", group: "Team", entity: "role",
  summary: "Create a custom role from member or viewer with some pages switched off. Owner only.",
  input: z.object({ name: z.string(), base_role: z.string(), features_off: z.array(z.string()).optional() }),
  handler: (ctx, input) => createCustomRole(ctx, input),
});
defineRoute({
  method: "post", path: "/team/roles/custom/:id/delete", group: "Team", entity: "role",
  summary: "Delete a custom role; people who had it keep their member or viewer role. Owner only. Built-in roles cannot be deleted.",
  input: z.object({ id: z.string() }), handler: (ctx, input) => deleteCustomRole(ctx, input.id),
});
defineRoute({
  method: "post", path: "/team/members/:id/custom-role", group: "Team", entity: "member",
  summary: "Give a member or viewer a custom role (empty role_id clears it). Owner only.",
  input: z.object({ id: z.string(), role_id: z.string().optional() }),
  handler: (ctx, input) => assignCustomRole(ctx, input.id, input.role_id || null),
});

defineRoute({
  method: "post",
  path: "/organisation/setup",
  group: "Team",
  entity: "organisation",
  summary: "Name the organisation for the first time (the first step after signing in with Google). Owner only.",
  input: z.object({ name: z.string().min(2).max(80) }),
  handler: (ctx, input) => setupOrganisation(ctx, input.name),
});

defineRoute({
  method: "post",
  path: "/organisation/service-cap",
  group: "Team",
  entity: "organisation",
  summary: "Set the monthly cap for one service in dollars (an empty amount goes back to the CiteXL default). Owner only.",
  input: z.object({ service: z.enum(SERVICE_KEYS), cap_usd: z.union([z.string(), z.number()]).optional() }),
  handler: (ctx, input) => setServiceCap(ctx, input.service, input.cap_usd),
});

defineRoute({
  method: "get",
  path: "/team/roles",
  group: "Team",
  summary: "The four roles with how many people hold each, and the permission matrix (which role may do what).",
  handler: (ctx) => rolesOverview(ctx),
});

defineRoute({
  method: "post",
  path: "/team/members/bulk-role",
  group: "Team",
  entity: "member",
  summary: "Give several people one role at once (up to 100). Owner only; the organisation always keeps an owner or nothing changes. Each person is told by email.",
  input: z.object({ user_ids: z.array(z.string()).min(1).max(100), role: z.enum(["owner", "admin", "member", "viewer"]) }),
  handler: (ctx, input) => bulkSetRole(ctx, input.user_ids, input.role),
});

defineRoute({
  method: "get",
  path: "/organisation/spend",
  group: "Team",
  summary: "What the organisation spends: this month against the cap, by connector and by website, the recent charges, the limits, and (when credit is on) the balance and ledger. Owners and admins.",
  async handler(ctx) {
    const spend = await spendOverview(ctx);
    return { ...spend, credit: await creditOverview(ctx.orgId, 25) };
  },
});

defineRoute({
  method: "post",
  path: "/team/organisation/delete",
  group: "Team",
  entity: "organisation",
  summary: "Delete your organisation when nobody else is in it. The only owner cannot leave, so this is the way out. Type the organisation's name in confirm. Your account stays and moves to another organisation or a new empty one. Owner only.",
  input: z.object({ confirm: z.string() }),
  handler: (ctx, input) => deleteOwnOrganisation(ctx, input.confirm),
});
