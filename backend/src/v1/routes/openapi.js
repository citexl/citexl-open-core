import { defineRoute } from "../core/registry.js";
import { buildOpenApi } from "../openapi.js";

/** D3: GET /api/v1/openapi.json, public, built from the registry on each request so it always matches the mounted routes. */
defineRoute({
  method: "get",
  path: "/openapi.json",
  group: "Meta",
  summary: "The OpenAPI 3.1 document for every route (public)",
  public: true,
  handler: async () => buildOpenApi(),
});
