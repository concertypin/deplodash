/**
 * @fileoverview
 * D1 helpers shared by the storage modules. Schema: `migrations/`.
 *
 * Queries go straight to the primary (no Sessions API, no read replication),
 * so a revoked token or consent stops working on the very next request.
 */

/** Current time in Unix seconds, the unit of every `expires_at` column. */
export function nowSeconds(): number {
    return Math.floor(Date.now() / 1000);
}

/**
 * Delete expired rows. Housekeeping only: reads already ignore them.
 */
export async function purgeExpired(db: D1Database): Promise<void> {
    const now = nowSeconds();
    await db.batch([
        db.prepare("DELETE FROM consents WHERE expires_at <= ?").bind(now),
        db.prepare("DELETE FROM token_cache WHERE expires_at <= ?").bind(now),
        db.prepare("DELETE FROM github_cache WHERE expires_at <= ?").bind(now),
    ]);
}
