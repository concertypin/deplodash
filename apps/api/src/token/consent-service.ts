/**
 * Consent Service — consent record management in D1 (`consents`).
 *
 * One row per (agent, repository, exact scope set). GitHub repository names
 * are case-insensitive, so rows are keyed by the normalized name: a grant
 * recorded as "Owner/Repo" is found by a retry for "owner/repo".
 */

import type { ConsentEntry, RepositoryMode } from "@/types";
import { hashScopes } from "@/github/scopes";
import { nowSeconds } from "@/db";
import { normalizeRepo } from "@/helpers";
import { AgentGoneError, ConsentOwnershipError } from "@/errors";

const CONSENT_TTL_SECONDS = 90 * 24 * 3600;

type ConsentRow = {
    agent_id: string;
    scopes_hash: string;
    repo: string;
    scopes: string;
    requested_scopes: string | null;
    granted_at: string;
    granted_by: string | null;
    repo_mode: RepositoryMode | null;
};

function splitScopes(scopes: string): string[] {
    return scopes
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
}

export class ConsentService {
    constructor(private readonly db: D1Database) {}

    /** Every unexpired consent of an agent for a repository. */
    private async activeConsents(
        agentId: string,
        repo: string
    ): Promise<ConsentRow[]> {
        const { results } = await this.db
            .prepare(
                `SELECT * FROM consents
                 WHERE agent_id = ? AND repo_key = ? AND expires_at > ?`
            )
            .bind(agentId, normalizeRepo(repo), nowSeconds())
            .all<ConsentRow>();
        return results;
    }

    // ─── Read ────────────────────────────────────────────────────────────────

    /**
     * Check if consent has been granted for the exact (repo, scopes) combination.
     */
    async checkConsent(
        agentId: string,
        repo: string,
        scopes: string[]
    ): Promise<boolean> {
        const row = await this.db
            .prepare(
                `SELECT 1 FROM consents
                 WHERE agent_id = ? AND repo_key = ? AND scopes_hash = ?
                   AND expires_at > ?`
            )
            .bind(
                agentId,
                normalizeRepo(repo),
                await hashScopes(scopes),
                nowSeconds()
            )
            .first();
        return row !== null;
    }

    /**
     * Find stored consent scope intersection for requested scopes.
     *
     * 1. Exact match: the record granted for precisely these scopes.
     * 2. Otherwise the requested scopes covered by any of the records.
     */
    async findConsentScopes(
        agentId: string,
        repo: string,
        requestedScopes: string[]
    ): Promise<string[] | null> {
        const exactHash = await hashScopes(requestedScopes);
        const rows = await this.activeConsents(agentId, repo);
        const exact = rows.find((row) => row.scopes_hash === exactHash);
        if (exact) return splitScopes(exact.scopes);

        const approved = new Set(
            rows.flatMap((row) => splitScopes(row.scopes))
        );
        const intersection = requestedScopes.filter((s) => approved.has(s));
        return intersection.length > 0 ? intersection : null;
    }

    /**
     * Get all distinct approved scopes for a repo across all consent records.
     */
    async getAllApprovedScopes(
        agentId: string,
        repo: string
    ): Promise<string[]> {
        const rows = await this.activeConsents(agentId, repo);
        return [...new Set(rows.flatMap((row) => splitScopes(row.scopes)))];
    }

    // ─── Repository Mode ──────────────────────────────────────────────────────

    /**
     * Resolve the repository mode from stored consent records for the given
     * effective scopes. Returns "create-if-missing" only when EVERY effective
     * scope's latest consent record has that mode. Any legacy record without
     * repo_mode, mixed modes, or an unresolved scope returns "existing-only".
     */
    async getConsentRepositoryMode(
        agentId: string,
        repo: string,
        effectiveScopes: string[]
    ): Promise<RepositoryMode> {
        if (effectiveScopes.length === 0) return "existing-only";

        // Keep the newest record per scope.
        const latest = new Map<string, ConsentRow>();
        for (const row of await this.activeConsents(agentId, repo)) {
            for (const scope of splitScopes(row.scopes)) {
                const current = latest.get(scope);
                if (!current || row.granted_at > current.granted_at) {
                    latest.set(scope, row);
                }
            }
        }

        return effectiveScopes.every(
            (scope) => latest.get(scope)?.repo_mode === "create-if-missing"
        )
            ? "create-if-missing"
            : "existing-only";
    }

    /**
     * Record consent for (agentId, repo, scopes). Valid for 90 days.
     * Granting the same tuple again replaces the previous record.
     */
    async recordConsent(
        agentId: string,
        repo: string,
        scopes: string[],
        requestedScopes?: string[],
        grantedBy?: string,
        repoMode: RepositoryMode = "existing-only"
    ): Promise<void> {
        const statement = await this.insertStatement(
            agentId,
            repo,
            scopes,
            requestedScopes,
            grantedBy,
            repoMode
        );
        await statement.run();
    }

    /**
     * Record one consent per scope, so each can be revoked on its own.
     * All or nothing: a batch is a transaction (and a single round trip).
     *
     * Throws AgentGoneError unless the agent still has the given token: its
     * name may have passed to someone else since the caller looked it up.
     */
    async recordScopeConsents(
        agent: { agentId: string; token: string },
        repo: string,
        scopes: string[],
        grantedBy: string,
        repoMode: RepositoryMode
    ): Promise<void> {
        const results = await this.db.batch(
            await Promise.all(
                scopes.map((scope) =>
                    this.insertStatement(
                        agent.agentId,
                        repo,
                        [scope],
                        scopes,
                        grantedBy,
                        repoMode,
                        agent.token
                    )
                )
            )
        );
        if (results.some((result) => result.meta.changes === 0)) {
            throw new AgentGoneError();
        }
    }

    private async insertStatement(
        agentId: string,
        repo: string,
        scopes: string[],
        requestedScopes: string[] | undefined,
        grantedBy: string | undefined,
        repoMode: RepositoryMode,
        agentToken?: string
    ): Promise<D1PreparedStatement> {
        return this.db
            .prepare(
                `INSERT OR REPLACE INTO consents
                    (agent_id, repo_key, scopes_hash, repo, scopes,
                     requested_scopes, granted_at, granted_by, repo_mode, expires_at)
                 SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
                 WHERE ?11 IS NULL OR EXISTS (
                     SELECT 1 FROM agents WHERE agent_id = ?1 AND token = ?11)`
            )
            .bind(
                agentId,
                normalizeRepo(repo),
                await hashScopes(scopes),
                repo,
                scopes.join(","),
                requestedScopes?.join(",") ?? null,
                new Date().toISOString(),
                grantedBy || null,
                repoMode,
                nowSeconds() + CONSENT_TTL_SECONDS,
                agentToken ?? null
            );
    }

    // ─── List ────────────────────────────────────────────────────────────────

    /**
     * List all consent records, newest first. When `grantedBy` is provided,
     * filters to entries with matching `granted_by`.
     */
    async listConsents(grantedBy?: string): Promise<ConsentEntry[]> {
        const { results } = await this.db
            .prepare(
                `SELECT * FROM consents
                 WHERE expires_at > ? ${grantedBy ? "AND granted_by = ?" : ""}
                 ORDER BY granted_at DESC`
            )
            .bind(nowSeconds(), ...(grantedBy ? [grantedBy] : []))
            .all<ConsentRow>();
        return results.map((row) => ({
            repo: row.repo,
            scopes: row.scopes,
            granted_at: row.granted_at,
            agent_id: row.agent_id,
            ...(row.granted_by ? { granted_by: row.granted_by } : {}),
            ...(row.requested_scopes
                ? { requested_scopes: row.requested_scopes }
                : {}),
            ...(row.repo_mode ? { repo_mode: row.repo_mode } : {}),
        }));
    }

    // ─── Revoke ──────────────────────────────────────────────────────────────

    /**
     * Revoke consent for (agentId, repo, scopes) and drop the agent's cached
     * tokens for the repo, any of which may rest on it.
     * When `caller` is provided, only a record they granted (or one without a
     * recorded granter) is deleted; otherwise throws ConsentOwnershipError.
     */
    async revokeConsent(
        agentId: string,
        repo: string,
        scopes: string[],
        caller?: string
    ): Promise<void> {
        const revocable = `FROM consents
            WHERE agent_id = ?1 AND repo_key = ?2 AND scopes_hash = ?3
              AND (?4 IS NULL OR granted_by IS NULL OR granted_by = ?4)`;
        const params = [
            agentId,
            normalizeRepo(repo),
            await hashScopes(scopes),
            caller || null,
        ];
        const [, deleted] = await this.db.batch([
            this.db
                .prepare(
                    `DELETE FROM token_cache
                     WHERE agent_id = ?1 AND repo_key = ?2
                       AND EXISTS (SELECT 1 ${revocable})`
                )
                .bind(...params),
            this.db
                .prepare(`DELETE ${revocable} RETURNING agent_id`)
                .bind(...params),
        ]);
        if (caller && deleted?.results.length === 0)
            throw new ConsentOwnershipError();
    }

    /**
     * Revoke all consents for a repo and drop its cached tokens.
     * Scoped to `agentId` if provided.
     */
    async revokeAllConsentsForRepo(
        repo: string,
        agentId?: string
    ): Promise<void> {
        const repoKey = normalizeRepo(repo);
        await this.db.batch(
            ["consents", "token_cache"].map((table) =>
                this.db
                    .prepare(
                        `DELETE FROM ${table}
                         WHERE repo_key = ?1 AND (?2 IS NULL OR agent_id = ?2)`
                    )
                    .bind(repoKey, agentId || null)
            )
        );
    }
}
