/** What the consent routes store, and whose consents they show or delete. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { nowSeconds } from "@/db";
import { router } from "@/route";
import { addWaiter } from "@/token/wait-notifier";
import { TokenService } from "@/token/service";
import { clearDb, makeBaseEnv, seedAgents } from "@tests/helpers";

const REPO = "me/Repo";

function request(path: string, body?: unknown): Promise<Response> {
    return Promise.resolve(
        router.request(
            `http://localhost${path}`,
            body
                ? {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify(body),
                  }
                : {},
            makeBaseEnv({ DB: env.DB, GITHUB_TOKEN: "ghp_test_user_token" })
        )
    );
}

async function storedConsents() {
    const { results } = await env.DB.prepare(
        `SELECT agent_id, repo_key, repo, scopes, requested_scopes, granted_by,
                repo_mode, expires_at > ? AS active
         FROM consents ORDER BY scopes`
    )
        .bind(nowSeconds())
        .all();
    return results;
}

beforeEach(async () => {
    await clearDb(env.DB);
    await seedAgents(env.DB, "agent");
    vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>((input) => {
            const url = input instanceof Request ? input.url : String(input);
            if (url.endsWith("/user")) {
                return Promise.resolve(
                    Response.json({
                        login: "me",
                        id: 1,
                        avatar_url: "",
                        name: null,
                    })
                );
            }
            return Promise.resolve(
                url.endsWith("/repos/me/Repo")
                    ? Response.json({ permissions: { admin: true } })
                    : new Response("Not Found", { status: 404 })
            );
        })
    );
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("POST /api/consent", () => {
    const grant = (repo_mode: string, scopes: string[]) =>
        request("/api/consent", {
            repo: REPO,
            agent_id: "agent",
            scopes,
            repo_mode,
        });

    it.each(["existing-only", "create-if-missing"])(
        "stores one row per scope with granter, request and mode %s",
        async (mode) => {
            const scopes = ["contents:read", "issues:write"];
            expect((await grant(mode, scopes)).status).toBe(200);
            expect(await storedConsents()).toEqual(
                scopes.map((scope) => ({
                    agent_id: "agent",
                    repo_key: "me/repo",
                    repo: REPO,
                    scopes: scope,
                    requested_scopes: scopes.join(","),
                    granted_by: "me",
                    repo_mode: mode,
                    active: 1,
                }))
            );
        }
    );

    it("wakes a waiting agent once the consent is stored", async () => {
        const seen = vi.fn<(rows: number) => void>();
        const woken = new Promise<void>((resolve, reject) => {
            addWaiter(REPO, "agent", () => {
                storedConsents()
                    .then((rows) => {
                        seen(rows.length);
                        resolve();
                    })
                    .catch(reject);
            });
        });
        await grant("existing-only", ["contents:read"]);
        await woken;
        expect(seen).toHaveBeenCalledExactlyOnceWith(1);
    });

    it("renews and changes an existing consent", async () => {
        await grant("existing-only", ["contents:read"]);
        await env.DB.prepare("UPDATE consents SET expires_at = 1").run();
        await grant("create-if-missing", ["contents:read"]);
        expect(await storedConsents()).toMatchObject([
            { repo_mode: "create-if-missing", active: 1 },
        ]);
    });

    it("does not reveal whether an agent exists to people without authority", async () => {
        for (const agent_id of ["agent", "no-such-agent"]) {
            const res = await request("/api/consent", {
                repo: "someone/repo",
                agent_id,
                scopes: ["contents:read"],
            });
            expect(res.status).toBe(403);
        }
    });
});

describe("POST /api/token", () => {
    it("does not serve a cached token whose consent is gone", async () => {
        const service = new TokenService(env.DB);
        await service.cacheToken(
            "agent",
            REPO,
            ["contents:read"],
            "ghs_cached",
            new Date(Date.now() + 3600_000).toISOString()
        );
        const ask = async () =>
            await router.request(
                "http://localhost/api/token",
                {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: "Bearer seed-agent",
                    },
                    body: JSON.stringify({
                        repo: REPO,
                        scopes: ["contents:read"],
                    }),
                },
                makeBaseEnv({ DB: env.DB })
            );
        const refused = await ask();
        expect(refused.status).toBe(202);
        expect(await refused.text()).not.toContain("ghs_cached");
        // It is the consent that decides: with one, the cache is used.
        await service.recordConsent("agent", REPO, ["contents:read"]);
        expect(await (await ask()).json()).toMatchObject({
            token: "ghs_cached",
        });
    });
});

describe("consents granted by someone else", () => {
    beforeEach(async () => {
        const service = new TokenService(env.DB);
        for (const [scope, granter] of [
            ["contents:read", "me"],
            ["contents:write", "someone-else"],
        ] as const) {
            await service.recordConsent(
                "agent",
                REPO,
                [scope],
                undefined,
                granter
            );
        }
    });

    it("are not listed", async () => {
        const res = await request("/api/user/consents");
        expect(await res.json()).toMatchObject({
            consents: [{ scopes: "contents:read", granted_by: "me" }],
        });
    });

    it("cannot be revoked", async () => {
        const res = await request("/api/consent/revoke", {
            repo: REPO,
            agent_id: "agent",
            scopes: "contents:write",
        });
        expect(res.status).toBe(403);
        expect(await storedConsents()).toHaveLength(2);
    });
});
