/**
 * Token Service — consent management + GitHub token cache in D1.
 *
 * Facade that composes ConsentService and token cache functions.
 */

import { ConsentService } from "@/token/consent-service";
import { getCachedToken, cacheToken } from "@/token/cache";
import { buildConsentUrl } from "@/helpers";
import type { RepositoryMode } from "@/types";
// ─── Result type ─────────────────────────────────────────────────────────────

export type TokenRequestResult =
    | { status: "ok"; token: string; expires_at: string }
    | { status: "needs_consent"; url: string };

// ─── Token Service ───────────────────────────────────────────────────────────

export class TokenService {
    private consentService: ConsentService;
    private db: D1Database;

    constructor(db: D1Database) {
        this.db = db;
        this.consentService = new ConsentService(db);
    }

    // ─── Consent methods (delegated) ─────────────────────────────────────────

    /** @see ConsentService.checkConsent */
    checkConsent(
        agentId: string,
        repo: string,
        scopes: string[]
    ): Promise<boolean> {
        return this.consentService.checkConsent(agentId, repo, scopes);
    }

    /** @see ConsentService.findConsentScopes */
    findConsentScopes(
        agentId: string,
        repo: string,
        requestedScopes: string[]
    ): Promise<string[] | null> {
        return this.consentService.findConsentScopes(
            agentId,
            repo,
            requestedScopes
        );
    }

    /** @see ConsentService.getAllApprovedScopes */
    getAllApprovedScopes(agentId: string, repo: string): Promise<string[]> {
        return this.consentService.getAllApprovedScopes(agentId, repo);
    }

    /** @see ConsentService.recordConsent */
    recordConsent(
        agentId: string,
        repo: string,
        scopes: string[],
        requestedScopes?: string[],
        grantedBy?: string,
        repoMode: RepositoryMode = "existing-only"
    ): Promise<void> {
        return this.consentService.recordConsent(
            agentId,
            repo,
            scopes,
            requestedScopes,
            grantedBy,
            repoMode
        );
    }

    /** @see ConsentService.recordScopeConsents */
    recordScopeConsents(
        agent: { agentId: string; token: string },
        repo: string,
        scopes: string[],
        grantedBy: string,
        repoMode: RepositoryMode
    ): Promise<void> {
        return this.consentService.recordScopeConsents(
            agent,
            repo,
            scopes,
            grantedBy,
            repoMode
        );
    }

    /** @see ConsentService.listConsents */
    listConsents(grantedBy?: string) {
        return this.consentService.listConsents(grantedBy);
    }

    /** @see ConsentService.getConsentRepositoryMode */
    getConsentRepositoryMode(
        agentId: string,
        repo: string,
        effectiveScopes: string[]
    ): Promise<RepositoryMode> {
        return this.consentService.getConsentRepositoryMode(
            agentId,
            repo,
            effectiveScopes
        );
    }

    /** @see ConsentService.revokeConsent */
    revokeConsent(
        agentId: string,
        repo: string,
        scopes: string[],
        caller?: string
    ): Promise<void> {
        return this.consentService.revokeConsent(agentId, repo, scopes, caller);
    }

    /** @see ConsentService.revokeAllConsentsForRepo */
    revokeAllConsentsForRepo(repo: string, agentId?: string): Promise<void> {
        return this.consentService.revokeAllConsentsForRepo(repo, agentId);
    }

    // ─── Token caching ───────────────────────────────────────────────────────

    /** @see getCachedToken */
    getCachedToken(agentId: string, repo: string, scopes: string[]) {
        return getCachedToken(this.db, agentId, repo, scopes);
    }

    /** @see cacheToken */
    cacheToken(
        agentId: string,
        repo: string,
        scopes: string[],
        token: string,
        expiresAt: string
    ): Promise<void> {
        return cacheToken(this.db, agentId, repo, scopes, token, expiresAt);
    }

    // ─── High-level flow ────────────────────────────────────────────────────

    /**
     * Attempt to get a token for the given agent + repo + scopes.
     *
     * 1. Without a consent, return needs_consent URL for user approval.
     * 2. Return a cached token for the approved scopes, if any.
     * 3. Otherwise fetch and cache a new token.
     *
     * @param getToken - Callback that actually fetches the token from GitHub App API.
     */
    async requestToken(
        params: {
            repo: string;
            scopes: string[];
            baseUrl: string;
            agentId: string;
            agentUid?: string;
            repoMode?: RepositoryMode;
        },
        getToken: (
            effectiveScopes: string[]
        ) => Promise<{ token: string; expires_at: string }>
    ): Promise<TokenRequestResult> {
        const { repo, scopes, baseUrl } = params;
        if (scopes.length === 0) {
            throw new Error("Scopes list cannot be empty");
        }

        let effectiveScopes: string[];
        const exactConsent = await this.checkConsent(
            params.agentId,
            repo,
            scopes
        );
        if (exactConsent) {
            effectiveScopes = scopes;
        } else {
            const foundScopes = await this.findConsentScopes(
                params.agentId,
                repo,
                scopes
            );
            if (!foundScopes) {
                return {
                    status: "needs_consent",
                    url: buildConsentUrl(baseUrl, {
                        repo,
                        agentId: params.agentId,
                        agentUid: params.agentUid,
                        scopes,
                        repoMode: params.repoMode ?? "existing-only",
                    }),
                };
            }
            effectiveScopes = foundScopes;
        }

        const cached = await this.getCachedToken(
            params.agentId,
            repo,
            effectiveScopes
        );
        if (cached) {
            return {
                status: "ok",
                token: cached.token,
                expires_at: cached.expires_at,
            };
        }

        // Fetch token with effective scopes
        const result = await getToken(effectiveScopes);
        await this.cacheToken(
            params.agentId,
            repo,
            effectiveScopes,
            result.token,
            result.expires_at
        );
        return {
            status: "ok",
            token: result.token,
            expires_at: result.expires_at,
        };
    }
}
