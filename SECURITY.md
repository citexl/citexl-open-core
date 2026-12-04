# Security policy

## Reporting a vulnerability

Please report security problems privately, so a fix can be ready before the details are public.

1. Open the **Security** tab of this repository on GitHub.
2. Choose **Report a vulnerability** and describe the problem.

Please include what you found, the steps to reproduce it, the version or commit you tested, and what an attacker could do with it. If you can, say how you would fix it.

Do not open a public issue or pull request for a vulnerability, and do not test against systems you do not own.

## What to expect

- We acknowledge a report within 5 working days.
- We confirm whether we can reproduce it, and tell you how serious we consider it.
- We fix confirmed problems as quickly as we can, and tell you when the fix is released.
- We credit you in the release notes if you wish, and keep your report private if you prefer.

## What is in scope

This policy covers the code in this repository: sign-in and sessions, multi-factor authentication, organisations and roles, API keys and their scopes, the billing scaffold and its webhooks, the crawler, and the REST and MCP interfaces.

It does not cover the hosted CiteXL service or third-party services it connects to. Report those to the owner of the service.

## Supported versions

We fix security problems in the latest release and in `main`. Older releases are not patched, so please update to the latest release.

## Running it safely

- Set `CITEXL_SECRET_KEY` to a long random value and keep it out of version control. Stored secrets are encrypted with it.
- Use HTTPS in production. The session cookie is marked secure there.
- Keep `.env` files out of the repository, and rotate any key that was ever committed by mistake.
- Limit who can create API keys, and give each key the smallest scope it needs.
