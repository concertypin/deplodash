/**
 * Agent token routes — Issue GitHub Installation Tokens to authenticated agents.
 *
 * Mounted at /api — paths are relative (/api/token).
 *
 * Flow:
 *   1. Agent POST /api/token with Bearer token + { repo, scopes }
 *   2. If repo doesn't exist → auto-create it (requires admin permission)
 *   3. If consent exists → return token (200)
 *   4. If no consent → return needs_consent with URL (202)
 */

import { Hono } from "hono";
import { validator, describeRoute, resolver } from "hono-openapi";
import * as z from "zod";
import type { HonoEnv } from "@/types";
import { agentAuthMiddleware } from "@/middleware/agent-auth";
import { bodyLimit } from "hono/body-limit";
import { TokenService } from "@/token/service";
import { GitHubApp } from "@/github/app";
import { addWaiter } from "@/token/wait-notifier";
import { APPROVABLE_SCOPES, expandCompoundScopes } from "@/github/scopes";
import { buildConsentUrl } from "@/helpers";
import { isRateLimited } from "@/rate-limit";
import { waitForApproval } from "@/token/long-poll";

// ─── Schemas ─────────────────────────────────────────────────────────────────

const requestTokenSchema = z
    .object({
        repo: z
            .string()
            .regex(
                /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})\/[a-zA-Z0-9-._]+$/,
                "Invalid repository format"
            ),
        scopes: z.array(z.string().min(1)).min(1).default(["contents:read"]),
        repo_mode: z
            .enum(["existing-only", "create-if-missing"])
            .default("existing-only"),
    })
    .transform(({ repo, scopes, repo_mode }) => {
        const [owner, name] = repo.split("/");
        const normalized = expandCompoundScopes(scopes);
        return {
            repo,
            owner: owner!,
            name: name!,
            scopes: normalized,
            repo_mode,
        };
    })
    // Consents and cached tokens outlive a scope's removal from the list, so
    // an unsupported scope must not reach them.
    .superRefine(({ scopes }, ctx) => {
        const unsupported = scopes.filter((s) => !APPROVABLE_SCOPES.has(s));
        if (unsupported.length > 0) {
            ctx.addIssue({
                code: "custom",
                path: ["scopes"],
                message: `Unsupported scopes: ${unsupported.join(", ")}`,
            });
        }
    });

const tokenResponseSchema = z.object({
    status: z.literal("ok"),
    token: z.string(),
    expires_at: z.string(),
    effective_scopes: z.array(z.string()).optional(),
    consent_url: z.string().optional(),
});

const needsConsentResponseSchema = z.object({
    status: z.literal("needs_consent"),
    url: z.string(),
    requested_scopes: z.array(z.string()).optional(),
    approved_scopes: z.array(z.string()).optional(),
});

const errorResponseSchema = z.object({
    error: z.string(),
});
const KNOWN_SAFE_ERRORS: RegExp[] = [
    /^GitHub App is not installed/i,
    /^Failed to check (org|user) installation/i,
    /^Failed to check repo existence/i,
    /^Failed to create repo/i,
    /^GitHub App token request failed/i,
    /^Could not resolve installation/i,
    /^Repository not found and creation was not approved/i,
];

// ─── Routes ──────────────────────────────────────────────────────────────────
// Mounted at /api — relative paths

export const tokenRouter = new Hono<HonoEnv>().post(
    "/token",
    bodyLimit({ maxSize: 50 * 1024 }),
    agentAuthMiddleware(),
    describeRoute({
        description:
            "Request a scoped GitHub Installation Token for a repository",
        responses: {
            200: {
                description: "Token issued",
                content: {
                    "application/json": {
                        schema: resolver(tokenResponseSchema),
                    },
                },
            },
            202: {
                description:
                    "Consent required — user must approve via the returned URL",
                content: {
                    "application/json": {
                        schema: resolver(needsConsentResponseSchema),
                    },
                },
            },
            400: {
                description: "Bad request",
                content: {
                    "application/json": {
                        schema: resolver(errorResponseSchema),
                    },
                },
            },
            401: {
                description: "Invalid or missing agent token",
                content: {
                    "application/json": {
                        schema: resolver(errorResponseSchema),
                    },
                },
            },
        },
    }),
    validator("json", requestTokenSchema),
    async (c) => {
        const { repo, owner, name, scopes, repo_mode } = c.req.valid("json");

        // Check if GitHub App is configured
        const appId = c.env.GITHUB_APP_ID;
        const privateKey = c.env.GITHUB_APP_PRIVATE_KEY;
        if (!appId || !privateKey) {
            return c.json(
                {
                    error: "GitHub App not configured. Set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY.",
                },
                500
            );
        }

        try {
            const gh = new GitHubApp(appId, privateKey);
            const tokenService = new TokenService(c.env.DB);
            const agentId = c.get("agent_id")!;
            const agentUid = c.get("agent")!.info.uid;

            // Rate limiting — per-agent throttle to protect GitHub API quota
            if (
                await isRateLimited(c.env.TOKEN_RATE_LIMITER, `repo:${agentId}`)
            ) {
                return c.json({ error: "Rate limited. Try again later." }, 429);
            }

            // Determine base URL for consent redirect
            const url = new URL(c.req.url);
            const baseUrl = `${url.protocol}//${url.host}`;

            // Check consent — supports granular approval (user may have approved a subset)
            const effectiveScopes: string[] | null =
                await tokenService.findConsentScopes(agentId, repo, scopes);

            if (!effectiveScopes) {
                // No matching consent found — check whether user has approved ANY scopes for this repo
                const approvedScopes = await tokenService.getAllApprovedScopes(
                    agentId,
                    repo
                );

                return c.json(
                    {
                        status: "needs_consent",
                        url: buildConsentUrl(baseUrl, {
                            repo,
                            agentId,
                            agentUid,
                            scopes,
                            repoMode: repo_mode,
                        }),
                        requested_scopes: scopes,
                        approved_scopes:
                            approvedScopes.length > 0
                                ? approvedScopes
                                : undefined,
                    },
                    202
                );
            }

            // Partial consent is intentional (the consent page supports
            // granular selection): still issue a narrowed token, but surface
            // a consent URL re-requesting the full scope set so clients that
            // require it (e.g. the git credential helper) can forward it
            // instead of looping.
            const hasMissingScopes = scopes.some(
                (scope) => !effectiveScopes.includes(scope)
            );
            const consentUrlForMissing = hasMissingScopes
                ? buildConsentUrl(baseUrl, {
                      repo,
                      agentId,
                      agentUid,
                      scopes,
                      repoMode: repo_mode,
                  })
                : undefined;

            // Effective scopes may differ from requested if user approved only a subset
            // Check cache for the effective scopes
            const cached = await tokenService.getCachedToken(
                agentId,
                repo,
                effectiveScopes
            );
            if (cached) {
                return c.json({
                    status: "ok",
                    token: cached.token,
                    expires_at: cached.expires_at,
                    effective_scopes: effectiveScopes,
                    consent_url: consentUrlForMissing,
                });
            }

            // Determine whether to allow repo creation from stored consent repo_mode
            const consentMode = await tokenService.getConsentRepositoryMode(
                agentId,
                repo,
                effectiveScopes
            );
            const allowCreate =
                repo_mode === "create-if-missing" &&
                consentMode === "create-if-missing";
            try {
                await gh.ensureRepoExists(owner, name, allowCreate);
            } catch (err: unknown) {
                if (
                    err instanceof Error &&
                    !allowCreate &&
                    err.message.includes("Repository not found")
                ) {
                    // Mode upgrade: the agent requests create-if-missing but
                    // the stored consent only permits existing-only. Surface
                    // a fresh consent URL so the user can approve creation.
                    if (repo_mode === "create-if-missing") {
                        return c.json(
                            {
                                status: "needs_consent",
                                url: buildConsentUrl(baseUrl, {
                                    repo,
                                    agentId,
                                    agentUid,
                                    scopes,
                                    repoMode: "create-if-missing",
                                }),
                                requested_scopes: scopes,
                                approved_scopes: effectiveScopes,
                            },
                            202
                        );
                    }
                    throw new Error(
                        "Repository not found and creation was not approved.",
                        { cause: err }
                    );
                }
                throw err;
            }
            const tokenResult = await gh.requestToken(
                effectiveScopes,
                owner,
                name
            );
            await tokenService.cacheToken(
                agentId,
                repo,
                effectiveScopes,
                tokenResult.token,
                tokenResult.expires_at
            );

            return c.json({
                status: "ok",
                token: tokenResult.token,
                expires_at: tokenResult.expires_at,
                effective_scopes: effectiveScopes,
                consent_url: consentUrlForMissing,
            });
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            // Sanitize: only pass through known-safe messages; use generic fallback
            const safe = KNOWN_SAFE_ERRORS.some((p) => p.test(msg))
                ? msg
                : "An internal error occurred while processing the token request.";
            return c.json({ error: safe }, 500);
        }
    }
);

tokenRouter.on(
    "QUERY",
    "/wait",
    bodyLimit({ maxSize: 50 * 1024 }),
    agentAuthMiddleware(),
    describeRoute({
        description:
            "Wait for a user to approve a token request (Long Polling)",
        responses: {
            204: {
                description: "Consent granted",
            },
            403: {
                description:
                    "Timeout (Consent not granted within the wait period)",
                content: {
                    "application/json": {
                        schema: resolver(errorResponseSchema),
                    },
                },
            },
            400: {
                description: "Bad request",
                content: {
                    "application/json": {
                        schema: resolver(errorResponseSchema),
                    },
                },
            },
            401: {
                description: "Invalid or missing agent token",
                content: {
                    "application/json": {
                        schema: resolver(errorResponseSchema),
                    },
                },
            },
        },
    }),
    validator("json", requestTokenSchema),
    async (c) => {
        const { repo, scopes } = c.req.valid("json");
        const agentId = c.get("agent_id")!;
        // Rate limiting — per-agent throttle
        if (await isRateLimited(c.env.TOKEN_RATE_LIMITER, `repo:${agentId}`)) {
            return c.json({ error: "Rate limited. Try again later." }, 429);
        }
        const tokenService = new TokenService(c.env.DB);

        // First check if consent is already granted. Any approved subset of
        // the requested scopes counts (findConsentScopes returns the approved
        // intersection); POST /api/token then issues a narrowed token and
        // reports the missing scopes through `consent_url`.
        const effectiveScopes = await tokenService.findConsentScopes(
            agentId,
            repo,
            scopes
        );
        if (effectiveScopes) {
            return new Response(null, { status: 204 });
        }

        // Wait for up to 1 minute 30 seconds (90s)
        const outcome = await waitForApproval({
            check: async () =>
                (await tokenService.findConsentScopes(
                    agentId,
                    repo,
                    scopes
                )) !== null,
            subscribe: (onNotify) => addWaiter(repo, agentId, onNotify),
            signal: c.req.raw.signal,
        });
        if (outcome === "approved") return new Response(null, { status: 204 });
        if (outcome === "aborted") return new Response(null, { status: 499 });
        return c.json({ error: "Timeout waiting for consent approval" }, 403);
    }
);
