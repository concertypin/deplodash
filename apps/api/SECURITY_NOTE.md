# Security Design Notes

This file documents security decisions, intentional design choices, and excluded
findings that are not bugs — for future reviewers and agents.

---

## Agent Token No Expiry (src/middleware/agent-auth.ts)

**Status**: Intentional.

Agent tokens are opaque strings stored in D1 without an expiry mechanism.
They remain valid until explicitly revoked via the user dashboard or CLI.

The `granted_by` field (GitHub login of the user who approved) is now also
recorded and enforced on revocation (see D-001 below).

Rationale:

- Tokens are pre-provisioned, not self-service
- Admin can revoke leaked tokens immediately
- Adding expiry (TTL or age check) would require re-provisioning workflows
  without proportional security benefit in the current threat model

---

## Direct Consent URLs (src/routes/consent.ts, src/token/service.ts)

**Status**: Current design.

When an agent lacks consent, the token endpoint returns a URL containing the
repository, agent ID and uid, requested scopes, and repository mode. The same URL shape
can be opened proactively from the dashboard, so human approval does not depend
on an in-flight agent request.

The consent page requires a GitHub-authenticated session. The consent endpoint
validates all submitted fields, expands only supported compound scopes, verifies
the approver's repository or organization authority, and performs approved
private repository creation only for `create-if-missing`. A GitHub 422 name
conflict is treated as success only after repository existence is rechecked.

An `agent_id` can pass to another user, so the endpoint only accepts a link
whose `agent_uid` is that of the agent currently holding the name (`409`
otherwise). A link without a uid only fits an agent without one (created before
uids or through the CLI).

Approved scopes are stored as reusable, expiring D1 consent records. Repeating
the same direct consent submission is safe and does not consume one-time state.
The dashboard filters records by `granted_by` and supports explicit revocation.

---

## Agent Token Revocation (src/routes/user.ts)

**Status**: User-managed (dashboard).

Users can revoke their own tokens via the dashboard. Revocation is enforced
by ownership check: only the user who created the token (`created_by`) can
revoke it. Cross-user revocation returns 403.

The CLI script (`scripts/agent-token-manager.ts`) can still bypass ownership
for emergency revocation by an operator with D1 access.

Cloudflare Workers logs capture HTTP-level request metadata for audit.

---

## Resolved Items (from SECURITY_TODO.md)

### D-001 — Cross-user Consent Exposure (src/token-service.ts, src/routes/consent.ts)

**Status**: Resolved.

`listConsents()` now accepts an optional `grantedBy` parameter — only records
with a matching `granted_by` field are returned. The dashboard calls
`listConsents(user.login)` so each user sees only their own consents.

`revokeConsent()` has a `caller` parameter. When provided, the stored
`granted_by` is checked before deletion; a mismatch throws
`ConsentOwnershipError`. `POST /api/consent/revoke` passes the authenticated
GitHub user as the caller.

### F-DIS-004 — Token API Rate Limiting (src/routes/token.ts, wrangler.jsonc)

**Status**: Resolved.

Cloudflare's native `ratelimit` binding is configured as `TOKEN_RATE_LIMITER`
(simple: 10 requests per 10 seconds per `agent_id`). The binding is optional
in the `Env` type — if absent the check is skipped (graceful for dev/test).
When the limit is exceeded the agent receives a 429 response before any
GitHub API call is made.

### M-003 — GitHub API Error Leak (src/github-app.ts, src/routes/token.ts)

**Status**: Resolved.

All GitHub API response bodies have been removed from thrown errors in
`github-app.ts` — only the HTTP status code remains. In `token.ts` the catch
block uses a `KNOWN_SAFE_ERRORS` allowlist: matching messages pass through,
everything else is replaced with a generic fallback.

## Storage in D1 (migrations/, src/db.ts)

**Status**: Current design (replaced Workers KV, which cached reads for up to
about a minute and listed at most 1000 keys per page).

- Queries always reach the D1 primary, so revoking an agent token or a consent
  applies to the very next request. Enabling read replication would undo this.
- `agent_id` is unique in the database, not only checked by the dashboard.
- Agent tokens are stored in plain text because the dashboard shows them again.
  Anyone with D1 access to the account can read them, as was the case with KV.
- An `agent_id` is a name anyone can register once it is free. Consents and
  cached tokens therefore reference the agent and are deleted with it, and a
  consent cannot be recorded for an agent that does not exist. Under KV,
  repository consents outlived the agent, so another user who registered the
  same `agent_id` inherited them. The KV migration drops
  consents that are older than the agent they would go to.

---

## ~~CDN Dependencies + CSP unsafety~~ (RESOLVED — Svelte migration)

**Status**: Resolved.

Previously, the Hono JSX views (`src/views/`) loaded Tailwind, DaisyUI, and
Lucide from external CDNs with `unsafe-inline` in CSP. The frontend migration
to Svelte SSG (2026-07) replaces this entirely:

- Tailwind v4 + DaisyUI 5 are installed via npm and bundled into the production
  JS/CSS bundle via Vite/Rolldown — no CDN dependencies.
- CSP headers are no longer relevant since assets are served from the same
  origin (Cloudflare Workers static assets).
- The old `src/views/` directory has been removed.
