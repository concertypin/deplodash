import { describe, it, expect, beforeEach } from "vitest";
import { env } from "cloudflare:workers";
import { clearDb, seedAgents } from "@tests/helpers";
import { TokenService } from "@/token/service";
import { nowSeconds } from "@/db";

describe("TokenService — consent", () => {
    let service: TokenService;
    beforeEach(async () => {
        await clearDb(env.DB);
        await seedAgents(
            env.DB,
            "agent-123",
            "agent-a",
            "agent-b",
            "test-agent"
        );
        service = new TokenService(env.DB);
    });

    describe("consent", () => {
        it("returns false when no consent exists", async () => {
            const result = await service.checkConsent(
                "test-agent",
                "owner/repo",
                ["contents:read"]
            );
            expect(result).toBe(false);
        });

        it("returns true after recording consent", async () => {
            await service.recordConsent("test-agent", "owner/repo", [
                "contents:read",
            ]);
            const result = await service.checkConsent(
                "test-agent",
                "owner/repo",
                ["contents:read"]
            );
            expect(result).toBe(true);
        });

        it("returns false for different scopes after recording consent", async () => {
            await service.recordConsent("test-agent", "owner/repo", [
                "contents:read",
            ]);
            const result = await service.checkConsent(
                "test-agent",
                "owner/repo",
                ["contents:write"]
            );
            expect(result).toBe(false);
        });

        it("returns false after revoking consent", async () => {
            await service.recordConsent("test-agent", "owner/repo", [
                "contents:read",
            ]);
            await service.revokeConsent("test-agent", "owner/repo", [
                "contents:read",
            ]);
            const result = await service.checkConsent(
                "test-agent",
                "owner/repo",
                ["contents:read"]
            );
            expect(result).toBe(false);
        });

        it("treats repository names as case-insensitive", async () => {
            const scopes = ["contents:read"];
            await service.recordConsent(
                "test-agent",
                "Owner/Repo",
                scopes,
                undefined,
                "testuser"
            );
            expect(
                await service.checkConsent("test-agent", "owner/repo", scopes)
            ).toBe(true);
            expect(
                await service.findConsentScopes(
                    "test-agent",
                    "OWNER/repo",
                    scopes
                )
            ).toEqual(scopes);
            // The casing it was granted with is kept for display.
            expect((await service.listConsents())[0]?.repo).toBe("Owner/Repo");

            await service.revokeConsent(
                "test-agent",
                "owner/repo",
                scopes,
                "testuser"
            );
            expect(await service.listConsents()).toEqual([]);
        });

        it("keeps the consent when another user tries to revoke it", async () => {
            const scopes = ["contents:read"];
            await service.recordConsent(
                "test-agent",
                "owner/repo",
                scopes,
                undefined,
                "someone-else"
            );
            await expect(
                service.revokeConsent(
                    "test-agent",
                    "owner/repo",
                    scopes,
                    "testuser"
                )
            ).rejects.toThrow("You can only revoke your own consents.");
            expect(
                await service.checkConsent("test-agent", "owner/repo", scopes)
            ).toBe(true);
        });

        it("ignores expired consent everywhere, even before the cleanup ran", async () => {
            const scopes = ["contents:read"];
            await service.recordConsent(
                "test-agent",
                "owner/repo",
                scopes,
                undefined,
                "testuser",
                "create-if-missing"
            );
            await env.DB.prepare("UPDATE consents SET expires_at = ?")
                .bind(nowSeconds())
                .run();

            const args = ["test-agent", "owner/repo", scopes] as const;
            expect(await service.checkConsent(...args)).toBe(false);
            expect(await service.findConsentScopes(...args)).toBeNull();
            expect(await service.getConsentRepositoryMode(...args)).toBe(
                "existing-only"
            );
            expect(
                await service.getAllApprovedScopes("test-agent", "owner/repo")
            ).toEqual([]);
            expect(await service.listConsents()).toEqual([]);
        });
    });

    describe("recordConsent with agentId", () => {
        it("stores the agent_id when provided", async () => {
            await service.recordConsent("agent-123", "owner/repo", [
                "contents:read",
            ]);
            const result = await service.checkConsent(
                "agent-123",
                "owner/repo",
                ["contents:read"]
            );
            expect(result).toBe(true);

            const consents = await service.listConsents();
            expect(consents).toHaveLength(1);
            expect(consents[0]!.repo).toBe("owner/repo");
        });
    });

    it("includes granted_at for every consent entry to ensure unique each-block keys", async () => {
        await service.recordConsent("agent-a", "owner/repo", ["contents:read"]);
        await service.recordConsent("agent-b", "owner/repo", ["contents:read"]);

        const consents = await service.listConsents();
        expect(consents).toHaveLength(2);
        for (const entry of consents) {
            expect(entry.granted_at).toBeTruthy();
            expect(typeof entry.granted_at).toBe("string");
        }

        // Key composite must be unique for entries with the same repo + agent_id
        const keys = consents.map(
            (e) => `${e.repo}|${e.agent_id ?? ""}|${e.granted_at}`
        );
        expect(new Set(keys).size).toBe(keys.length);
    });

    it.each([
        ["aaa", "zzz"],
        ["zzz", "aaa"],
    ])(
        "uses the newest granted_at when consent records overlap a scope (%s, %s)",
        async (older, newer) => {
            const insert = (hash: string, grantedAt: string, mode: string) =>
                env.DB.prepare(
                    `INSERT INTO consents
                    (agent_id, repo_key, scopes_hash, repo, scopes, granted_at, repo_mode, expires_at)
                 VALUES ('test-agent', 'owner/repo', ?, 'owner/repo', 'contents:read', ?, ?, ?)`
                )
                    .bind(hash, grantedAt, mode, nowSeconds() + 60)
                    .run();
            await insert(
                older,
                "2026-02-01T00:00:00.000Z",
                "create-if-missing"
            );
            await insert(newer, "2026-03-01T00:00:00.000Z", "existing-only");

            const mode = await service.getConsentRepositoryMode(
                "test-agent",
                "owner/repo",
                ["contents:read"]
            );

            expect(mode).toBe("existing-only");
        }
    );
});
