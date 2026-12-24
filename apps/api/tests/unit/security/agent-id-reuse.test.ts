import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { registerAgentToken, revokeAgentToken } from "@/middleware/agent-auth";
import { router } from "@/route";
import { TokenService } from "@/token/service";
import { clearDb, insertAgent, makeBaseEnv } from "@tests/helpers";

/**
 * Consents are granted to an agent, but looked up by `agent_id`: a name that
 * anyone may register once it is free. Whoever registers it next must start
 * without any access.
 */
describe("re-registering a freed agent_id", () => {
    const VICTIM = { login: "victim", id: 1 };
    const ATTACKER = { login: "attacker", id: 2 };
    const REPO = "victim/private-repo";
    const SCOPES = ["contents:write"];
    let currentUser: { login: string; id: number };

    beforeEach(async () => {
        await clearDb(env.DB);
        currentUser = VICTIM;
        vi.stubGlobal(
            "fetch",
            vi.fn<typeof fetch>((input) => {
                const url =
                    input instanceof Request ? input.url : String(input);
                return Promise.resolve(
                    url.endsWith("/user")
                        ? Response.json({
                              ...currentUser,
                              avatar_url: "",
                              name: null,
                          })
                        : new Response("Not Found", { status: 404 })
                );
            })
        );
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    async function post(path: string, body: unknown, bearer?: string) {
        return await router.request(
            `http://localhost${path}`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
                },
                body: JSON.stringify(body),
            },
            makeBaseEnv({ DB: env.DB, GITHUB_TOKEN: "ghp_test_user_token" })
        );
    }

    async function createAgent(): Promise<string> {
        const res = await post("/api/user/agent/create", { agent_id: "a-bot" });
        expect(res.status).toBe(200);
        return z.object({ token: z.string() }).parse(await res.json()).token;
    }

    /** The approval link the agent gets, as the parameters the page posts. */
    async function requestLink(token: string) {
        const res = await post(
            "/api/token",
            { repo: REPO, scopes: SCOPES },
            token
        );
        const { url } = z.object({ url: z.string() }).parse(await res.json());
        return Object.fromEntries(new URL(url).searchParams);
    }

    const currentUid = () =>
        env.DB.prepare("SELECT uid FROM agents WHERE agent_id = 'a-bot'").first<
            string | null
        >("uid");

    const approve = async () =>
        post("/api/consent", {
            repo: REPO,
            agent_id: "a-bot",
            agent_uid: (await currentUid()) ?? undefined,
            scopes: SCOPES.join(","),
        });

    async function expectNoAccess(token: string) {
        const res = await post(
            "/api/token",
            { repo: REPO, scopes: SCOPES },
            token
        );
        expect(res.status).toBe(202);
        const body = z
            .looseObject({ status: z.string() })
            .parse(await res.json());
        expect(body.status).toBe("needs_consent");
        expect(body).not.toHaveProperty("approved_scopes");
    }

    it.each([
        [
            "the dashboard",
            async (token: string) => {
                const res = await post("/api/user/agent/revoke", { token });
                expect(res.status).toBe(200);
            },
        ],
        [
            "the storage layer",
            (token: string) => revokeAgentToken(env.DB, token),
        ],
        [
            "plain SQL, as the CLI does",
            async (token: string) => {
                await env.DB.prepare("DELETE FROM agents WHERE token = ?")
                    .bind(token)
                    .run();
            },
        ],
    ])(
        "inherits nothing after a revocation through %s",
        async (_label, revoke) => {
            const token = await createAgent();
            expect((await approve()).status).toBe(200);
            const service = new TokenService(env.DB);
            await service.cacheToken(
                "a-bot",
                REPO,
                SCOPES,
                "ghs_victim",
                new Date(Date.now() + 3600_000).toISOString()
            );
            expect(await service.checkConsent("a-bot", REPO, SCOPES)).toBe(
                true
            );

            await revoke(token);
            currentUser = ATTACKER;
            await expectNoAccess(await createAgent());
            expect(
                await service.getCachedToken("a-bot", REPO, SCOPES)
            ).toBeNull();
        }
    );

    it("cannot approve an agent that does not exist (yet)", async () => {
        // Otherwise the consent would wait for whoever registers the name.
        const res = await approve();
        expect(res.status).toBe(404);
        currentUser = ATTACKER;
        await expectNoAccess(await createAgent());
    });

    it("approves the link the agent was given", async () => {
        const token = await createAgent();
        const res = await post("/api/consent", await requestLink(token));
        expect(res.status).toBe(200);
        expect(
            await new TokenService(env.DB).checkConsent("a-bot", REPO, SCOPES)
        ).toBe(true);
    });

    it.each([
        ["with the previous uid", (link: object) => link],
        [
            "without a uid",
            (link: object) => ({ ...link, agent_uid: undefined }),
        ],
    ])(
        "rejects an old link %s once the name has a new owner",
        async (_label, edit) => {
            const token = await createAgent();
            const link = {
                ...(await requestLink(token)),
                repo_mode: "create-if-missing",
            };
            await revokeAgentToken(env.DB, token);
            currentUser = ATTACKER;
            const attackerToken = await createAgent();

            currentUser = VICTIM;
            const res = await post("/api/consent", edit(link));
            expect(res.status).toBe(409);
            const methods = vi
                .mocked(fetch)
                .mock.calls.map(([, init]) => init?.method ?? "GET");
            expect(methods).not.toContain("POST");
            await expectNoAccess(attackerToken);
        }
    );

    it("rejects a link with a uid for an agent without one", async () => {
        const token = await createAgent();
        const link = await requestLink(token);
        await revokeAgentToken(env.DB, token);
        await insertAgent(env.DB, { token: "cli-token", agent_id: "a-bot" });
        expect((await post("/api/consent", link)).status).toBe(409);
    });

    it("answers 404 when the agent is revoked during the approval", async () => {
        const token = await createAgent();
        // GitHub is asked for the repository after the agent was checked.
        const github = vi.mocked(fetch).getMockImplementation()!;
        vi.mocked(fetch).mockImplementation(async (input, init) => {
            if (init?.method === "POST") {
                await revokeAgentToken(env.DB, token);
                return Response.json({}, { status: 201 });
            }
            return github(input, init);
        });
        const res = await post("/api/consent", {
            repo: REPO,
            agent_id: "a-bot",
            agent_uid: await currentUid(),
            scopes: SCOPES.join(","),
            repo_mode: "create-if-missing",
        });
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: "Agent not found" });
    });

    it("does not hand the approval to someone who takes the name meanwhile", async () => {
        const token = await createAgent();
        const github = vi.mocked(fetch).getMockImplementation()!;
        vi.mocked(fetch).mockImplementation(async (input, init) => {
            if (init?.method === "POST") {
                await revokeAgentToken(env.DB, token);
                await registerAgentToken(env.DB, "attacker-token", "a-bot");
                return Response.json({}, { status: 201 });
            }
            return github(input, init);
        });
        const res = await post("/api/consent", {
            repo: REPO,
            agent_id: "a-bot",
            agent_uid: await currentUid(),
            scopes: SCOPES.join(","),
            repo_mode: "create-if-missing",
        });
        expect(res.status).toBe(404);
        await expectNoAccess("attacker-token");
    });

    it("does not create a repository for an agent that does not exist", async () => {
        const res = await post("/api/consent", {
            repo: REPO,
            agent_id: "a-bot",
            scopes: SCOPES.join(","),
            repo_mode: "create-if-missing",
        });
        expect(res.status).toBe(404);
        const methods = vi
            .mocked(fetch)
            .mock.calls.map(([, init]) => init?.method ?? "GET");
        expect(methods).not.toContain("POST");
    });
});
