This directory is not a source code for production, but to save config files and scripts related to CI/CD, build, tests, etc.

## Agent Token Manager

`agent-token-manager.ts` — CLI tool for managing deplodash agent tokens in D1.

> The `pnpm run token` package alias was removed. Use the direct Node command below or the dashboard; do not restore the alias.

Direct invocation from `apps/api`:

```bash
node scripts/agent-token-manager.ts list [--local]
node scripts/agent-token-manager.ts create <agent-id> [--label <name>] [--local]
node scripts/agent-token-manager.ts revoke <token> [--local]
```

- `list` — Show all registered tokens with metadata
- `create <agent-id>` — Generate a new random token for the given agent
- `revoke <token>` — Delete a token (prevents API access)
- `--local` — Target the local D1 database (for `pnpm dev` / wrangler dev)

The tool reads/writes the `agents` table through `wrangler d1 execute` (helpers in `d1-cli.ts`; values must go through `sqlLiteral`). `create` uses a file import, during which wrangler says a remote database does not serve queries. Like before, tokens it creates have no owner and no OIDC `uid`.
Requires Node 24+ (native TypeScript stripping, no `--experimental-strip-types` flag needed).

## KV to D1 Migration

> Done: production has moved. `migrate-kv-to-d1.ts` and `kv-to-d1.ts` are kept for reference only and are no longer maintained or covered by security reviews. `d1-cli.ts` still is: the token manager uses it.

`migrate-kv-to-d1.ts` copies agent tokens and consents from the old KV namespace to an empty D1 database. It is a dry run unless `--apply` is passed and never writes to KV. The conversion lives in `kv-to-d1.ts`, tested by `pnpm run test:migration`, which also runs the operator scripts against a stand-in for wrangler. With `--local` it refuses 1,000 or more keys per prefix, as wrangler lists only the first page. Runbook: "Moving from KV" in the README.

## Git Credential Helper

`deplodash-credential-helper.ts` is the Git credential helper end users run; `install-credential-helper.sh` / `.ts` install it (users fetch them from the `main` branch on raw.githubusercontent.com, so these files ship to users as-is).

- The helper is downloaded as a standalone file and cannot import from `src/`. It carries its own copy of the scope tables; `deplodash-credential-helper.test.ts` fails when they drift from `src/github/scopes.ts`.
- The installer rebuilds the global `credential.https://github.com` section: an empty-value reset, the Deplodash runner, then the previously effective helpers as fallbacks, plus `useHttpPath=true` (without it Git never sends the repository path to helpers).
- Each fallback is registered as `!node <install dir>/deplodash-credential-fallback.ts '<original helper>'`. The wrapper forwards get/store/erase through `git -c credential.helper= -c credential.helper=<original> credential ...` and drops `store` for `ghs_` installation tokens; a reinstall unwraps existing entries before wrapping them again.
- The installer always prints the `useHttpPath` notice and asks for consent before any change; without a terminal it requires `--yes`. Tests that run the installer pass `--yes` and spawn it detached (no controlling terminal) so a prompt can never block.
- Tests run under `node:test` via `pnpm run test:credential`, not the Workers Vitest pool.
- Fallbacks include every host-wide spelling of github.com (`https://GitHub.com`, trailing slash, `:443`). Helpers scoped to a path or user name under github.com, and `includeIf` files, are reset by the section and only reported as warnings, never widened to all repositories. The installer needs Git 2.26+ (`git config --show-scope`).

## OIDC Signing Key

`generate-oidc-signing-key.ts` prints a new RS256 signing key (PKCS#8 PEM) for the `OIDC_SIGNING_KEY` secret; `--public` reads a PEM from stdin and prints its public JWK for `OIDC_ADDITIONAL_JWKS` during rotation (runbook in `apps/api/AGENTS.md`).
