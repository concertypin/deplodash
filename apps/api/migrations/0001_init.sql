-- Agent tokens, consents and caches (previously a Workers KV namespace).
--
-- `*_at` TEXT columns are ISO 8601 strings returned by the API as is.
-- `expires_at` INTEGER columns are Unix seconds: D1 has no TTL, so every read
-- filters on them and a daily cron deletes what has expired.

CREATE TABLE agents (
    token TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL UNIQUE,
    label TEXT NOT NULL,
    created_at TEXT NOT NULL,
    created_by TEXT,
    created_by_id INTEGER,
    -- OIDC subject. NULL for agents that predate OIDC support or were created
    -- through the CLI; never backfilled.
    uid TEXT UNIQUE
) STRICT;
CREATE INDEX agents_created_by_id ON agents (created_by_id);
CREATE INDEX agents_created_by ON agents (created_by);

-- Everything an agent was granted dies with it (cascade). An agent_id is only a
-- name: once free, anyone can register it and must not inherit its access.
CREATE TABLE consents (
    agent_id TEXT NOT NULL REFERENCES agents (agent_id) ON DELETE CASCADE,
    -- Lowercased repository name; `repo` keeps the casing it was granted with.
    repo_key TEXT NOT NULL,
    scopes_hash TEXT NOT NULL,
    repo TEXT NOT NULL,
    scopes TEXT NOT NULL,
    requested_scopes TEXT,
    granted_at TEXT NOT NULL,
    granted_by TEXT,
    repo_mode TEXT CHECK (repo_mode IN ('existing-only', 'create-if-missing')),
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, repo_key, scopes_hash)
) STRICT;
CREATE INDEX consents_granted_by ON consents (granted_by);
CREATE INDEX consents_expires_at ON consents (expires_at);

CREATE TABLE oidc_consents (
    agent_uid TEXT NOT NULL REFERENCES agents (uid) ON DELETE CASCADE,
    audience TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    provider TEXT NOT NULL CHECK (provider IN ('gcp')),
    granted_by TEXT NOT NULL,
    granted_at TEXT NOT NULL,
    PRIMARY KEY (agent_uid, audience)
) STRICT;

-- GitHub installation tokens. `expires_at` is when to stop serving the row,
-- `token_expires_at` is GitHub's own expiry, returned to the agent.
CREATE TABLE token_cache (
    agent_id TEXT NOT NULL REFERENCES agents (agent_id) ON DELETE CASCADE,
    repo_key TEXT NOT NULL,
    scopes_hash TEXT NOT NULL,
    token TEXT NOT NULL,
    token_expires_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    PRIMARY KEY (agent_id, repo_key, scopes_hash)
) STRICT;

-- GitHub lookups: installation IDs and repository existence.
CREATE TABLE github_cache (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    expires_at INTEGER NOT NULL
) STRICT;
