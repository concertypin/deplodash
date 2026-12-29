# AGENTS.md

This file provides guidance to AI agents when working with code in this repository.
All agents, such as Claude Code, should keep `**/AGENTS.md` in mind.

## Project

**Deplodash** — A GitHub App Token Service built with Hono on Cloudflare Workers.

Issue scoped GitHub Installation Tokens to AI agents for git push and API access.
Supports auto-repo-creation: when an agent requests a token for a non-existent
repository, deplodash creates it automatically.

## Architecture

- **Monorepo** (pnpm workspace) with `apps/api` and `apps/web`
- **`apps/api/src/`** — Backend application (Hono on Cloudflare Workers)
    - **`routes/`** — Route handlers (token, oidc, consent, auth, oauth, user, well-known)
    - **`oidc/`** — OIDC issuer: signing key/JWKS, audience validation, identity tokens, OIDC consent
    - **`middleware/`** — Session cookie auth, Bearer token auth for agents
    - **`openapi.ts`** — Shared responses, tags and security schemes for `/openapi.json`; `/docs` redirects to `docs/index.html` on GitHub Pages
    - Core modules: `crypto.ts`, `github-app.ts`, `github.ts`, `token/service.ts`, `helpers.ts`, `types.ts`, `errors.ts`
- **`apps/web/src/`** — Frontend application (Svelte 5 SPA with Hono RPC)
    - **`lib/api.ts`** — Hono RPC client with full type inference from backend
    - **`lib/HomePage.svelte`** — Dashboard / Login page
    - **`lib/ConsentPage.svelte`** — OAuth consent grant page
    - **`App.svelte`** — Simple rune-based SPA router for `/` and `/auth/consent`
- **`tests/`** — Vitest test suite (90%+ coverage)

## Threat Model

The threat model is in `.claude-security/threat-model.md` (repository root, in Korean). Read it before any security review or security-relevant change, and rate findings against its attacker profiles and security properties. Its line references can drift, so check them against the current code. Accepted design decisions are in `SECURITY_NOTE.md`.

## Environment Variables

Set in `.dev.vars` for local dev, or via `wrangler secret put` / Cloudflare dashboard for production:

### Required

| Variable                 | Description                                                |
| ------------------------ | ---------------------------------------------------------- |
| `GITHUB_CLIENT_ID`       | GitHub OAuth App client ID (for consent page auth)         |
| `GITHUB_CLIENT_SECRET`   | GitHub OAuth App client secret                             |
| `CALLBACK_URL`           | OAuth callback URL (e.g. `http://localhost:5178/callback`) |
| `ENCRYPTION_SECRET`      | Encryption key for session cookies                         |
| `DB`                     | Cloudflare D1 database (binding, not secret)               |
| `GITHUB_APP_ID`          | GitHub App ID                                              |
| `GITHUB_APP_PRIVATE_KEY` | PEM-encoded RSA private key for the GitHub App             |

### Optional (dev/testing)

| Variable       | Description                     |
| -------------- | ------------------------------- |
| `GITHUB_TOKEN` | Direct GitHub PAT (skips OAuth) |

### Optional (OIDC issuer for Workload Identity Federation)

The OIDC feature (`/.well-known/openid-configuration`, `/.well-known/jwks.json`) is off unless both `OIDC_ISSUER` and `OIDC_SIGNING_KEY` are set.

| Variable               | Description                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `OIDC_ISSUER`          | Public origin used as `iss` (`https://deplodash.euroka.moe`; https, no port/path/trailing slash). See the warning below. |
| `OIDC_SIGNING_KEY`     | Secret. RSA private key (PKCS#8 PEM, 2048+ bits) for RS256. Generate with `node scripts/generate-oidc-signing-key.ts`.   |
| `OIDC_ADDITIONAL_JWKS` | Optional RSA public keys (`{"keys":[…]}`) published next to the active key during rotation.                              |

> [!WARNING]
> Never change `OIDC_ISSUER` once users rely on it: every Workload Identity provider pins it byte for byte, so a new value breaks all of them.

After the first deploy, check that `/.well-known/openid-configuration` returns JSON: before the routes existed the SPA's `index.html` was served (and edge-cached) there, so purge the Cloudflare cache for `/.well-known/*` if needed.

Agent tokens created before OIDC support have no `uid` and get `409` from `/api/oidc/*`. They are never upgraded at runtime.

Signing key rotation:

1. Generate the new key and publish its public half in `OIDC_ADDITIONAL_JWKS` (keep signing with the old key). `node scripts/generate-oidc-signing-key.ts --public < new-key.pem` prints the public JWK; wrap it as `{"keys":[…]}`.
2. Wait at least 15 minutes so relying parties refresh their JWKS cache (OpenAI caches for 600 s; the endpoint sends `max-age=300`).
3. Swap: put the new key in `OIDC_SIGNING_KEY`, and the old key's public half in `OIDC_ADDITIONAL_JWKS`.
4. After the longest token lifetime plus the cache window, remove the old public key.

### Cloudflare Bindings

| Binding              | Description                                     |
| -------------------- | ----------------------------------------------- |
| `DB`                 | Cloudflare D1 database (consent, tokens, cache) |
| `TOKEN_RATE_LIMITER` | Rate Limiting for /api/token (10 req/10s)       |

## Database (D1)

Schema: `migrations/`. Shared helpers: `src/db.ts`. Add a new numbered migration for every schema change; never edit an applied one.

- D1 has no TTL. Every read of a table with `expires_at` (Unix seconds) must filter on it; the daily cron (`scheduled` in `src/index.ts`) only cleans up.
- Do not enable read replication or use the Sessions API: revocations must apply to the very next request.
- Never look anything up, or decide ownership, by a GitHub login, organization or repository name stored earlier: names can pass to someone else. Use numeric IDs (`created_by_id`), or ask GitHub at the time of the request.
- No query per row: list with one statement (JOIN) and write several rows with one `batch()`, which is also atomic. `tests/unit/routes/query-count.test.ts` pins the round trips; add new list or bulk endpoints there.
- `agents.agent_id` is unique. `consents`, `oidc_consents` and `token_cache` rows reference an agent and are deleted with it (foreign key cascade), so a freed `agent_id` carries no access. Keep that for any new per-agent table; `tests/unit/security/agent-id-reuse.test.ts` guards it.
- `wrangler.jsonc` is parsed with `JSON.parse` by `scripts/configure-worker-assets.mjs`, so it must not contain comments.

## API Documentation

Every route has a `describeRoute` with `summary`, one tag, `security` (`PUBLIC` if none) and every status it can send, including those from its middleware (`src/openapi.ts` has the shared ones). `tests/unit/openapi.test.ts` fails for an undocumented route; add the new failure responses to its tables.

## Development Commands

```bash
# Create/update the local D1 database (once, and after adding a migration)
cd apps/api && pnpm db:migrate:local

# Run both API + frontend dev servers with one command (root)
pnpm dev

# Start API backend dev server only (port 5173)
cd apps/api && pnpm dev

# Start Svelte frontend dev server only (port 5174, proxies API)
cd apps/web && pnpm dev

# Build Worker for production (from root or api)
pnpm build:api
# Build frontend for production
pnpm build:web

# Run backend tests
pnpm test
cd apps/api && pnpm test

# Format/Lint backend
cd apps/api && pnpm format && pnpm lint
```

## Coding Standards

If you can't access the project's convention, such as hono, typescript, typescript-schema, ask user for adding MCP server.
MCP Server:

- Endpoint: https://conventions.aieuroka.workers.dev/mcp (for most clients), https://conventions.aieuroka.workers.dev/with-tool/mcp (for GitHub Copilot, which doesn't support resource retrieval)
- Streamable HTTP, without authentication

## TypeScript Configuration

- Path alias: `@/*` maps to `src/*` (configured in `tsconfig.base.json`)

## Package Manager

This project uses pnpm.

## Cloudflare Workers

This project uses `wrangler` for Cloudflare Workers development and deployment.
Configuration is in `wrangler.jsonc`.

Only the paths in `assets.run_worker_first` reach the Worker; Cloudflare serves everything else as a static file or the SPA's `index.html`, which does not count towards the daily request limit. Add every new route there (`tests/unit/static-assets-routing.test.ts` checks it). The Worker cannot set headers on those pages: set them in `apps/web/public/_headers`, as for the Markdown type of `/llms.txt`.

## Known Issues / TODOs

- **Agent token management** — Users can issue/revoke agent tokens from their dashboard (`HomePage.svelte`). Emergency CLI provisioning remains available via direct `node scripts/agent-token-manager.ts` invocation; the removed `pnpm run token` alias is intentionally not supported.
- **`api.ts`** — Empty legacy v1 API placeholder. Consider removing if not needed.

Cloudflare `ratelimit` binding added (`TOKEN_RATE_LIMITER`, 10 req/10s per agent_id). 429 on overflow.
