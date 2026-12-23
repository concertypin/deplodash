import { describe, expect, it, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import { clearDb } from "@tests/helpers";
import { testClient } from "hono/testing";
import { Hono } from "hono";
import type { HonoEnv } from "@/types";
import { DuplicateAgentIdError } from "@/errors";
import { z } from "zod";

const errorResponseSchema = z.object({ error: z.string() });

const MIN_ENV: HonoEnv["Bindings"] = {
    ENCRYPTION_SECRET: "test-secret-1234567890123456",
    GITHUB_CLIENT_ID: "test-client",
    GITHUB_CLIENT_SECRET: "test-secret",
    CALLBACK_URL: "http://localhost:5178/callback",
    DB: env.DB,
} as HonoEnv["Bindings"];

describe("agentAuthMiddleware", () => {
    let app: Hono<HonoEnv>;
    let client: ReturnType<typeof testClient>;

    beforeEach(async () => {
        // Clear D1
        await clearDb(env.DB);

        // Create a simple Hono app that uses the agentAuthMiddleware
        app = new Hono<HonoEnv>().post(
            "/test",
            async (c, next) => {
                const { agentAuthMiddleware } =
                    await import("@/middleware/agent-auth");
                return agentAuthMiddleware()(c, next);
            },
            (c) => {
                const agentId = c.get("agent_id");
                return c.json({ agent_id: agentId });
            }
        );
        client = testClient(app, MIN_ENV) as typeof client;
    });

    it("returns 401 when no Authorization header", async () => {
        const resp = await client.test!.$post({});
        expect(resp.status).toBe(401);
        const body = errorResponseSchema.parse(await resp.json());
        expect(body.error).toContain("Missing");
    });

    it("returns 401 when token is not registered", async () => {
        const resp = await client.test!.$post(
            {},
            { headers: { Authorization: "Bearer nonexistent-token" } }
        );
        expect(resp.status).toBe(401);
        const body = errorResponseSchema.parse(await resp.json());
        expect(body.error).toContain("Invalid");
    });

    it("returns 200 with agent_id when token is valid", async () => {
        const { registerAgentToken } = await import("@/middleware/agent-auth");
        await registerAgentToken(
            MIN_ENV.DB,
            "test-agent-token-123",
            "agent-42",
            "My Agent"
        );

        const resp = await client.test!.$post(
            {},
            { headers: { Authorization: "Bearer test-agent-token-123" } }
        );
        expect(resp.status).toBe(200);
        const body = (await resp.json()) as Record<string, unknown>;
        expect(body.agent_id).toBe("agent-42");
    });
});

const OWNER = { login: "owner", id: 1 };

describe("registerAgentToken / revokeAgentToken / listAgentTokens", () => {
    beforeEach(async () => {
        await clearDb(env.DB);
    });

    it("registers and lists agent tokens", async () => {
        const { registerAgentToken, listAgentTokens } =
            await import("@/middleware/agent-auth");

        await registerAgentToken(
            MIN_ENV.DB,
            "token-1",
            "agent-1",
            "Agent One",
            OWNER.login,
            OWNER.id
        );
        await registerAgentToken(
            MIN_ENV.DB,
            "token-2",
            "agent-2",
            "Agent Two",
            OWNER.login,
            OWNER.id
        );

        const tokens = await listAgentTokens(MIN_ENV.DB, OWNER);
        expect(tokens).toHaveLength(2);
        const agentIds = tokens.map((t) => t.info.agent_id).sort();
        expect(agentIds).toEqual(["agent-1", "agent-2"]);
    });

    it("revokes an agent token", async () => {
        const { registerAgentToken, revokeAgentToken, verifyAgentToken } =
            await import("@/middleware/agent-auth");

        await registerAgentToken(
            MIN_ENV.DB,
            "token-revoke",
            "agent-revoke",
            "To Revoke"
        );
        expect(
            await verifyAgentToken(MIN_ENV.DB, "token-revoke")
        ).not.toBeNull();

        await revokeAgentToken(MIN_ENV.DB, "token-revoke");
        expect(await verifyAgentToken(MIN_ENV.DB, "token-revoke")).toBeNull();
    });

    it("returns empty list when no tokens exist", async () => {
        const { listAgentTokens } = await import("@/middleware/agent-auth");
        const tokens = await listAgentTokens(MIN_ENV.DB, OWNER);
        expect(tokens).toEqual([]);
    });

    it("lets only one of two concurrent registrations claim an agent_id", async () => {
        const { registerAgentToken, listAgentTokens } =
            await import("@/middleware/agent-auth");

        const results = await Promise.allSettled(
            ["token-1", "token-2"].map((token) =>
                registerAgentToken(
                    env.DB,
                    token,
                    "contested",
                    undefined,
                    OWNER.login,
                    OWNER.id
                )
            )
        );
        expect(results.map((r) => r.status).sort()).toEqual([
            "fulfilled",
            "rejected",
        ]);
        expect(
            results.find((r) => r.status === "rejected")?.reason
        ).toBeInstanceOf(DuplicateAgentIdError);
        expect(await listAgentTokens(env.DB, OWNER)).toHaveLength(1);
    });
});

describe("verifyAgentToken", () => {
    beforeEach(async () => {
        await clearDb(env.DB);
    });

    it("returns null for non-existent token", async () => {
        const { verifyAgentToken } = await import("@/middleware/agent-auth");
        const result = await verifyAgentToken(MIN_ENV.DB, "no-such-token");
        expect(result).toBeNull();
    });
});

describe("extractBearerToken", () => {
    it("handles missing Authorization header", async () => {
        const app = new Hono<HonoEnv>().post(
            "/test",
            async (c, next) => {
                const { agentAuthMiddleware } =
                    await import("@/middleware/agent-auth");
                return agentAuthMiddleware()(c, next);
            },
            (c) => c.json({ ok: true })
        );
        const client = testClient(app, MIN_ENV);

        const resp = await client.test.$post();
        expect(resp.status).toBe(401);
    });

    it("handles Bearer token without 'Bearer' prefix", async () => {
        const app = new Hono<HonoEnv>().post(
            "/test",
            async (c, next) => {
                const { agentAuthMiddleware } =
                    await import("@/middleware/agent-auth");
                return agentAuthMiddleware()(c, next);
            },
            (c) => c.json({ ok: true })
        );
        const client = testClient(app, MIN_ENV);

        const resp = await client.test.$post(
            {},
            { headers: { Authorization: "Token my-token" } }
        );
        expect(resp.status).toBe(401);
    });
});
