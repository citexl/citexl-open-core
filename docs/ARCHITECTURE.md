# Architecture

CiteXL Open Core has two programs and one database.

```
browser ──> app (Astro, server rendered) ──> backend (Express) ──> PostgreSQL
 MCP client / script ───────────────────────> backend  (/api/v1, /mcp)
```

## Backend (`backend/`)

An Express server on Node 22 or later, with PostgreSQL as the only required service.

- **Schema.** The tables are created when the server starts. `src/db/schema.sql` holds the base tables and the files in `src/v1/db/` add to them. Every statement is safe to run again.
- **Accounts.** Email and password sign-up with email verification, optional MFA, and sign-in with Google or Microsoft when you set their client ids. Sessions are a cookie, stored in the `sessions` table.
- **Organisations.** Everyone belongs to at least one organisation. Roles are owner, admin, member and viewer. Members see the projects shared with them, and owners and admins can create custom roles. Data is scoped to the active organisation on every query.
- **API keys.** Created by an owner or admin, with the scope `read` or `read_write`. Keys are stored as hashes, rate limited, and an organisation can switch API access off for all of its keys.
- **Routes.** `src/v1/routes/` declares each route once with `defineRoute`. That one declaration produces the REST endpoint under `/api/v1`, the OpenAPI 3.1 document at `/api/v1/openapi.json` and the matching MCP tool. Route groups are Projects, Crawl and index, Billing, Team, Admin and History and logs.
- **MCP.** A stateless MCP server over HTTP at `/mcp` (and over stdio with `npm run mcp`). It uses the same routes and the same API keys as the REST API.
- **Jobs.** Long work (a crawl, for example) is queued with pg-boss in the same database, with progress, logs, retries and cancellation. The Activity page and `GET /api/v1/jobs/:id` read them.
- **Crawler.** `src/v1/crawl/` fetches a site politely (robots.txt, delays, a page cap per plan tier), reads the sitemap, extracts titles, headings, canonical links and JSON-LD, and builds the internal link graph. Crawls can resume after a restart. JavaScript rendering is an interface with no browser bundled: it stays off unless you add a renderer.
- **Billing scaffold.** Plans, a credit ledger, Stripe checkout, a billing portal link and webhooks. Nothing is metered or charged unless `BILLING_ENABLED=true` and the Stripe keys are set.
- **Settings.** `backend/.env.example` lists every variable.

## App (`app/`)

An Astro application with the Node adapter, rendered on the server. It holds no data of its own: every page calls the backend over HTTP and forwards the visitor's session cookie (`src/lib/backend.js`), and `src/pages/api/[...path].ts` proxies browser calls to the backend.

Pages: sign in, sign up, password reset, email verification, invitations, and under `/app` the projects list, a project page with the crawler, activity, team, organisation, billing, integrations (API keys and the MCP address) and profile.

## What is not here

Anything that depends on a third-party AI service or data provider is outside this repository. The tables, routes and pages of such features are not included either.
