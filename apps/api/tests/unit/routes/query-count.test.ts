import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { SCOPE_TO_GITHUB } from "@/github/scopes";
import { isAgentOwner } from "@/middleware/agent-auth";
import { router } from "@/route";
import {
    clearDb,
    countRoundTrips,
    insertAgent,
    makeBaseEnv,
} from "@tests/helpers";

const USER = { login: "me", id: 1 };
const ALL_SCOPES = Object.keys(SCOPE_TO_GITHUB);
const AUDIENCE =
    "https://iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/pool/providers/provider";

/** Send a request as USER and report how often it went to the database. */
async function request(path: string, body?: unknown) {
    const { db, count } = countRoundTrips(env.DB);
    const res = await router.request(
        `http://localhost${path}`,
        body
            ? {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify(body),
              }
            : {},
        makeBaseEnv({ DB: db, GITHUB_TOKEN: "ghp_test_user_token" })
    );
    return { status: res.status, body: await res.json(), queries: count() };
}

async function addOidcConsent(uid: string, agentId: string): Promise<void> {
    await env.DB.prepare(
        `INSERT INTO oidc_consents
            (agent_uid, audience, agent_id, provider, granted_by, granted_at)
         VALUES (?, ?, ?, 'gcp', 'me', '2026-01-01T00:00:00.000Z')`
    )
        .bind(uid, AUDIENCE, agentId)
        .run();
}

/** Add agents `from`..`to` owned by USER, each with a repo and OIDC consent. */
const agentUid = (i: number) => `uid-${i}`.padEnd(22, "x");

async function addAgents(from: number, to: number): Promise<void> {
    for (let i = from; i <= to; i++) {
        const uid = agentUid(i);
        await insertAgent(env.DB, {
            token: `token-${i}`,
            agent_id: `agent-${i}`,
            created_by: USER.login,
            created_by_id: USER.id,
            uid,
        });
        await addOidcConsent(uid, `agent-${i}`);
        await env.DB.prepare(
            `INSERT INTO consents
                (agent_id, repo_key, scopes_hash, repo, scopes, granted_at, granted_by, expires_at)
             VALUES (?, 'me/repo', 'h', 'me/repo', 'contents:read', '2026-01-01', 'me', 99999999999)`
        )
            .bind(`agent-${i}`)
            .run();
    }
}

beforeEach(async () => {
    await clearDb(env.DB);
    vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>((input) => {
            const url = input instanceof Request ? input.url : String(input);
            return Promise.resolve(
                url.endsWith("/user")
                    ? Response.json({ ...USER, avatar_url: "", name: null })
                    : new Response("Not Found", { status: 404 })
            );
        })
    );
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("round trips do not grow with the data (no N+1)", () => {
    it.each([
        ["/api/user/agent/list", "tokens"],
        ["/api/user/consents", "consents"],
        ["/api/user/oidc-consents", "consents"],
    ])("GET %s", async (path, key) => {
        for (const [from, to] of [
            [1, 1],
            [2, 120], // more than a chunk or two would hold
        ] as const) {
            await addAgents(from, to);
            const res = await request(path);
            expect(res.status).toBe(200);
            expect(res.body).toHaveProperty(key);
            const rows = z.record(z.string(), z.unknown()).parse(res.body)[key];
            expect(rows).toHaveLength(to);
            expect(res.queries).toBe(1);
        }
    });

    it("POST /api/consent", async () => {
        await addAgents(1, 1);
        const counts = [];
        for (const scopes of [ALL_SCOPES.slice(0, 1), ALL_SCOPES]) {
            const res = await request("/api/consent", {
                repo: "me/other",
                agent_id: "agent-1",
                agent_uid: agentUid(1),
                scopes,
            });
            expect(res.status).toBe(200);
            counts.push(res.queries);
        }
        // One to check the agent, one to store every scope.
        expect(counts).toEqual([2, 2]);
    });
});

describe("granting several scopes", () => {
    afterEach(async () => {
        await env.DB.prepare("DROP TRIGGER IF EXISTS reject_scope").run();
    });

    it("stores none of them when one cannot be stored", async () => {
        await insertAgent(env.DB, { token: "t", agent_id: "agent" });
        await env.DB.prepare(
            `CREATE TRIGGER reject_scope BEFORE INSERT ON consents
             WHEN NEW.scopes = 'issues:write'
             BEGIN SELECT RAISE(ABORT, 'some other constraint failed'); END`
        ).run();

        const res = await request("/api/consent", {
            repo: "me/repo",
            agent_id: "agent",
            scopes: ["contents:write", "issues:write", "pulls:write"],
        });

        expect(res.status).toBe(500);
        const { results } = await env.DB.prepare(
            "SELECT scopes FROM consents"
        ).all();
        expect(results).toEqual([]);
    });
});

describe("listing only the caller's agents", () => {
    // Every combination of recorded id and login, relative to USER.
    const agents = [undefined, USER.id, 2].flatMap((id) =>
        [undefined, USER.login, "ME", "someone-else"].map((login, i) => ({
            token: `t-${id}-${i}`,
            agent_id: `a-${id}-${i}`,
            uid: `u-${id}-${i}`,
            ...(login ? { created_by: login } : {}),
            ...(id ? { created_by_id: id } : {}),
        }))
    );
    const owned = agents
        .filter((agent) =>
            isAgentOwner({ ...agent, label: "", created_at: "" }, USER)
        )
        .map((agent) => agent.agent_id)
        .sort();

    beforeEach(async () => {
        for (const agent of agents) {
            await insertAgent(env.DB, agent);
            await addOidcConsent(agent.uid, agent.agent_id);
        }
    });

    it("covers owned and foreign agents", () => {
        // Any login with the caller's id, or the caller's login without an id.
        // Never the caller's login with someone else's id: logins are reused.
        expect(owned).toEqual([
            "a-1-0",
            "a-1-1",
            "a-1-2",
            "a-1-3",
            "a-undefined-1",
        ]);
    });

    it.each([
        ["/api/user/agent/list", "tokens"],
        ["/api/user/oidc-consents", "consents"],
    ])("GET %s follows isAgentOwner", async (path, key) => {
        const { body } = await request(path);
        const rows = z
            .record(z.string(), z.unknown())
            .transform((value) => value[key])
            .pipe(z.array(z.object({ agent_id: z.string() })))
            .parse(body);
        expect(rows.map((row) => row.agent_id).sort()).toEqual(owned);
    });
});
