import { beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { OidcConsentService } from "@/oidc/consent";
import { parseAudience } from "@/oidc/audience";
import { revokeAgentToken } from "@/middleware/agent-auth";
import { clearDb, insertAgent, listOidcConsents } from "@tests/helpers";

const AUD_A = parseAudience(
    "https://iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/pool-a/providers/prov-a"
)!;
const AUD_B = parseAudience(
    "https://iam.googleapis.com/projects/2/locations/global/workloadIdentityPools/pool-b/providers/prov-b"
)!;
const UID_1 = "uid1uid1uid1uid1uid1u1";
const UID_2 = "uid2uid2uid2uid2uid2u2";

describe("OidcConsentService", () => {
    const service = new OidcConsentService(env.DB);

    beforeEach(async () => {
        await clearDb(env.DB);
        // Consents reference an existing agent.
        for (const [index, uid] of [UID_1, UID_2].entries()) {
            await insertAgent(env.DB, {
                token: `token-${index + 1}`,
                agent_id: `agent-${index + 1}`,
                uid,
            });
        }
    });

    it("has no consent until one is granted", async () => {
        expect(await service.hasConsent(UID_1, AUD_A.audience)).toBe(false);
        await service.grant({
            agentId: "agent-1",
            agentUid: UID_1,
            audience: AUD_A,
            grantedBy: "owner",
        });
        expect(await service.hasConsent(UID_1, AUD_A.audience)).toBe(true);
    });

    it("scopes consent to one agent uid and one audience", async () => {
        await service.grant({
            agentId: "agent-1",
            agentUid: UID_1,
            audience: AUD_A,
            grantedBy: "owner",
        });
        expect(await service.hasConsent(UID_2, AUD_A.audience)).toBe(false);
        expect(await service.hasConsent(UID_1, AUD_B.audience)).toBe(false);
    });

    it("can be granted again", async () => {
        for (const grantedBy of ["owner", "renamed-owner"]) {
            await service.grant({
                agentId: "agent-1",
                agentUid: UID_1,
                audience: AUD_A,
                grantedBy,
            });
        }
        expect(await listOidcConsents(UID_1)).toMatchObject([
            { granted_by: "renamed-owner" },
        ]);
    });

    it("lists and revokes consents, and deletes them with the agent", async () => {
        for (const audience of [AUD_A, AUD_B]) {
            await service.grant({
                agentId: "agent-1",
                agentUid: UID_1,
                audience,
                grantedBy: "owner",
            });
        }
        await service.grant({
            agentId: "agent-2",
            agentUid: UID_2,
            audience: AUD_A,
            grantedBy: "owner",
        });

        const listed = await listOidcConsents(UID_1);
        expect(listed.map((r) => r.audience).sort()).toEqual(
            [AUD_A.audience, AUD_B.audience].sort()
        );
        expect(listed[0]).toMatchObject({
            agent_id: "agent-1",
            agent_uid: UID_1,
            provider: "gcp",
            granted_by: "owner",
        });

        await service.revoke(UID_1, AUD_A.audience);
        expect(await service.hasConsent(UID_1, AUD_A.audience)).toBe(false);
        expect(await service.hasConsent(UID_1, AUD_B.audience)).toBe(true);

        await revokeAgentToken(env.DB, "token-1");
        expect(await listOidcConsents(UID_1)).toEqual([]);
        // Another agent's consent is untouched.
        expect(await service.hasConsent(UID_2, AUD_A.audience)).toBe(true);
    });

    it("cannot grant consent to an agent that was just revoked", async () => {
        await revokeAgentToken(env.DB, "token-1");
        await expect(
            service.grant({
                agentId: "agent-1",
                agentUid: UID_1,
                audience: AUD_A,
                grantedBy: "owner",
            })
        ).rejects.toThrow(/FOREIGN KEY/);
    });
});
