- `unit/` - Unit tests using Vitest

Tests mirror `src/` structure for easy mapping.

## D1 Isolation

D1 is provided by `import { env } from "cloudflare:workers"` → `env.DB` (a local database from
`@cloudflare/vitest-pool-workers`, configured via `wrangler.jsonc`). `tests/setup.ts` applies `migrations/` to it.

- **Between files**: Each test file gets its own storage → D1 is naturally isolated.
- **Within a file**: Rows persist between tests. Call `clearDb(env.DB)` in `beforeEach`.
- **⚠️ Do NOT use `test.concurrent`** on tests that read/write D1. `env.DB` is shared across
  all tests in the same file, so parallel execution would cause data races.
