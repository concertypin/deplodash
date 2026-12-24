import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { router } from "@/route";
import { TokenService } from "@/token/service";
import {
    clearDb,
    generateTestKeyPair,
    insertAgent,
    jsonResponse,
    makeBaseEnv,
} from "@tests/helpers";

/**
 * Consents last 90 days and tokens are cached for up to an hour, so both can
 * still name a scope after it was removed from the supported list.
 */
describe("a scope that was approved before its removal", () => {
    const REPO = "org/repo";
    const RETIRED = "members:write";
    let github: ReturnType<typeof vi.fn<typeof fetch>>;

    beforeEach(async () => {
        await clearDb(env.DB);
        await insertAgent(env.DB, { token: "agent-token", agent_id: "bot" });
        await new TokenService(env.DB).recordConsent("bot", REPO, [RETIRED]);
        github = vi.fn<typeof fetch>((input) => {
            const url = input instanceof Request ? input.url : String(input);
            return Promise.resolve(
                jsonResponse(
                    url.endsWith("/access_tokens")
                        ? {
                              token: "ghs_new",
                              expires_at: "2099-01-01T00:00:00Z",
                              permissions: { metadata: "read" },
                              repository_selection: "selected",
                          }
                        : { id: 1, account: { login: "org" } }
                )
            );
        });
        vi.stubGlobal("fetch", github);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    async function send(
        method: string,
        path: string,
        scopes: string[]
    ): Promise<Response> {
        return await router.request(
            `http://localhost${path}`,
            {
                method,
                headers: {
                    "Content-Type": "application/json",
                    Authorization: "Bearer agent-token",
                },
                body: JSON.stringify({ repo: REPO, scopes }),
            },
            makeBaseEnv({
                DB: env.DB,
                GITHUB_APP_PRIVATE_KEY: (await generateTestKeyPair()).pkcs8Pem,
            })
        );
    }

    it("does not return the token cached for it", async () => {
        await new TokenService(env.DB).cacheToken(
            "bot",
            REPO,
            [RETIRED],
            "ghs_cached_org_wide",
            "2099-01-01T00:00:00Z"
        );
        const res = await send("POST", "/api/token", [RETIRED]);
        expect(await res.text()).not.toContain("ghs_cached_org_wide");
        expect(res.status).toBe(400);
    });

    it("is not reported as granted on a new token", async () => {
        const res = await send("POST", "/api/token", [
            "contents:read",
            RETIRED,
        ]);
        expect(res.status).toBe(400);
        expect(await res.text()).toContain(RETIRED);
        expect(github).not.toHaveBeenCalled();
    });

    it("does not end the wait for approval", async () => {
        const res = await send("QUERY", "/api/wait", [RETIRED]);
        expect(res.status).toBe(400);
    });
});
