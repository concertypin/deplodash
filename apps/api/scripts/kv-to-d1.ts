/**
 * Pure conversion from the old KV layout to D1 rows, used by
 * `migrate-kv-to-d1.ts`. No I/O, so it can be tested on its own.
 *
 * NOTE: the migration is done and this is kept for reference only. It is no
 * longer maintained or covered by security reviews.
 *
 * Old layout (values are JSON):
 *   agent_tokens:<token>                    → agent record
 *   consent:<agentId>:<repo>:<scopesHash>   → consent record, 90-day TTL
 *   oidc_consent:<agentUid>:<sha256(aud)>   → OIDC consent record
 * Not migrated: agent_uid:* (now a column) and the gh_token_v2:*,
 * installation_id::*, repo_exists::* caches, which refill themselves.
 */

import * as z from "zod";
import { sqlLiteral } from "./d1-cli.ts";

export const PREFIXES = ["agent_tokens:", "consent:", "oidc_consent:"] as const;

const DEFAULT_TTL_SECONDS = 90 * 24 * 3600;

export type KvEntry = {
    name: string;
    /** KV expiry in Unix seconds, if the key has one. */
    expiration?: number | undefined;
    value: unknown;
};

/** A time in the one spelling that sorts as text. */
const timeSchema = z
    .string()
    .refine((text) => !Number.isNaN(Date.parse(text)))
    .transform((text) => new Date(text).toISOString());

const agentSchema = z.object({
    agent_id: z.string().min(1),
    label: z.string(),
    created_at: timeSchema,
    created_by: z.string().optional(),
    created_by_id: z.number().int().optional(),
    uid: z
        .string()
        .regex(/^[A-Za-z0-9_-]{22}$/)
        .optional(),
});

const consentSchema = z.object({
    repo: z.string().min(1),
    scopes: z.string().min(1),
    granted_at: timeSchema,
    requested_scopes: z.string().optional(),
    granted_by: z.string().optional(),
    repo_mode: z.enum(["existing-only", "create-if-missing"]).optional(),
});

const oidcConsentSchema = z.object({
    agent_id: z.string().min(1),
    agent_uid: z.string().min(1),
    audience: z.string().min(1),
    provider: z.literal("gcp"),
    granted_by: z.string().min(1),
    granted_at: timeSchema,
});

/** Key names hold user input: keep control characters out of the terminal. */
function quoted(name: string): string {
    return JSON.stringify(name);
}

type Row = Record<string, string | number | null>;

export type Conversion = {
    agents: Row[];
    consents: Row[];
    oidcConsents: Row[];
    /** Why entries were left out, without token values. */
    skipped: string[];
    /** Things kept, but worth a look. */
    notes: string[];
    /** agent_ids held by several tokens. Must be resolved by hand first. */
    duplicateAgentIds: Array<{
        agent_id: string;
        holders: Array<{
            tokenPrefix: string;
            created_at: string;
            created_by: string | null;
        }>;
    }>;
};

function convertAgents(entries: KvEntry[], result: Conversion): void {
    const byAgentId = new Map<string, Row[]>();
    for (const { name, value } of entries) {
        const parsed = agentSchema.safeParse(value);
        const token = name.slice("agent_tokens:".length);
        if (!parsed.success || !token) {
            result.skipped.push(
                `malformed agent record (token ${token.slice(0, 6)}…)`
            );
            continue;
        }
        const row: Row = {
            token,
            agent_id: parsed.data.agent_id,
            label: parsed.data.label,
            created_at: parsed.data.created_at,
            created_by: parsed.data.created_by || null,
            created_by_id: parsed.data.created_by_id ?? null,
            uid: parsed.data.uid ?? null,
        };
        result.agents.push(row);
        byAgentId.set(parsed.data.agent_id, [
            ...(byAgentId.get(parsed.data.agent_id) ?? []),
            row,
        ]);
    }
    for (const [agentId, rows] of byAgentId) {
        if (rows.length < 2) continue;
        result.duplicateAgentIds.push({
            agent_id: agentId,
            holders: rows.map((row) => ({
                tokenPrefix: `${String(row.token).slice(0, 6)}…`,
                created_at: String(row.created_at),
                created_by: row.created_by as string | null,
            })),
        });
    }
}

function convertConsents(
    entries: KvEntry[],
    now: number,
    result: Conversion
): void {
    const createdAt = new Map(
        result.agents.map((agent) => [agent.agent_id, String(agent.created_at)])
    );
    const byKey = new Map<string, Row>();
    for (const { name, value, expiration } of entries) {
        // The repository and the hash never contain ":", an agent_id may.
        const parts = name.slice("consent:".length).split(":");
        const scopesHash = parts.pop();
        const repo = parts.pop();
        const agentId = parts.join(":");
        if (!agentId || !repo || !scopesHash) {
            result.skipped.push(`consent without an agent_id: ${quoted(name)}`);
            continue;
        }
        const parsed = consentSchema.safeParse(value);
        if (!parsed.success) {
            result.skipped.push(`malformed consent: ${quoted(name)}`);
            continue;
        }
        if (expiration !== undefined && expiration <= now) {
            result.skipped.push(`expired consent: ${quoted(name)}`);
            continue;
        }
        // KV kept consents after a revocation, for the next agent of that name.
        const agentCreatedAt = createdAt.get(agentId);
        if (agentCreatedAt === undefined) {
            result.skipped.push(`consent of a revoked agent: ${quoted(name)}`);
            continue;
        }
        if (parsed.data.granted_at < agentCreatedAt) {
            result.skipped.push(
                `consent older than the agent (granted to an earlier one of that name): ${quoted(name)}`
            );
            continue;
        }
        if (expiration === undefined) {
            result.notes.push(
                `consent had no expiry, now expires in 90 days: ${quoted(name)}`
            );
        }
        const row: Row = {
            agent_id: agentId,
            repo_key: repo.trim().toLowerCase(),
            scopes_hash: scopesHash,
            repo: parsed.data.repo,
            scopes: parsed.data.scopes,
            requested_scopes: parsed.data.requested_scopes ?? null,
            granted_at: parsed.data.granted_at,
            granted_by: parsed.data.granted_by || null,
            repo_mode: parsed.data.repo_mode ?? null,
            expires_at: expiration ?? now + DEFAULT_TTL_SECONDS,
        };
        const key = JSON.stringify([agentId, row.repo_key, scopesHash]);
        const other = byKey.get(key);
        if (other) {
            result.notes.push(
                `same consent under two repository casings, kept the newest: ${quoted(name)}`
            );
            if (String(other.granted_at) >= String(row.granted_at)) continue;
        }
        byKey.set(key, row);
    }
    result.consents.push(...byKey.values());
}

function convertOidcConsents(entries: KvEntry[], result: Conversion): void {
    const uids = new Set(result.agents.map((agent) => agent.uid));
    for (const { name, value } of entries) {
        const parsed = oidcConsentSchema.safeParse(value);
        if (
            !parsed.success ||
            !name.startsWith(`oidc_consent:${parsed.data.agent_uid}:`)
        ) {
            result.skipped.push(`malformed OIDC consent: ${quoted(name)}`);
        } else if (!uids.has(parsed.data.agent_uid)) {
            result.skipped.push(
                `OIDC consent of a revoked agent: ${quoted(name)}`
            );
        } else {
            result.oidcConsents.push(parsed.data);
        }
    }
}

export function convert(entries: KvEntry[], now: number): Conversion {
    const result: Conversion = {
        agents: [],
        consents: [],
        oidcConsents: [],
        skipped: [],
        notes: [],
        duplicateAgentIds: [],
    };
    const [agents, consents, oidcConsents] = PREFIXES.map((prefix) =>
        entries.filter((entry) => entry.name.startsWith(prefix))
    ) as [KvEntry[], KvEntry[], KvEntry[]];
    convertAgents(agents, result);
    convertConsents(consents, now, result);
    convertOidcConsents(oidcConsents, result);
    return result;
}

function insert(table: string, row: Row): string {
    try {
        return (
            `INSERT INTO ${table} (${Object.keys(row).join(", ")}) ` +
            `VALUES (${Object.values(row).map(sqlLiteral).join(", ")});`
        );
    } catch (cause: unknown) {
        throw new Error(
            `Cannot store a row of ${table} with agent_id ${JSON.stringify(row.agent_id)}: ${String(cause)}`,
            { cause }
        );
    }
}

/** INSERT statements for every row; agents first, consents reference them. */
export function toSql(result: Conversion): string {
    return [
        ...result.agents.map((row) => insert("agents", row)),
        ...result.consents.map((row) => insert("consents", row)),
        ...result.oidcConsents.map((row) => insert("oidc_consents", row)),
    ].join("\n");
}
