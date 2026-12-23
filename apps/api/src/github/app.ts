/**
 * GitHub App — JWT signing + Installation Token issuance.
 *
 * Environment variables (via Env bindings):
 *   GITHUB_APP_ID            GitHub App ID (required)
 *   GITHUB_APP_PRIVATE_KEY   PEM-encoded RSA private key (required)
 *
 * Installation ID is resolved dynamically via the GitHub API:
 *   - GET /users/{owner}/installation   (for user accounts)
 *   - GET /orgs/{owner}/installation    (for organizations)
 */

import { z } from "zod";
import { pemToCryptoKey } from "@/github/pem-utils";
import { signJwt } from "@/github/jwt";
import { permissionsFromScopes } from "@/github/scopes";
import { nowSeconds } from "@/db";

/** How long installation IDs and repository existence stay cached. */
const CACHE_TTL_SECONDS = 7 * 86400;

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * Schema for the GitHub App Installation Token API response.
 */
const installationTokenResponseSchema = z.object({
    token: z.string(),
    expires_at: z.string(),
    permissions: z.record(z.string(), z.string()),
    repository_selection: z.string(),
});

/**
 * Schema for the GitHub App Installation lookup response.
 */
const installationSchema = z.object({
    id: z.number(),
    account: z.object({ login: z.string() }),
});

export interface InstallationToken {
    token: string;
    expires_at: string; // ISO 8601
    permissions: Record<string, string>;
    repositorySelection: string;
}

// ─── GitHub App Service ──────────────────────────────────────────────────────

export class GitHubApp {
    private appId: string;
    private privateKeyPem: string;
    private keyPromise: Promise<CryptoKey> | null = null;
    /** Cached installation ID per owner (in-memory, per-request). */
    private installationCache: Map<string, string> = new Map();
    /** D1 database for cross-isolate caching of installation IDs and repo existence. */
    private readonly db: D1Database | undefined;

    constructor(appId: string, privateKeyPem: string, db?: D1Database) {
        this.appId = appId;
        this.privateKeyPem = privateKeyPem;
        this.db = db;
    }

    /** Read the shared cache. A D1 failure counts as a miss. */
    private async cacheGet(key: string): Promise<string | null> {
        if (!this.db) return null;
        try {
            return await this.db
                .prepare(
                    "SELECT value FROM github_cache WHERE key = ? AND expires_at > ?"
                )
                .bind(key, nowSeconds())
                .first<string>("value");
        } catch {
            return null;
        }
    }

    /** Write the shared cache. A D1 failure is non-fatal. */
    private async cachePut(key: string, value: string): Promise<void> {
        if (!this.db) return;
        try {
            await this.db
                .prepare(
                    "INSERT OR REPLACE INTO github_cache (key, value, expires_at) VALUES (?, ?, ?)"
                )
                .bind(key, value, nowSeconds() + CACHE_TTL_SECONDS)
                .run();
        } catch {
            // Only a cache: the next request asks GitHub again
        }
    }

    /**
     * Lazily parse the PEM key and return the CryptoKey.
     * The actual parsing is deferred until first use, so that creating a
     * GitHubApp instance does not eagerly reject on invalid keys.
     */
    private async getKey(): Promise<CryptoKey> {
        if (!this.keyPromise) {
            this.keyPromise = pemToCryptoKey(this.privateKeyPem);
        }
        return this.keyPromise;
    }

    /**
     * Sign a fresh JWT (10 min expiry).
     */
    private async getJwt(): Promise<string> {
        const key = await this.getKey();
        return signJwt(key, this.appId);
    }

    /**
     * Resolve the installation ID for a given repository owner (user or org).
     *
     * Calls the GitHub API to find the installation:
     *   - GET /users/{owner}/installation  (for user accounts)
     *   - GET /orgs/{owner}/installation   (for organizations)
     *
     * Falls back from org to user lookup automatically.
     */
    async resolveInstallationId(owner: string): Promise<string> {
        const cached = this.installationCache.get(owner);
        if (cached) return cached;

        // Check the shared cache before hitting GitHub API
        const cacheKey = `installation_id::${owner}`;
        const stored = await this.cacheGet(cacheKey);
        if (stored) {
            this.installationCache.set(owner, stored);
            return stored;
        }

        const jwt = await this.getJwt();
        const headers = {
            Authorization: `Bearer ${jwt}`,
            "User-Agent": "deplodash/1.0",
            Accept: "application/vnd.github+json",
        };

        let installationId: string | null = null;

        // Try org installation first, then user
        const orgUrl = `https://api.github.com/orgs/${owner}/installation`;
        const orgRes = await fetch(orgUrl, { headers });

        if (orgRes.status === 200) {
            const data = installationSchema.parse(await orgRes.json());
            installationId = String(data.id);
        } else if (orgRes.status === 404) {
            const userUrl = `https://api.github.com/users/${owner}/installation`;
            const userRes = await fetch(userUrl, { headers });

            if (userRes.status === 200) {
                const data = installationSchema.parse(await userRes.json());
                installationId = String(data.id);
            } else if (userRes.status === 404) {
                throw new Error(
                    `GitHub App is not installed for "${owner}". ` +
                        "Please install the app first: " +
                        `https://github.com/apps/${this.appId}/installations/new`
                );
            } else {
                throw new Error(
                    `Failed to check user installation for "${owner}": ${userRes.status}`
                );
            }
        } else {
            throw new Error(
                `Failed to check org installation for "${owner}": ${orgRes.status}`
            );
        }

        if (!installationId) {
            throw new Error(
                `Could not resolve installation ID for "${owner}".`
            );
        }

        this.installationCache.set(owner, installationId);
        await this.cachePut(cacheKey, installationId);
        return installationId;
    }

    /**
     * Exchange the App JWT for an Installation Token scoped to the given
     * permissions, using the provided installation ID.
     */
    async getInstallationToken(
        permissions: Record<string, string>,
        installationId?: string,
        repositories?: string[]
    ): Promise<InstallationToken> {
        const installId = installationId;
        if (!installId) {
            throw new Error(
                "No installation ID available. Call resolveInstallationId first."
            );
        }

        const jwt = await this.getJwt();
        const url = `https://api.github.com/app/installations/${installId}/access_tokens`;
        const body: Record<string, unknown> = { permissions };
        if (repositories !== undefined) {
            body.repositories = repositories;
        }
        const res = await fetch(url, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${jwt}`,
                "User-Agent": "deplodash/1.0",
                Accept: "application/vnd.github+json",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        });
        if (!res.ok) {
            throw new Error(`GitHub App token request failed: ${res.status}`);
        }
        const ghResponse = installationTokenResponseSchema.parse(
            await res.json()
        );
        return {
            token: ghResponse.token,
            expires_at: ghResponse.expires_at,
            permissions: ghResponse.permissions,
            repositorySelection: ghResponse.repository_selection,
        };
    }
    async requestToken(
        scopes: string[],
        owner: string,
        repoName?: string
    ): Promise<InstallationToken> {
        const perms = permissionsFromScopes(scopes);
        const installationId = await this.resolveInstallationId(owner);
        return this.getInstallationToken(
            perms,
            installationId,
            repoName ? [repoName] : undefined
        );
    }
    /**
     * Check whether a repository exists via the GitHub API.
     * Returns `false` only on HTTP 404; throws on any other error.
     * Successful lookups are cached for 7 days.
     */
    async repoExists(owner: string, repo: string): Promise<boolean> {
        const cacheKey = `repo_exists::${owner}/${repo}`;
        if ((await this.cacheGet(cacheKey)) === "1") return true;

        const installationId = await this.resolveInstallationId(owner);
        const adminToken = await this.getInstallationToken(
            { administration: "write" },
            installationId
        );

        const checkRes = await fetch(
            `https://api.github.com/repos/${owner}/${repo}`,
            {
                headers: {
                    Authorization: `Bearer ${adminToken.token}`,
                    "User-Agent": "deplodash/1.0",
                },
            }
        );
        if (checkRes.status === 200) {
            await this.cachePut(cacheKey, "1");
            return true;
        }
        if (checkRes.status !== 404) {
            throw new Error(
                `Failed to check repo existence: ${checkRes.status}`
            );
        }
        return false;
    }

    /**
     * Ensure a repository exists. If it doesn't, create it using the
     * GitHub App installation's admin permissions (only when allowCreate is true).
     */
    async ensureRepoExists(
        owner: string,
        repo: string,
        allowCreate = false
    ): Promise<boolean> {
        const exists = await this.repoExists(owner, repo);
        if (exists) return true;
        // Repo not found — either create or reject based on allowCreate
        if (!allowCreate) {
            throw new Error(
                "Failed to check repo existence: Repository not found."
            );
        }

        const cacheKey = `repo_exists::${owner}/${repo}`;
        const installationId = await this.resolveInstallationId(owner);
        const adminToken = await this.getInstallationToken(
            { administration: "write" },
            installationId
        );
        const orgRes = await fetch(`https://api.github.com/orgs/${owner}`, {
            headers: {
                Authorization: `Bearer ${adminToken.token}`,
                "User-Agent": "deplodash/1.0",
            },
        });
        const isOrg = orgRes.status === 200;

        const createUrl = isOrg
            ? `https://api.github.com/orgs/${owner}/repos`
            : `https://api.github.com/user/repos`;

        const createRes = await fetch(createUrl, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${adminToken.token}`,
                "User-Agent": "deplodash/1.0",
                "Content-Type": "application/json",
                Accept: "application/vnd.github+json",
            },
            body: JSON.stringify({
                name: repo,
                private: true,
                auto_init: true,
            }),
        });

        if (!createRes.ok) {
            throw new Error(
                `Failed to create repo ${owner}/${repo}: ${createRes.status}`
            );
        }

        // Cache newly created repo (7 day TTL)
        await this.cachePut(cacheKey, "1");
        return true;
    }
}
