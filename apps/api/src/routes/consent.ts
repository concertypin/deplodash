/**
 * Consent routes — API endpoints for granting and revoking agent token consent.
 *
 * POST /api/consent          — grant consent for an agent
 * POST /api/consent/revoke   — revoke consent for an agent
 * POST /api/consent/oidc        — let an agent mint OIDC tokens for an audience
 * POST /api/consent/oidc/revoke — withdraw that permission
 * GET  /api/consent/oidc/agent   — the signed-in user's agent for a uid (consent page)
 *
 * Both endpoints require a valid session cookie and return JSON.
 */

import { type Context, Hono } from "hono";
import { describeRoute, validator } from "hono-openapi";
import * as z from "zod";
import type { AgentInfo, GitHubUser, HonoEnv } from "@/types";
import type { ParsedAudience } from "@/oidc/audience";
import type { GitHubClient } from "@/github";
import { authGuard } from "@/middleware";
import { TokenService } from "@/token/service";
import { AgentGoneError, ConsentOwnershipError } from "@/errors";
import { notifyWaiters } from "@/token/wait-notifier";
import { APPROVABLE_SCOPES, expandCompoundScopes } from "@/github/scopes";
import { isRateLimited } from "@/rate-limit";
import {
    findAgentByName,
    findAgentByUid,
    isOidcOwner,
} from "@/middleware/agent-auth";
import { parseAudience } from "@/oidc/audience";
import { OidcConsentService, oidcWaiterKey } from "@/oidc/consent";
import {
    SESSION,
    TAGS,
    badRequest,
    errorResponse,
    jsonResponse,
    notAuthenticated,
    okSchema,
    rateLimited,
} from "@/openapi";

// ─── Schema ──────────────────────────────────────────────────────────────────

const agentUidSchema = z
    .string()
    .regex(/^[A-Za-z0-9_-]{22}$/, "Invalid agent uid");

const consentSchema = z.object({
    repo: z
        .string()
        .regex(
            /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})\/[a-zA-Z0-9-._]+$/,
            "Invalid repository format"
        ),
    agent_id: z.string().min(1),
    /** Absent only for agents without a uid. */
    agent_uid: agentUidSchema.optional(),
    scopes: z.union([z.string(), z.array(z.string())]).optional(),
    repo_mode: z
        .enum(["existing-only", "create-if-missing"])
        .default("existing-only"),
});

const revokeSchema = z.object({
    repo: z.string().min(1),
    scopes: z.string().min(1),
    agent_id: z.string().min(1).optional(),
});

const oidcConsentSchema = z.object({
    agent_uid: agentUidSchema,
    audience: z.string().min(1).max(512),
});

const oidcAgentQuerySchema = z.object({ agent_uid: agentUidSchema });

const oidcAgentResponseSchema = z.object({
    agent_id: z.string(),
    label: z.string(),
});

// ─── Routes ──────────────────────────────────────────────────────────────────
// Mounted at /api/consent — relative paths

async function assertApproverCanGrantConsent(
    ghClient: GitHubClient,
    username: string,
    repo: string
): Promise<void> {
    const parts = repo.split("/");
    const owner = parts[0];
    const name = parts[1];
    if (!owner || !name) throw new Error("Invalid repository format");

    // 1. If user is an admin on the existing repo, they are authorized.
    if (await ghClient.checkRepoAdmin(owner, name)) return;

    // 2. If repo doesn't exist, user must own the target namespace or be an org owner.
    if (owner.toLowerCase() === username.toLowerCase()) return;
    if (await ghClient.checkOrgAdmin(owner, username)) return;

    throw new Error(
        `User ${username} lacks administrative authority for repository ${repo}`
    );
}

function oidcConsentResponses(success: string) {
    return {
        200: jsonResponse(success, okSchema),
        400: badRequest("json", { ownError: true }),
        401: notAuthenticated,
        403: errorResponse("Not the agent's owner, or cross-origin request"),
        429: rateLimited,
        500: errorResponse("Internal error"),
    };
}

export const consentRouter = new Hono<HonoEnv>()
    .post(
        "/",
        describeRoute({
            summary: "Allow an agent to use a repository",
            description:
                "Record the user's approval. With `create-if-missing`, also creates the private repository if it does not exist.",
            tags: [TAGS.consent],
            security: SESSION,
            responses: {
                200: jsonResponse("Consent recorded", okSchema),
                400: badRequest("json", { ownError: true }),
                401: notAuthenticated,
                403: errorResponse(
                    "Not a repository administrator, or cross-origin request"
                ),
                404: errorResponse("Agent not found"),
                409: errorResponse("The link was made for another agent"),
                429: rateLimited,
                500: errorResponse(
                    "GitHub refused the request, or an internal error"
                ),
            },
        }),
        authGuard(),
        validator("json", consentSchema),
        async (c) => {
            const {
                repo,
                agent_id,
                agent_uid,
                scopes: rawScopes,
                repo_mode,
            } = c.req.valid("json");
            const origin = c.req.header("Origin");
            if (origin && origin !== new URL(c.req.url).origin) {
                return c.json({ error: "CSRF detected" }, 403);
            }

            if (
                await isRateLimited(
                    c.env.TOKEN_RATE_LIMITER,
                    `ip:${c.req.header("CF-Connecting-IP") || "unknown"}`
                )
            ) {
                return c.json({ error: "Rate limited. Try again later." }, 429);
            }

            try {
                if (!rawScopes) {
                    return c.json(
                        {
                            error: "You must select at least one permission to proceed.",
                        },
                        400
                    );
                }
                const scopeList = [
                    ...new Set(
                        Array.isArray(rawScopes)
                            ? rawScopes
                                  .map((scope) => scope.trim())
                                  .filter(Boolean)
                            : rawScopes
                                  .split(",")
                                  .map((scope) => scope.trim())
                                  .filter(Boolean)
                    ),
                ];
                if (scopeList.length === 0) {
                    return c.json(
                        {
                            error: "You must select at least one permission to proceed.",
                        },
                        400
                    );
                }
                const expandedList = expandCompoundScopes(scopeList);
                const unsupportedScopes = expandedList.filter(
                    (scope) => !APPROVABLE_SCOPES.has(scope)
                );
                if (unsupportedScopes.length > 0) {
                    return c.json(
                        {
                            error: `Cannot approve unsupported scopes: ${unsupportedScopes.join(", ")}`,
                        },
                        400
                    );
                }

                const ghClient = c.get("client")!;
                let grantedBy: string;
                try {
                    grantedBy = (await ghClient.getUser()).login;
                } catch {
                    return c.json(
                        {
                            error: "Failed to verify identity. Please try again.",
                        },
                        401
                    );
                }
                try {
                    await assertApproverCanGrantConsent(
                        ghClient,
                        grantedBy,
                        repo
                    );
                } catch (err: unknown) {
                    return c.json(
                        {
                            error:
                                err instanceof Error
                                    ? err.message
                                    : "Lacks administrative authority for repository",
                        },
                        403
                    );
                }

                // Before any side effect: a consent for a free name would go to
                // whoever registers it.
                const agent = await findAgentByName(c.env.DB, agent_id);
                if (agent === null) {
                    return c.json({ error: "Agent not found" }, 404);
                }
                // The name may have passed to someone else since the link was
                // made. Links without a uid only fit agents without one: every
                // agent registered through the dashboard has a uid.
                if ((agent_uid ?? null) !== agent.uid) {
                    return c.json(
                        {
                            error: "This link does not match the current agent. Ask the agent for a new link.",
                        },
                        409
                    );
                }

                const tokenService = new TokenService(c.env.DB);
                if (repo_mode === "create-if-missing") {
                    const [owner, name] = repo.split("/");
                    if (
                        owner &&
                        name &&
                        !(await ghClient.repoExists(owner, name))
                    ) {
                        try {
                            await ghClient.createRepository(
                                owner,
                                name,
                                true,
                                grantedBy
                            );
                        } catch (error: unknown) {
                            if (
                                !(
                                    error instanceof Error &&
                                    error.message.startsWith("GitHub 422")
                                ) ||
                                !(await ghClient.repoExists(owner, name))
                            ) {
                                throw error;
                            }
                        }
                    }
                }
                await tokenService.recordScopeConsents(
                    { agentId: agent_id, token: agent.token },
                    repo,
                    expandedList,
                    grantedBy,
                    repo_mode
                );
                notifyWaiters(repo, agent_id);
                return c.json({ status: "ok" });
            } catch (err: unknown) {
                // The agent was revoked after the check above.
                if (err instanceof AgentGoneError) {
                    return c.json({ error: "Agent not found" }, 404);
                }
                console.error("consent: failed to grant consent", err);
                return c.json(
                    {
                        error:
                            // GitHub's reason helps the user; others are internal.
                            err instanceof Error &&
                            err.message.startsWith("GitHub ")
                                ? err.message
                                : "Failed to grant consent",
                    },
                    500
                );
            }
        }
    )
    .post(
        "/revoke",
        describeRoute({
            summary: "Withdraw a repository approval",
            tags: [TAGS.consent],
            security: SESSION,
            responses: {
                200: jsonResponse("Consent withdrawn", okSchema),
                400: badRequest("json", { ownError: false }),
                401: notAuthenticated,
                403: errorResponse(
                    "Another user's consent, or cross-origin request"
                ),
                429: rateLimited,
                500: errorResponse("Internal error"),
            },
        }),
        authGuard(),
        validator("json", revokeSchema),
        async (c) => {
            const { repo, scopes, agent_id } = c.req.valid("json");
            // CSRF protection — validate Origin header
            const origin = c.req.header("Origin");
            if (origin && origin !== new URL(c.req.url).origin) {
                return c.json({ error: "CSRF detected" }, 403);
            }
            // Rate limiting — per-IP throttle for consent endpoints
            if (
                await isRateLimited(
                    c.env.TOKEN_RATE_LIMITER,
                    `ip:${c.req.header("CF-Connecting-IP") || "unknown"}`
                )
            ) {
                return c.json({ error: "Rate limited. Try again later." }, 429);
            }
            const client = c.get("client")!;
            const tokenService = new TokenService(c.env.DB);
            try {
                const scopeList = scopes
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean);
                // Resolve the current user's GitHub login for ownership check
                let caller: string;
                try {
                    const user = await client.getUser();
                    caller = user.login;
                } catch {
                    return c.json(
                        {
                            error: "Failed to verify identity. Please try again.",
                        },
                        401
                    );
                }
                await tokenService.revokeConsent(
                    agent_id ?? "",
                    repo,
                    scopeList,
                    caller
                );
                console.log(
                    `REVOKE: repo=${repo} scopeList=${JSON.stringify(
                        scopeList
                    )} scopes=${scopes}`
                );
                return c.json({ status: "ok" });
            } catch (err: unknown) {
                console.error("consent: failed to revoke consent", err);
                if (err instanceof ConsentOwnershipError) {
                    return c.json(
                        { error: "Cannot revoke another user's consent" },
                        403
                    );
                }
                return c.json({ error: "Failed to revoke consent" }, 500);
            }
        }
    )
    .post(
        "/oidc",
        describeRoute({
            summary: "Allow an agent to use an OIDC audience",
            tags: [TAGS.consent],
            security: SESSION,
            responses: oidcConsentResponses("Consent recorded"),
        }),
        authGuard(),
        validator("json", oidcConsentSchema),
        async (c) => {
            const guard = await guardOidcConsentRequest(c);
            if (guard instanceof Response) return guard;
            const { agent, audience, user } = guard;

            const agentUid = agent.info.uid!;
            try {
                await new OidcConsentService(c.env.DB).grant({
                    agentId: agent.info.agent_id,
                    agentUid,
                    audience,
                    grantedBy: user.login,
                });
            } catch (err: unknown) {
                // The agent was revoked after the guard looked it up.
                if (isMissingAgentError(err)) return c.json(NOT_OWNER, 403);
                console.error("consent: failed to grant OIDC consent", err);
                return c.json({ error: "Failed to grant consent" }, 500);
            }
            notifyWaiters(oidcWaiterKey(audience.audience), agentUid);
            return c.json({ status: "ok" });
        }
    )
    .post(
        "/oidc/revoke",
        describeRoute({
            summary: "Withdraw an OIDC audience approval",
            tags: [TAGS.consent],
            security: SESSION,
            responses: oidcConsentResponses("Consent withdrawn"),
        }),
        authGuard(),
        validator("json", oidcConsentSchema),
        async (c) => {
            const guard = await guardOidcConsentRequest(c);
            if (guard instanceof Response) return guard;
            try {
                await new OidcConsentService(c.env.DB).revoke(
                    guard.agent.info.uid!,
                    guard.audience.audience
                );
            } catch (err: unknown) {
                console.error("consent: failed to revoke OIDC consent", err);
                return c.json({ error: "Failed to revoke consent" }, 500);
            }
            return c.json({ status: "ok" });
        }
    )
    .get(
        "/oidc/agent",
        describeRoute({
            summary: "Get one of the user's agents by uid",
            tags: [TAGS.consent],
            security: SESSION,
            responses: {
                200: jsonResponse("The agent", oidcAgentResponseSchema),
                400: badRequest("query", { ownError: false }),
                401: notAuthenticated,
                403: errorResponse("Unknown agent, or not the user's"),
            },
        }),
        authGuard(),
        validator("query", oidcAgentQuerySchema),
        async (c) => {
            const owned = await resolveOwnedOidcAgent(
                c,
                c.req.valid("query").agent_uid
            );
            if (owned instanceof Response) return owned;
            const { info } = owned.agent;
            return c.json({ agent_id: info.agent_id, label: info.label });
        }
    );

/** Whether D1 refused a consent because its agent no longer exists. */
function isMissingAgentError(err: unknown): boolean {
    return (
        err instanceof Error &&
        err.message.includes("FOREIGN KEY constraint failed")
    );
}

const NOT_OWNER = {
    error: "Only the agent's owner can change its OIDC access",
};

/**
 * Resolve `agentUid` to an agent the signed-in user may manage OIDC access
 * for. Unknown and foreign uids get the same 403, so uids of other users'
 * agents cannot be probed.
 */
async function resolveOwnedOidcAgent(
    c: Context<HonoEnv>,
    agentUid: string
): Promise<
    Response | { agent: { token: string; info: AgentInfo }; user: GitHubUser }
> {
    let user: GitHubUser;
    try {
        user = await c.get("client")!.getUser();
    } catch {
        return c.json(
            { error: "Failed to verify identity. Please try again." },
            401
        );
    }
    const agent = await findAgentByUid(c.env.DB, agentUid);
    if (!agent || !isOidcOwner(agent.info, user)) return c.json(NOT_OWNER, 403);
    return { agent, user };
}

/**
 * Shared checks for OIDC consent changes: same-origin, rate limit, a
 * supported audience, and — the security boundary — that the signed-in user
 * owns the agent. Only the owner can let their agent assume cloud
 * identities; Deplodash cannot verify who administers the relying party.
 */
async function guardOidcConsentRequest(
    c: Context<
        HonoEnv,
        string,
        { out: { json: z.infer<typeof oidcConsentSchema> } }
    >
): Promise<
    | Response
    | {
          agent: { token: string; info: AgentInfo };
          audience: ParsedAudience;
          user: GitHubUser;
      }
> {
    const origin = c.req.header("Origin");
    if (origin && origin !== new URL(c.req.url).origin) {
        return c.json({ error: "CSRF detected" }, 403);
    }
    if (
        await isRateLimited(
            c.env.TOKEN_RATE_LIMITER,
            `ip:${c.req.header("CF-Connecting-IP") || "unknown"}`
        )
    ) {
        return c.json({ error: "Rate limited. Try again later." }, 429);
    }
    const { agent_uid, audience: rawAudience } = c.req.valid("json");
    const audience = parseAudience(rawAudience);
    if (!audience) return c.json({ error: "Unsupported audience" }, 400);

    const owned = await resolveOwnedOidcAgent(c, agent_uid);
    if (owned instanceof Response) return owned;
    return { ...owned, audience };
}
