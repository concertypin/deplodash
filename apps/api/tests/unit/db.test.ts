import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import app from "@/index";
import { nowSeconds } from "@/db";
import { GitHubApp } from "@/github/app";
import { TokenService } from "@/token/service";
import { clearDb, insertAgent, makeBaseEnv, seedAgents } from "@tests/helpers";

describe("scheduled cleanup", () => {
    beforeEach(async () => {
        await clearDb(env.DB);
        await seedAgents(env.DB, "agent");
    });

    it("deletes expired rows and keeps live ones", async () => {
        const service = new TokenService(env.DB);
        const future = new Date(Date.now() + 3600_000).toISOString();
        for (const repo of ["old/repo", "live/repo"]) {
            await service.recordConsent("agent", repo, ["contents:read"]);
            await service.cacheToken(
                "agent",
                repo,
                ["contents:read"],
                "ghs_x",
                future
            );
            await env.DB.prepare("INSERT INTO github_cache VALUES (?, '1', ?)")
                .bind(repo, nowSeconds() + 60)
                .run();
        }
        // Close to now on both sides: the cleanup must not run ahead either.
        const expired = nowSeconds() - 1;
        const live = nowSeconds() + 20;
        await env.DB.batch(
            [
                ["consents", "repo_key"],
                ["token_cache", "repo_key"],
                ["github_cache", "key"],
            ].map(([table, column]) =>
                env.DB.prepare(
                    `UPDATE ${table}
                     SET expires_at = iif(${column} = 'old/repo', ?, ?)`
                ).bind(expired, live)
            )
        );
        // Expired rows are ignored before the cleanup, too.
        expect(
            await service.getCachedToken("agent", "old/repo", ["contents:read"])
        ).toBeNull();

        await app.scheduled(
            { cron: "", scheduledTime: Date.now(), noRetry: () => {} },
            makeBaseEnv({ DB: env.DB }),
            createExecutionContext()
        );

        for (const [table, column] of [
            ["consents", "repo_key"],
            ["token_cache", "repo_key"],
            ["github_cache", "key"],
        ]) {
            const { results } = await env.DB.prepare(
                `SELECT ${column} AS name FROM ${table}`
            ).all();
            expect(results).toEqual([{ name: "live/repo" }]);
        }
    });
});

describe("GitHub lookup cache", () => {
    it("serves a cached installation ID without calling GitHub", async () => {
        await clearDb(env.DB);
        await seedAgents(env.DB, "agent");
        await env.DB.prepare("INSERT INTO github_cache VALUES (?, '42', ?)")
            .bind("installation_id::myorg", nowSeconds() + 60)
            .run();
        // The key is not parseable, so any GitHub call would reject.
        const gh = new GitHubApp("1", "not-a-key", env.DB);
        expect(await gh.resolveInstallationId("myorg")).toBe("42");
        await expect(gh.resolveInstallationId("other")).rejects.toThrow(/key/i);

        await env.DB.prepare("UPDATE github_cache SET expires_at = 1").run();
        await expect(
            new GitHubApp("1", "not-a-key", env.DB).resolveInstallationId(
                "myorg"
            )
        ).rejects.toThrow(/key/i);
    });
});

describe("schema", () => {
    it.each([
        [
            "repo_mode",
            `INSERT INTO consents (agent_id, repo_key, scopes_hash, repo, scopes, granted_at, repo_mode, expires_at)
             VALUES ('agent', 'o/r', 'h', 'o/r', 's', 'now', 'bogus', 1)`,
        ],
        [
            "provider",
            "INSERT INTO oidc_consents VALUES ('uid', 'aud', 'agent', 'bogus', 'me', 'now')",
        ],
    ])("rejects an unknown %s", async (_, sql) => {
        await clearDb(env.DB);
        await insertAgent(env.DB, {
            token: "t",
            agent_id: "agent",
            uid: "uid",
        });
        await expect(env.DB.prepare(sql).run()).rejects.toThrow(/CHECK/);
    });
});
