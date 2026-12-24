import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { encryptWith, getOrInitKey } from "@/crypto";
import app from "@/index";
import type { SessionPayload } from "@/types";
import { clearDb, makeBaseEnv, TEST_SECRET } from "@tests/helpers";

/**
 * GitHub access tokens last 8 hours, and each refresh token works only once.
 * Refreshing twice in one request fails the second time, which signs the user
 * out. This goes through the whole app, as the cause was in how it is wired up.
 */
describe("a session whose access token has expired", () => {
    let refreshes: number;

    beforeEach(async () => {
        await clearDb(env.DB);
        refreshes = 0;
        let validRefreshToken = "refresh-0";
        vi.stubGlobal(
            "fetch",
            vi.fn<typeof fetch>(async (input, init) => {
                const request = new Request(input, init);
                const { pathname } = new URL(request.url);
                if (pathname === "/login/oauth/access_token") {
                    refreshes++;
                    if (!(await request.text()).includes(validRefreshToken)) {
                        return Response.json({ error: "bad_refresh_token" });
                    }
                    validRefreshToken = `refresh-${refreshes}`;
                    return Response.json({
                        access_token: `access-${refreshes}`,
                        refresh_token: validRefreshToken,
                        expires_in: 28_800,
                        refresh_token_expires_in: 15_897_600,
                        token_type: "bearer",
                        scope: "",
                    });
                }
                return pathname === "/user"
                    ? Response.json({
                          login: "me",
                          id: 1,
                          avatar_url: "",
                          name: null,
                      })
                    : new Response("Not Found", { status: 404 });
            })
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it.each([
        ["GET", "/api/user/token", 200],
        ["GET", "/api/user/me", 200],
        ["GET", "/api/user/consents", 200],
        ["GET", "/api/user/oidc-consents", 200],
        ["GET", "/api/user/agent/list", 200],
        // An empty body is invalid, but the session comes first.
        ["POST", "/api/user/agent/create", 400],
        ["POST", "/api/user/agent/revoke", 400],
    ])(
        "%s %s refreshes it once and stays signed in",
        async (method, path, status) => {
            const session: SessionPayload = {
                accessToken: "access-0",
                refreshToken: "refresh-0",
                accessExpiresAt: Date.now() - 1000,
                refreshExpiresAt: Date.now() + 86_400_000,
                v: 2,
            };
            const cookie = await encryptWith(
                await getOrInitKey(TEST_SECRET),
                JSON.stringify(session)
            );

            const res = await app.request(
                `http://localhost${path}`,
                {
                    method,
                    headers: {
                        Cookie: `session=${cookie}`,
                        "Content-Type": "application/json",
                    },
                    ...(method === "POST" ? { body: "{}" } : {}),
                },
                makeBaseEnv({ DB: env.DB })
            );

            expect(res.status).toBe(status);
            expect(refreshes).toBe(1);
            const cookies = res.headers.getSetCookie();
            expect(cookies).toHaveLength(1);
            expect(cookies[0]).not.toContain("Max-Age=0");
        }
    );
});
