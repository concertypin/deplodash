/**
 * Agent authentication middleware — Bearer token verification against D1.
 *
 * Agent tokens are pre-provisioned strings stored in the `agents` table.
 *
 * `uid` is a random, immutable identifier used as the OIDC `sub`. It lives
 * in the token record on purpose: revoking the token deletes the uid with it,
 * so an agent re-created under the same `agent_id` (by anyone, or through the
 * CLI) never inherits a relying party's trust or an OIDC consent.
 *
 * This is NOT JWT — just a lookup. Simple, revocable, no expiry.
 */

import type { MiddlewareHandler } from "hono";
import type { HonoEnv, AgentInfo } from "@/types";
import { randomBytes } from "@/crypto";
import { DuplicateAgentIdError } from "@/errors";

type AgentRow = {
    token: string;
    agent_id: string;
    label: string;
    created_at: string;
    created_by: string | null;
    created_by_id: number | null;
    uid: string | null;
};

/** Random 128-bit agent uid, base64url (22 chars). */
export function generateAgentUid(): string {
    return randomBytes(16);
}

function toAgentInfo(row: AgentRow): AgentInfo {
    return {
        agent_id: row.agent_id,
        label: row.label,
        created_at: row.created_at,
        ...(row.created_by ? { created_by: row.created_by } : {}),
        ...(row.created_by_id !== null
            ? { created_by_id: row.created_by_id }
            : {}),
        ...(row.uid ? { uid: row.uid } : {}),
    };
}

/**
 * Verify a bearer token. Returns the agent info or null if unknown.
 */
export async function verifyAgentToken(
    db: D1Database,
    token: string
): Promise<AgentInfo | null> {
    const row = await db
        .prepare("SELECT * FROM agents WHERE token = ?")
        .bind(token)
        .first<AgentRow>();
    return row && toAgentInfo(row);
}

/**
 * Register a new agent token.
 * Throws DuplicateAgentIdError when `agentId` is already taken.
 */
export async function registerAgentToken(
    db: D1Database,
    token: string,
    agentId: string,
    label?: string,
    createdBy?: string,
    createdById?: number
): Promise<AgentInfo> {
    const row = await db
        .prepare(
            `INSERT INTO agents
                (token, agent_id, label, created_at, created_by, created_by_id, uid)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (agent_id) DO NOTHING
             RETURNING *`
        )
        .bind(
            token,
            agentId,
            label ?? agentId,
            new Date().toISOString(),
            createdBy || null,
            createdById ?? null,
            generateAgentUid()
        )
        .first<AgentRow>();
    if (!row) throw new DuplicateAgentIdError();
    return toAgentInfo(row);
}

/**
 * Whether `user` owns the agent. The immutable numeric id decides when it
 * is recorded; the renameable login is only trusted for records created
 * before ids were stored (a freed login can be re-registered by someone else).
 */
export function isAgentOwner(
    info: AgentInfo,
    user: { login: string; id: number }
): boolean {
    if (info.created_by_id !== undefined) return info.created_by_id === user.id;
    return info.created_by !== undefined && info.created_by === user.login;
}

/**
 * `isAgentOwner` as a SQL condition on `agents`, so that listing does not
 * load other users' tokens. Bind the user's id as ?1 and login as ?2.
 */
export const OWNED_BY_USER_SQL =
    "(agents.created_by_id = ?1 OR (agents.created_by_id IS NULL AND agents.created_by = ?2))";

/**
 * Whether `user` may change the agent's OIDC access. Stricter than
 * `isAgentOwner`: only agents with a uid and a recorded owner id qualify.
 *
 * Records created before OIDC support (no uid, maybe no id) are not
 * upgraded at runtime on purpose: without a recorded id, their owner is only
 * known by a renameable login. Such agents need a new token from the
 * dashboard instead.
 */
export function isOidcOwner(
    info: AgentInfo,
    user: { login: string; id: number }
): boolean {
    return (
        info.uid !== undefined &&
        info.created_by_id !== undefined &&
        info.created_by_id === user.id
    );
}

/** Token and uid of the agent currently registered under `agentId`, if any. */
export async function findAgentByName(
    db: D1Database,
    agentId: string
): Promise<{ token: string; uid: string | null } | null> {
    return await db
        .prepare("SELECT token, uid FROM agents WHERE agent_id = ?")
        .bind(agentId)
        .first<{ token: string; uid: string | null }>();
}

/** Find an agent token record by its uid. */
export async function findAgentByUid(
    db: D1Database,
    uid: string
): Promise<{ token: string; info: AgentInfo } | null> {
    const row = await db
        .prepare("SELECT * FROM agents WHERE uid = ?")
        .bind(uid)
        .first<AgentRow>();
    return row && { token: row.token, info: toAgentInfo(row) };
}

/**
 * Revoke an agent token. Its consents, OIDC consents and cached tokens are
 * deleted with it (cascade), so whoever registers the agent_id next starts
 * without access.
 */
export async function revokeAgentToken(
    db: D1Database,
    token: string
): Promise<void> {
    await db.prepare("DELETE FROM agents WHERE token = ?").bind(token).run();
}

/**
 * List the agent tokens owned by `user` (see `isAgentOwner`).
 */
export async function listAgentTokens(
    db: D1Database,
    user: { login: string; id: number }
): Promise<Array<{ token: string; info: AgentInfo }>> {
    const { results } = await db
        .prepare(
            `SELECT * FROM agents WHERE ${OWNED_BY_USER_SQL} ORDER BY token`
        )
        .bind(user.id, user.login)
        .all<AgentRow>();
    return results.map((row) => ({ token: row.token, info: toAgentInfo(row) }));
}

// ─── Hono middleware ─────────────────────────────────────────────────────────

/**
 * Extract the Bearer token from the Authorization header.
 */
function extractBearerToken(authHeader: string | undefined): string | null {
    if (!authHeader) return null;
    const parts = authHeader.split(/\s+/);
    if (parts.length !== 2 || parts[0]?.toLowerCase() !== "bearer") return null;
    return parts[1] ?? null;
}

/**
 * Hono middleware that validates the Bearer token from the Authorization header
 * against the agent tokens stored in D1.
 *
 * On success, sets `c.set("agent_id", agentInfo.agent_id)`.
 * On failure, returns 401.
 */
export function agentAuthMiddleware(): MiddlewareHandler<HonoEnv> {
    return async (c, next) => {
        const authHeader = c.req.header("Authorization");
        const token = extractBearerToken(authHeader);
        if (!token) {
            return c.json(
                { error: "Missing or invalid Authorization header" },
                401
            );
        }

        const agentInfo = await verifyAgentToken(c.env.DB, token);
        if (!agentInfo) {
            return c.json({ error: "Invalid agent token" }, 401);
        }

        c.set("agent_id", agentInfo.agent_id);
        c.set("agent", { token, info: agentInfo });
        await next();
    };
}
