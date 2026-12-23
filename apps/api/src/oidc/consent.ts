/**
 * @fileoverview
 * OIDC consent records (`oidc_consents` in D1): which audiences an agent's
 * owner approved.
 *
 * Keyed by the agent uid (not `agent_id`) and removed by a foreign key
 * cascade, so a consent dies with the agent token: an agent re-created under
 * the same `agent_id` gets a new uid and starts with no consent.
 */

import type { ParsedAudience } from "@/oidc/audience";

/**
 * Wait-notifier key for an OIDC consent. The `oidc:` prefix keeps it apart
 * from repository keys (`owner/repo` never contains a colon).
 */
export function oidcWaiterKey(audience: string): string {
    return `oidc:${audience}`;
}

export type OidcConsentRecord = {
    agent_id: string;
    agent_uid: string;
    audience: string;
    provider: "gcp";
    granted_by: string;
    granted_at: string;
};

export class OidcConsentService {
    constructor(private readonly db: D1Database) {}

    async hasConsent(agentUid: string, audience: string): Promise<boolean> {
        const row = await this.db
            .prepare(
                "SELECT 1 FROM oidc_consents WHERE agent_uid = ? AND audience = ?"
            )
            .bind(agentUid, audience)
            .first();
        return row !== null;
    }

    /** Fails if the agent was revoked in the meantime (foreign key). */
    async grant(params: {
        agentId: string;
        agentUid: string;
        audience: ParsedAudience;
        grantedBy: string;
    }): Promise<void> {
        await this.db
            .prepare(
                `INSERT OR REPLACE INTO oidc_consents
                    (agent_uid, audience, agent_id, provider, granted_by, granted_at)
                 VALUES (?, ?, ?, ?, ?, ?)`
            )
            .bind(
                params.agentUid,
                params.audience.audience,
                params.agentId,
                params.audience.provider,
                params.grantedBy,
                new Date().toISOString()
            )
            .run();
    }

    async revoke(agentUid: string, audience: string): Promise<void> {
        await this.db
            .prepare(
                "DELETE FROM oidc_consents WHERE agent_uid = ? AND audience = ?"
            )
            .bind(agentUid, audience)
            .run();
    }

    async listForAgent(agentUid: string): Promise<OidcConsentRecord[]> {
        const { results } = await this.db
            .prepare(
                `SELECT agent_id, agent_uid, audience, provider, granted_by, granted_at
                 FROM oidc_consents WHERE agent_uid = ? ORDER BY granted_at`
            )
            .bind(agentUid)
            .all<OidcConsentRecord>();
        return results;
    }
}
