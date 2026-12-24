import {
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { router } from "@/route";
import {
    clearDb,
    generateTestKeyPair,
    insertAgent,
    makeBaseEnv,
} from "@tests/helpers";

/**
 * GitHub names change hands: after a rename, anyone can register the old login
 * and create repositories under it. The new holder must not get anything that
 * belonged to the previous one.
 */
describe("a GitHub login that passed to someone else", () => {
    const VICTIM = { login: "alice", id: 1, installation: 111 };
    const ATTACKER = { login: "alice", id: 2 };
    const REPO = "alice/private-repo";
    let pem: string;
    /** Who is signed in, and who GitHub says holds the login `alice`. */
    let user: { login: string; id: number };
    let installationOfAlice: number | null;

    beforeAll(async () => {
        pem = (await generateTestKeyPair()).pkcs8Pem;
    });

    beforeEach(async () => {
        await clearDb(env.DB);
        user = VICTIM;
        installationOfAlice = VICTIM.installation;
        vi.stubGlobal(
            "fetch",
            vi.fn<typeof fetch>((input) => {
                const { pathname } = new URL(
                    input instanceof Request ? input.url : String(input)
                );
                const reply = (): Response => {
                    if (pathname === "/user") {
                        return Response.json({
                            ...user,
                            avatar_url: "",
                            name: null,
                        });
                    }
                    if (
                        pathname === "/users/alice/installation" &&
                        installationOfAlice !== null
                    ) {
                        return Response.json({
                            id: installationOfAlice,
                            account: { login: "alice" },
                        });
                    }
                    if (pathname.endsWith("/access_tokens")) {
                        return Response.json({
                            token: `ghs_${pathname.split("/")[3]}`,
                            expires_at: new Date(
                                Date.now() + 3600_000
                            ).toISOString(),
                            permissions: {},
                            repository_selection: "selected",
                        });
                    }
                    // GitHub redirects old names, so this one keeps working.
                    if (pathname === `/repos/${REPO}`) return Response.json({});
                    return new Response("Not Found", { status: 404 });
                };
                return Promise.resolve(reply());
            })
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    async function request(path: string, body?: unknown, bearer?: string) {
        return await router.request(
            `http://localhost${path}`,
            body === undefined
                ? {}
                : {
                      method: "POST",
                      headers: {
                          "Content-Type": "application/json",
                          ...(bearer
                              ? { Authorization: `Bearer ${bearer}` }
                              : {}),
                      },
                      body: JSON.stringify(body),
                  },
            makeBaseEnv({
                DB: env.DB,
                GITHUB_TOKEN: "ghp_test_user_token",
                GITHUB_APP_PRIVATE_KEY: pem,
            })
        );
    }

    /** Create an agent, approve it for REPO and ask for a token. */
    async function requestToken(agentId: string): Promise<Response> {
        const created = z
            .object({
                token: z.string(),
                info: z.object({ oidc_subject: z.string() }),
            })
            .parse(
                await (
                    await request("/api/user/agent/create", {
                        agent_id: agentId,
                    })
                ).json()
            );
        const consent = await request("/api/consent", {
            repo: REPO,
            agent_id: agentId,
            agent_uid: created.info.oidc_subject.replace("agent:", ""),
            scopes: "contents:write",
        });
        expect(consent.status).toBe(200);
        return await request(
            "/api/token",
            { repo: REPO, scopes: ["contents:write"] },
            created.token
        );
    }

    it("does not get tokens from the previous holder's installation", async () => {
        const before = await requestToken("victim-bot");
        expect(await before.json()).toMatchObject({ token: "ghs_111" });

        // The victim renames; the attacker takes the login, without the App.
        user = ATTACKER;
        installationOfAlice = null;
        const after = await requestToken("attacker-bot");
        expect(after.status).toBe(500);
        expect(await after.text()).not.toContain("ghs_");
    });

    it("does not see or revoke agents that only recorded the login", async () => {
        await insertAgent(env.DB, {
            token: "victim-token",
            agent_id: "victim-bot",
            created_by: VICTIM.login,
        });
        user = ATTACKER;
        const list = await request("/api/user/agent/list");
        expect(await list.json()).toEqual({ status: "ok", tokens: [] });
        const revoke = await request("/api/user/agent/revoke", {
            token: "victim-token",
        });
        expect(revoke.status).toBe(403);
    });
});
