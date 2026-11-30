import { z } from "zod";
import { defineRoute } from "../core/registry.js";
import { activityOverview, activityCounts } from "../services/activity.js";

defineRoute({
  method: "get",
  path: "/activity",
  group: "Admin",
  entity: "job",
  summary: "What is running or waiting across the websites you can see, and what finished or stopped recently, with where to look at each result.",
  input: z.object({ limit: z.coerce.number().optional(), summary: z.string().optional() }),
  handler: (ctx, input) => (input.summary === "1" ? activityCounts(ctx) : activityOverview(ctx, { limit: input.limit })),
});
