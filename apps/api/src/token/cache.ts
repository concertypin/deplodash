/**
 * Token cache — GitHub Installation Token caching in D1 (`token_cache`).
 *
 * Cache entries expire 5 minutes before the actual token expiry,
 * with a maximum lifetime of 1 hour.
 */

import { hashScopes } from "@/github/scopes";
import type { CachedToken } from "@/types";
import { nowSeconds } from "@/db";
import { normalizeRepo } from "@/helpers";

const DROP_BUFFER_SECONDS = 5 * 60;
const MAX_CACHE_SECONDS = 3600;

/**
 * Retrieve a cached token, or null if not cached / expired.
 */
export async function getCachedToken(
    db: D1Database,
    agentId: string,
    repo: string,
    scopes: string[]
): Promise<CachedToken | null> {
    return await db
        .prepare(
            `SELECT token, token_expires_at AS expires_at FROM token_cache
             WHERE agent_id = ? AND repo_key = ? AND scopes_hash = ?
               AND expires_at > ?`
        )
        .bind(
            agentId,
            normalizeRepo(repo),
            await hashScopes(scopes),
            nowSeconds()
        )
        .first<CachedToken>();
}

/**
 * Cache a GitHub Installation Token.
 * Skips caching if the token is too close to expiry (within 5 min).
 */
export async function cacheToken(
    db: D1Database,
    agentId: string,
    repo: string,
    scopes: string[],
    token: string,
    expiresAt: string
): Promise<void> {
    const now = nowSeconds();
    const safeUntil =
        Math.floor(new Date(expiresAt).getTime() / 1000) - DROP_BUFFER_SECONDS;
    if (!(safeUntil > now)) return; // also for an unreadable date (NaN)
    await db
        .prepare(
            `INSERT OR REPLACE INTO token_cache
                (agent_id, repo_key, scopes_hash, token, token_expires_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(
            agentId,
            normalizeRepo(repo),
            await hashScopes(scopes),
            token,
            expiresAt,
            Math.min(safeUntil, now + MAX_CACHE_SECONDS)
        )
        .run();
}
