/**
 * Each query on consents and cached tokens has to match on agent, repository
 * and scopes. These tests keep neighbours that differ in exactly one of them,
 * so a condition missing from any single query shows up.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { nowSeconds } from "@/db";
import { ConsentOwnershipError } from "@/errors";
import { TokenService } from "@/token/service";
import { clearDb, countRoundTrips, seedAgents } from "@tests/helpers";

const DAY = 86400;
const AGENT = "agent";
const REPO = "me/one";
const READ = ["contents:read"];

let service: TokenService;

beforeEach(async () => {
    await clearDb(env.DB);
    await seedAgents(env.DB, AGENT, "other-agent");
    service = new TokenService(env.DB);
});

async function expiresIn(table: "consents" | "token_cache"): Promise<number> {
    const row = await env.DB.prepare(`SELECT expires_at FROM ${table}`).first<{
        expires_at: number;
    }>();
    return row!.expires_at - nowSeconds();
}

describe("a consent covers only its own repository", () => {
    beforeEach(async () => {
        await service.recordConsent(
            AGENT,
            REPO,
            READ,
            READ,
            "me",
            "create-if-missing"
        );
    });

    it("does not approve scopes or creation of another one", async () => {
        const other = "me/two";
        expect(await service.findConsentScopes(AGENT, other, READ)).toBeNull();
        expect(await service.getAllApprovedScopes(AGENT, other)).toEqual([]);
        expect(await service.checkConsent(AGENT, other, READ)).toBe(false);
        expect(await service.getConsentRepositoryMode(AGENT, other, READ)).toBe(
            "existing-only"
        );
        // The same calls succeed for the approved repository.
        expect(await service.findConsentScopes(AGENT, REPO, READ)).toEqual(
            READ
        );
        expect(await service.getConsentRepositoryMode(AGENT, REPO, READ)).toBe(
            "create-if-missing"
        );
    });
});

describe("a cached token is served only for what it was issued for", () => {
    it("matches agent, repository and scopes", async () => {
        const write = ["contents:write"];
        await service.cacheToken(
            AGENT,
            REPO,
            write,
            "ghs_write",
            new Date(Date.now() + 3600_000).toISOString()
        );
        expect(await service.getCachedToken(AGENT, REPO, READ)).toBeNull();
        expect(await service.getCachedToken(AGENT, "me/two", write)).toBeNull();
        expect(
            await service.getCachedToken("other-agent", REPO, write)
        ).toBeNull();
        expect((await service.getCachedToken(AGENT, REPO, write))?.token).toBe(
            "ghs_write"
        );
    });
});

describe("revoking one consent", () => {
    it("keeps those that differ in agent, repository or scopes", async () => {
        const target = [AGENT, REPO, READ] as const;
        const neighbours = [
            ["other-agent", REPO, READ],
            [AGENT, "me/two", READ],
            [AGENT, REPO, ["contents:write"]],
        ] as const;
        for (const [agent, repo, scopes] of [target, ...neighbours]) {
            await service.recordConsent(
                agent,
                repo,
                [...scopes],
                undefined,
                "me"
            );
        }

        await service.revokeConsent(AGENT, REPO, READ, "me");

        const left = (await service.listConsents()).map((entry) =>
            [entry.agent_id, entry.repo, entry.scopes].join(" ")
        );
        expect(left.sort()).toEqual(
            neighbours.map((neighbour) => neighbour.join(" ")).sort()
        );
    });
});

describe("cached tokens of a revoked consent", () => {
    const cache = (agent: string, repo: string, scopes: string[]) =>
        service.cacheToken(
            agent,
            repo,
            scopes,
            "ghs_x",
            new Date(Date.now() + 3600_000).toISOString()
        );
    const both = [...READ, "issues:write"];

    beforeEach(async () => {
        await service.recordConsent(AGENT, REPO, READ, undefined, "me");
        await cache(AGENT, REPO, READ);
        await cache(AGENT, REPO, both);
        await cache(AGENT, "me/two", READ);
        await cache("other-agent", REPO, READ);
    });

    it("are deleted, also those with more scopes, but no others", async () => {
        await service.revokeConsent(AGENT, REPO, READ, "me");
        expect(await service.getCachedToken(AGENT, REPO, READ)).toBeNull();
        expect(await service.getCachedToken(AGENT, REPO, both)).toBeNull();
        expect(
            await service.getCachedToken(AGENT, "me/two", READ)
        ).not.toBeNull();
        expect(
            await service.getCachedToken("other-agent", REPO, READ)
        ).not.toBeNull();
    });

    it("stay when someone else tries to revoke it", async () => {
        await expect(
            service.revokeConsent(AGENT, REPO, READ, "someone-else")
        ).rejects.toThrow(ConsentOwnershipError);
        expect(await service.getCachedToken(AGENT, REPO, READ)).not.toBeNull();
    });

    it("are not served by requestToken without a consent", async () => {
        await env.DB.prepare("DELETE FROM consents").run();
        const result = await service.requestToken(
            { repo: REPO, scopes: READ, baseUrl: "http://x", agentId: AGENT },
            () => Promise.reject(new Error("must not ask GitHub"))
        );
        expect(result.status).toBe("needs_consent");
    });
});

describe("stored lifetimes", () => {
    it("expires a consent after 90 days", async () => {
        await service.recordConsent(AGENT, REPO, READ);
        const seconds = await expiresIn("consents");
        expect(seconds).toBeGreaterThan(90 * DAY - 60);
        expect(seconds).toBeLessThanOrEqual(90 * DAY);
    });

    it.each([
        ["at most an hour", 48 * 60, 60],
        ["until 5 minutes before the token expires", 30, 25],
    ])("caches a token %s", async (_, tokenMinutes, cachedMinutes) => {
        await service.cacheToken(
            AGENT,
            REPO,
            READ,
            "ghs_x",
            new Date(Date.now() + tokenMinutes * 60_000).toISOString()
        );
        const seconds = await expiresIn("token_cache");
        expect(seconds).toBeGreaterThan(cachedMinutes * 60 - 30);
        expect(seconds).toBeLessThanOrEqual(cachedMinutes * 60);
    });
});

describe("caching a token with an unreadable expiry", () => {
    it("skips the cache instead of failing", async () => {
        await service.cacheToken(AGENT, REPO, READ, "ghs_x", "not a date");
        expect(await service.getCachedToken(AGENT, REPO, READ)).toBeNull();
    });
});

describe("lookups for a token request", () => {
    it("take one query each, however many scopes are requested", async () => {
        const scopes = [...READ, "issues:write", "pulls:write", "checks:read"];
        await service.recordScopeConsents(
            { agentId: AGENT, token: `seed-${AGENT}` },
            REPO,
            scopes,
            "me",
            "create-if-missing"
        );
        const { db, count } = countRoundTrips(env.DB);
        const counted = new TokenService(db);
        expect(await counted.findConsentScopes(AGENT, REPO, scopes)).toEqual(
            scopes
        );
        expect(count()).toBe(1);
        expect(
            await counted.getConsentRepositoryMode(AGENT, REPO, scopes)
        ).toBe("create-if-missing");
        expect(count()).toBe(2);
    });
});
