-- Lookups by GitHub name are gone, as a name can pass to someone else.
-- The Worker before this change still used both, so apply this after deploying.

-- Installation IDs and repository existence, cached by owner and repository name.
DROP TABLE github_cache;

-- Agents are found by their owner's numeric ID; `created_by` is informational.
DROP INDEX agents_created_by;
