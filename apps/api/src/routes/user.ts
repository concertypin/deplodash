import {
    isAgentOwner,
    listAgentTokens,
    registerAgentToken,
    revokeAgentToken,
    verifyAgentToken,
} from "@/middleware/agent-auth";
import { OidcConsentService, type OidcConsentRecord } from "@/oidc/consent";
import { agentSubject } from "@/oidc/token";
import { randomBytes } from "@/crypto";
import { DuplicateAgentIdError } from "@/errors";
import { describeRoute, validator } from "hono-openapi";
import { z } from "zod";

const createAgentSchema = z.object({
    agent_id: z
        .string()
        .min(1, "Agent ID is required")
        .max(64, "Agent ID too long"),
    label: z.string().max(128, "Label too long").optional(),
});

const revokeAgentSchema = z.object({
    token: z.string().min(1, "Token is required"),
});

// ─── Responses ───────────────────────────────────────────────────────────────

const userTokenSchema = z.object({
    status: z.literal("ok"),
    /** The user's GitHub OAuth access token. */
    token: z.string(),
});

const profileSchema = z.object({
    login: z.string(),
    avatarUrl: z.string(),
    name: z.string().nullable(),
});

const consentsSchema = z.object({
    consents: z.array(
        z.object({
            repo: z.string(),
            /** Comma-separated. */
            scopes: z.string(),
            granted_at: z.string(),
            requested_scopes: z.string().exactOptional(),
            granted_by: z.string().exactOptional(),
            agent_id: z.string().exactOptional(),
            repo_mode: z
                .enum(["existing-only", "create-if-missing"])
                .exactOptional(),
        }) satisfies z.ZodType<ConsentEntry>
    ),
});

const oidcConsentsSchema = z.object({
    consents: z.array(
        z.object({
            agent_id: z.string(),
            agent_uid: z.string(),
            audience: z.string(),
            provider: z.literal("gcp"),
            granted_by: z.string(),
            granted_at: z.string(),
        }) satisfies z.ZodType<OidcConsentRecord>
    ),
});

const agentListSchema = z.object({
    status: z.literal("ok"),
    tokens: z.array(
        z.object({
            token: z.string(),
            agent_id: z.string(),
            label: z.string(),
            created_at: z.string(),
            /** Absent, like `oidc_subject`, for agents that predate OIDC. */
            uid: z.string().optional(),
            oidc_subject: z.string().optional(),
        })
    ),
});

const createdAgentSchema = z.object({
    status: z.literal("ok"),
    token: z.string(),
    info: z.object({
        agent_id: z.string(),
        label: z.string(),
        created_at: z.string(),
        created_by: z.string(),
        oidc_subject: z.string(),
    }),
});

/**
 * User token API — returns the authenticated GitHub user's OAuth token,
 * user profile, and consent list.
 *
 * GET /api/user/token   — user's personal OAuth access token
 * GET /api/user/me      — current GitHub user profile
 * GET /api/user/consents — user's granted consent list
 * GET /api/user/oidc-consents — OIDC audiences approved for the user's agents
 *
 * All endpoints require a valid session cookie (set by OAuth login via /auth/github).
 * `route.ts` runs `sessionMiddleware` for them. Do not add it here as well: it
 * would use the single-use refresh token twice and sign the user out.
 * Returns 401 if not authenticated.
 */

import { Hono } from "hono";
import type { AgentInfo, ConsentEntry, HonoEnv } from "@/types";
import { authGuard } from "@/middleware";
import { TokenService } from "@/token/service";
import {
    SESSION,
    TAGS,
    badRequest,
    errorResponse,
    jsonResponse,
    notAuthenticated,
    okSchema,
    unexpectedError,
} from "@/openapi";

export const userRouter = new Hono<HonoEnv>()

    // GET /api/user/token — returns user's OAuth access token
    .get(
        "/token",
        describeRoute({
            summary: "Get the user's GitHub access token",
            tags: [TAGS.user],
            security: SESSION,
            responses: {
                200: jsonResponse("The token", userTokenSchema),
                401: notAuthenticated,
            },
        }),
        (c) => {
            const token = c.get("gh_token");

            if (!token) {
                return c.json({ error: "Not authenticated" }, 401);
            }

            return c.json({
                status: "ok",
                token,
            });
        }
    )

    // GET /api/user/me — returns current GitHub user profile
    .get(
        "/me",
        describeRoute({
            summary: "Get the user's GitHub profile",
            tags: [TAGS.user],
            security: SESSION,
            responses: {
                200: jsonResponse("The profile", profileSchema),
                401: notAuthenticated,
                500: unexpectedError,
            },
        }),
        authGuard(),
        async (c) => {
            const client = c.get("client")!;
            const user = await client.getUser();

            return c.json({
                login: user.login,
                avatarUrl: user.avatar_url,
                name: user.name,
            });
        }
    )

    // GET /api/user/consents — returns user's granted consents
    .get(
        "/consents",
        describeRoute({
            summary: "List the user's repository approvals",
            tags: [TAGS.user],
            security: SESSION,
            responses: {
                200: jsonResponse("The approvals", consentsSchema),
                401: notAuthenticated,
                500: unexpectedError,
            },
        }),
        authGuard(),
        async (c) => {
            const client = c.get("client")!;
            const user = await client.getUser();
            const tokenService = new TokenService(c.env.DB);
            const consents = await tokenService.listConsents(user.login);

            return c.json({ consents });
        }
    )

    // GET /api/user/oidc-consents — OIDC audiences approved for the user's agents
    .get(
        "/oidc-consents",
        describeRoute({
            summary: "List the OIDC audiences approved for the user's agents",
            tags: [TAGS.user],
            security: SESSION,
            responses: {
                200: jsonResponse("The approvals", oidcConsentsSchema),
                401: notAuthenticated,
                500: unexpectedError,
            },
        }),
        authGuard(),
        async (c) => {
            const client = c.get("client")!;
            const user = await client.getUser();
            const consents = await new OidcConsentService(
                c.env.DB
            ).listForOwner(user);
            return c.json({ consents });
        }
    )

    // Agent token management routes
    .get(
        "/agent/list",
        describeRoute({
            summary: "List the user's agents and their tokens",
            tags: [TAGS.user],
            security: SESSION,
            responses: {
                200: jsonResponse("The agents", agentListSchema),
                401: notAuthenticated,
                500: unexpectedError,
            },
        }),
        authGuard(),
        async (c) => {
            const client = c.get("client")!;
            const user = await client.getUser();

            const userTokens = await listAgentTokens(c.env.DB, user);

            // Agents created before OIDC support have no uid and never get one
            // at runtime (see isOidcOwner), so they have no OIDC subject.
            const tokens = userTokens.map((t) => ({
                token: t.token,
                agent_id: t.info.agent_id,
                label: t.info.label,
                created_at: t.info.created_at,
                ...(t.info.uid
                    ? {
                          uid: t.info.uid,
                          oidc_subject: agentSubject(t.info.uid),
                      }
                    : {}),
            }));

            return c.json({ status: "ok", tokens });
        }
    )

    .post(
        "/agent/create",
        describeRoute({
            summary: "Create an agent token",
            tags: [TAGS.user],
            security: SESSION,
            responses: {
                200: jsonResponse("Agent created", createdAgentSchema),
                401: notAuthenticated,
                400: badRequest("json", { ownError: false }),
                409: errorResponse("The agent ID is taken"),
                500: unexpectedError,
            },
        }),
        authGuard(),
        validator("json", createAgentSchema),
        async (c) => {
            const client = c.get("client")!;
            const user = await client.getUser();
            const { agent_id, label } = c.req.valid("json");

            const token = randomBytes(24);
            let info: AgentInfo;
            try {
                info = await registerAgentToken(
                    c.env.DB,
                    token,
                    agent_id,
                    label,
                    user.login,
                    user.id
                );
            } catch (err: unknown) {
                if (err instanceof DuplicateAgentIdError) {
                    return c.json({ error: "Agent ID already exists" }, 409);
                }
                throw err;
            }

            return c.json({
                status: "ok",
                token,
                info: {
                    agent_id: info.agent_id,
                    label: info.label,
                    created_at: info.created_at,
                    created_by: user.login,
                    oidc_subject: agentSubject(info.uid!),
                },
            });
        }
    )

    .post(
        "/agent/revoke",
        describeRoute({
            summary: "Revoke an agent token",
            tags: [TAGS.user],
            security: SESSION,
            responses: {
                200: jsonResponse("Agent revoked", okSchema),
                401: notAuthenticated,
                400: badRequest("json", { ownError: false }),
                403: errorResponse("Unknown token, or not the user's"),
                500: unexpectedError,
            },
        }),
        authGuard(),
        validator("json", revokeAgentSchema),
        async (c) => {
            const client = c.get("client")!;
            const user = await client.getUser();
            const { token } = c.req.valid("json");

            const info = await verifyAgentToken(c.env.DB, token);
            if (!info || !isAgentOwner(info, user)) {
                return c.json({ error: "Forbidden or token not found" }, 403);
            }

            await revokeAgentToken(c.env.DB, token);
            return c.json({ status: "ok" });
        }
    );
