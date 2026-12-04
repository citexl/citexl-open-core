# What is in the open core, and what is not

CiteXL Open Core is the platform foundation of CiteXL. This page says what you get in this repository and what stays in the hosted product, so you know before you start.

## In this repository

### Accounts and sign-in
- Sign-up with an email address, email verification, and password reset.
- Sign-in with email and password, with optional multi-factor authentication (an authenticator app, and recovery codes).
- Sign-in with Google or Microsoft (OpenID Connect). Both are off until you set their client ID and secret.
- Sessions with a limit of three devices per account (`MAX_SESSIONS_PER_USER`). A fourth sign-in is refused with the list of devices, and the person can choose to log out the others and continue. Platform admins are exempt.

### Organisations and access
- Organisations with roles: owner, admin, member and viewer, plus custom roles.
- Invitations, projects shared with chosen people, and an activity log.
- Organisation settings, archive and delete, and merging organisations.

### API and integrations
- Scoped API keys (read, or read and write) with per-key rate limits.
- A REST API under `/api/v1` with an OpenAPI document at `/api/v1/openapi.json`.
- An MCP endpoint at `/mcp`, so an MCP client can read and manage projects with an API key.

### Billing scaffold
- Plans, a credit ledger, Stripe Checkout and webhooks, automatic top-up, and public pricing.
- It is off until you set `BILLING_ENABLED=true` and add your own Stripe keys.

### Website crawler
- An HTTP crawler that respects `robots.txt` and sitemaps, follows links politely, and reads the pages it finds: titles, headings, links, structured data and basic facts.
- Large crawls, a link graph, and the pages and facts stored per project.

### Platform
- Multi-tenant PostgreSQL storage that creates its tables on first start, a job queue, usage limits, and an admin area.

## Not in this repository

These features are part of the hosted CiteXL product. They rely on paid or third-party services, or on rules and prompts that are not open source.

| Area | What it does | Why it is not here |
| --- | --- | --- |
| AI visibility | Asks AI assistants questions about a brand and measures whether and how they name it | Needs accounts with AI providers and our prompts |
| AI answers and page analysis | Reads and scores pages for AI readiness, generates questions and recommendations | Uses AI services and our scoring rules |
| Keyword research and volumes | Keyword ideas, difficulty and search volumes, topic clusters | Needs keyword data providers and Google Ads access |
| Rank tracking and SERP data | Where a site ranks for tracked keywords | Needs a search results provider |
| Search Console and Analytics | Search queries, clicks, and visits from AI assistants | Needs a customer's Google connection |
| Backlinks and mentions | Referring domains, link gaps, unlinked mentions | Needs a backlink data provider |
| Site audit reports and fixes | The audit report pages, scoring, and suggested fixes | Our rules and report design |
| Ads and outreach | Ads reporting and email outreach with inbox warm-up | Needs ad platforms and sending services |
| Skills and agents | Reusable AI skills that run against a site | Our prompts |

## Adding your own

The open core is built to be extended. You can write your own connectors and checks on top of the project, crawl and API foundations. If you build something you think belongs in the open core, read [CONTRIBUTING.md](../CONTRIBUTING.md) and open an issue first.
