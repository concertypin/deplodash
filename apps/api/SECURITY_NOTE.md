# Security Design Notes

This file documents security decisions, intentional design choices, and excluded
findings that are not bugs — for future reviewers and agents.

---

## Agent Token No Expiry (src/middleware/agent-auth.ts)

**Status**: Intentional.

Agent tokens are opaque strings stored in D1 without an expiry mechanism.
They remain valid until explicitly revoked via the user dashboard or CLI.

Rationale:

- The owner can revoke a leaked token at once in the dashboard, and an operator
  through the CLI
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
The dashboard shows users the consents they granted (`granted_by`), and only the
granter can revoke one. Records without a granter can be revoked by any user.

---

## Agent Token Revocation (src/routes/user.ts)

**Status**: User-managed (dashboard).

Users can revoke their own tokens via the dashboard. Revocation is enforced
by ownership check: only the user who created the token can revoke it, compared
by numeric GitHub ID (`created_by_id`). Agents without one, created through the
CLI, can only be revoked there. Cross-user revocation returns 403.

The CLI script (`scripts/agent-token-manager.ts`) can still bypass ownership
for emergency revocation by an operator with D1 access.

Cloudflare Workers logs capture HTTP-level request metadata for audit.

---

## Storage in D1 (migrations/, src/db.ts)

**Status**: Current design.

- Queries always reach the D1 primary, so revoking an agent token or a consent
  applies to the very next request. Reading from a replica (read replication
  with the Sessions API) would undo this.
- `agent_id` is unique in the database, not only checked by the dashboard.
- Agent tokens are stored in plain text because the dashboard shows them again.
  Anyone with D1 access to the account can read them.
- An `agent_id` is a name anyone can register once it is free. Consents and
  cached tokens therefore reference the agent and are deleted with it, and a
  consent cannot be recorded for an agent that does not exist. Otherwise whoever
  registers the name next would inherit its access.

---

## Error Messages (src/routes/token.ts, src/routes/consent.ts)

**Status**: Current design.

`/api/token` only passes on messages listed in `KNOWN_SAFE_ERRORS`; agents get a
generic message for anything else. The list matches only the start of a message,
so errors in `src/github/app.ts` must not contain GitHub's response body.

`POST /api/consent` also passes on GitHub's own errors, as they come from the
approver's own request.

---

## API Reference Page (docs/index.html)

**Status**: Current design.

The API reference runs Scalar's script from jsDelivr. On the dashboard's
origin a script can read the user's GitHub and agent tokens with their
session, so the page is on GitHub Pages and `/docs` only redirects there. From
another site, `SameSite=Strict` keeps the session cookie out of its requests
and CORS keeps it from reading the API. Only `/openapi.json`, which is public,
allows other origins.

- Do not serve the page, or any other third-party script, from the Worker.
- Do not enable CORS on routes that use the session.
- The script is pinned by version and SHA-384 (SRI). The options that send
  data to Scalar or others (AI agent, test requests through their proxy,
  telemetry) are off.
- Everything in `docs/` is published.

To update Scalar, change the version and the hash together:

```sh
npm pack @scalar/api-reference@<version>
tar -xzOf scalar-api-reference-<version>.tgz package/dist/browser/standalone.js |
    openssl dgst -sha384 -binary | base64
```
