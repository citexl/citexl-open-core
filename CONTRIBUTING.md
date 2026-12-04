# Contributing to CiteXL Open Core

Thank you for wanting to help. This guide explains what this repository is for, how to run it, and how to send a change that is easy to review.

## What belongs here

CiteXL Open Core is the platform foundation: accounts and sign-in, organisations and roles, scoped API keys, the billing scaffold, the website crawler, the REST API and the MCP endpoint. The list is in [docs/FEATURES.md](docs/FEATURES.md).

Features that depend on third-party AI services or data providers are part of the hosted CiteXL product and are not in this repository. A pull request that adds them will be declined. If you are unsure whether an idea fits, open an issue first and describe what you want to do.

## Before you start

- Look through the open issues. If you plan a larger change, say so in an issue first, so the work is not duplicated.
- Report security problems privately, as described in [SECURITY.md](SECURITY.md). Do not open a public issue for them.
- Be respectful. [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) applies to every issue, pull request and discussion.

## Run it locally

You need Node.js 22 and PostgreSQL 16.

```bash
cp .env.example .env                       # the app: where the backend is
cd backend && cp .env.example .env         # the backend: set DATABASE_URL and CITEXL_SECRET_KEY
npm install && npm start                   # the tables are created on first start
cd ../app && npm install && npm run dev    # http://localhost:4321
```

## Run the tests

```bash
cd backend
npm test
```

The tests use a PostgreSQL database named in `DATABASE_URL`. They create their own throwaway organisations and remove them afterwards, but use a development database, never one with real data. No test calls an outside service.

## Send a change

1. Fork the repository and create a branch from `main`.
2. Keep the change small and focused. One idea per pull request is easier to review and easier to undo.
3. Add or update a test for behaviour you change. A fix should come with a test that fails without it.
4. Run `npm test` in `backend`, and `npm run build` in `app` if you changed the app.
5. Open a pull request. Say what changed and why, and how you checked it. Link the issue it closes.

## Code guidelines

- JavaScript with ES modules. Follow the style of the file you are editing.
- Write comments in plain words that explain why, not what.
- Do not add a dependency without discussing it in an issue first. It must have a licence we can ship: Apache-2.0, MIT, ISC or BSD.
- Never commit secrets, keys, `.env` files or customer data. The repository is scanned for them.
- Keep user-facing text short and clear. Do not name internal tools or vendors in the interface.

## Licence of contributions

CiteXL Open Core is licensed under the Apache License 2.0 (see [LICENSE](LICENSE)). By submitting a contribution you confirm that you have the right to submit it, and you agree that it is licensed under the same licence, as set out in section 5 of the Apache License.

The names "CiteXL" and "Techdome" and their logos are not licensed for use as your own product name. See [docs/LICENSING.md](docs/LICENSING.md).
