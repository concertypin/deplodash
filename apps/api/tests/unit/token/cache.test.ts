import { describe, expect, it, assert, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import { clearDb, seedAgents } from "@tests/helpers";
import { TokenService } from "@/token/service";

describe("TokenService — cache & requestToken", () => {
    let service: TokenService;

    beforeEach(async () => {
        await clearDb(env.DB);
        await seedAgents(env.DB, "test-agent");
        service = new TokenService(env.DB);
    });

    describe("token caching", () => {
        it("returns null when no cached token exists", async () => {
            const result = await service.getCachedToken(
                "test-agent",
                "owner/repo",
                ["contents:read"]
            );
            expect(result).toBeNull();
        });

        it("returns cached token after caching", async () => {
            const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
            await service.cacheToken(
                "test-agent",
                "owner/repo",
                ["contents:read"],
                "ghs_test",
                future
            );
            const cached = await service.getCachedToken(
                "test-agent",
                "owner/repo",
                ["contents:read"]
            );
            expect(cached).not.toBeNull();
            expect(cached!.token).toBe("ghs_test");
        });

        it("returns null for expired cached token", async () => {
            const expired = new Date(Date.now() - 60 * 60 * 1000).toISOString();
            await service.cacheToken(
                "test-agent",
                "owner/repo",
                ["contents:read"],
                "ghs_expired",
                expired
            );
            const cached = await service.getCachedToken(
                "test-agent",
                "owner/repo",
                ["contents:read"]
            );
            expect(cached).toBeNull();
        });

        it("does not cache token that is too close to expiry", async () => {
            const tooClose = new Date(Date.now() + 2 * 60 * 1000).toISOString();
            await service.cacheToken(
                "test-agent",
                "owner/repo",
                ["contents:read"],
                "ghs_short",
                tooClose
            );
            const cached = await service.getCachedToken(
                "test-agent",
                "owner/repo",
                ["contents:read"]
            );
            expect(cached).toBeNull();
        });

        it("preserves token expiry metadata for far-future token", async () => {
            const farFuture = new Date(
                Date.now() + 48 * 60 * 60 * 1000
            ).toISOString();
            await service.cacheToken(
                "test-agent",
                "owner/repo",
                ["contents:read"],
                "ghs_long",
                farFuture
            );
            const cached = await service.getCachedToken(
                "test-agent",
                "owner/repo",
                ["contents:read"]
            );
            expect(cached).not.toBeNull();
            assert(cached);
            expect(cached.expires_at).toBe(farFuture);
        });
    });

    describe("requestToken", () => {
        it("returns needs_consent when no consent exists and no cache", async () => {
            const result = await service.requestToken(
                {
                    repo: "owner/repo",
                    scopes: ["contents:read"],
                    baseUrl: "http://test",
                    agentId: "test-agent",
                },
                () =>
                    Promise.resolve({
                        token: "ghs_test",
                        expires_at: new Date(
                            Date.now() + 3600000
                        ).toISOString(),
                    })
            );
            expect(result.status).toBe("needs_consent");
            if (result.status !== "needs_consent") return;
            expect(result.url).toContain("/auth/consent");
        });

        it("returns ok when consent exists", async () => {
            await service.recordConsent("test-agent", "owner/repo", [
                "contents:read",
            ]);
            const result = await service.requestToken(
                {
                    repo: "owner/repo",
                    scopes: ["contents:read"],
                    baseUrl: "http://test",
                    agentId: "test-agent",
                },
                () =>
                    Promise.resolve({
                        token: "ghs_test",
                        expires_at: new Date(
                            Date.now() + 3600000
                        ).toISOString(),
                    })
            );
            expect(result.status).toBe("ok");
            assert(result.status === "ok");
            expect(result.token).toBe("ghs_test");
        });

        it("returns cached token on subsequent calls", async () => {
            await service.recordConsent("test-agent", "owner/repo", [
                "contents:read",
            ]);
            let callCount = 0;
            const getToken = () => {
                callCount++;
                return Promise.resolve({
                    token: `ghs_${callCount}`,
                    expires_at: new Date(Date.now() + 3600000).toISOString(),
                });
            };

            const first = await service.requestToken(
                {
                    repo: "owner/repo",
                    scopes: ["contents:read"],
                    baseUrl: "http://test",
                    agentId: "test-agent",
                },
                getToken
            );
            expect(first.status).toBe("ok");
            if (first.status !== "ok") return;
            expect(first.token).toBe("ghs_1");

            const second = await service.requestToken(
                {
                    repo: "owner/repo",
                    scopes: ["contents:read"],
                    baseUrl: "http://test",
                    agentId: "test-agent",
                },
                getToken
            );
            expect(second.status).toBe("ok");
            if (second.status !== "ok") return;
            expect(second.token).toBe("ghs_1");
            expect(callCount).toBe(1);
        });
    });
});
