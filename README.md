# CiteXL Open Core

Open-source platform foundation for **CiteXL**: accounts and sign-in (email and password, MFA, Google and Microsoft), organisations with roles, scoped API keys, a Stripe billing scaffold, a website crawler, a REST API with an OpenAPI 3.1 document, a stateless MCP server, and an Astro web app.

This repository is the foundation only. Features that depend on third-party AI services or data providers are not part of it.

## What you can do with it

- Run a multi-tenant app: people sign up, create or join organisations, and get roles (owner, admin, member, viewer).
- Add a website as a project, crawl it, and read the pages the crawler found, in the app or through the API.
- Create API keys with scopes and call the REST API (`/api/v1`, OpenAPI document at `/api/v1/openapi.json`) or connect an MCP client to `/mcp`.
- Turn on the Stripe billing scaffold (plans, a credit ledger, checkout and webhooks). It is off until you set `BILLING_ENABLED=true`.

See `docs/ARCHITECTURE.md` for how the parts fit together.

## Run locally

```bash
cp .env.example .env                       # the app: where the backend is
cd backend && cp .env.example .env         # the backend: set DATABASE_URL (a PostgreSQL database) and GEO_SECRET_KEY
npm install && npm start                   # the tables are created on first start
cd ../app && npm install && npm run dev    # http://localhost:4321
```

## Licence

See `LICENSE`. Credits for the work this project learned from are in `NOTICE` and `docs/THIRD_PARTY.md`.
