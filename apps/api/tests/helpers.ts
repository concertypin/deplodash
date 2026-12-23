/**
 * Shared test helpers for Deplodash tests.
 *
 * Note: D1 is NOT mocked here — use `import { env } from "cloudflare:workers"`
 * in test files to access the real local D1 provided by the test pool
 * (configured via wrangler.jsonc, migrated by tests/setup.ts).
 */

import { env } from "cloudflare:workers";
import { assert, expect, vi } from "vitest";
import type { OidcConsentRecord } from "@/oidc/consent";
import type { HonoEnv } from "@/types";

// ─── Constants ───────────────────────────────────────────────────────────────

/** Common test encryption secret (16+ chars for AES-256). */
export const TEST_SECRET = "test-secret-1234567890123456";

/**
 * Minimal test bindings factory.
 *
 * Override any binding via the `overrides` param. The default DB throws — each test file must supply its own
 * `import { env } from "cloudflare:workers"` and pass `env.DB` if needed.
 *
 * @example
 * ```ts
 * const env = makeBaseEnv({ GITHUB_ADMIN_USERS: "admin-user" });
 * ```
 */
export function makeBaseEnv(
    overrides?: Partial<HonoEnv["Bindings"]>
): HonoEnv["Bindings"] {
    return {
        ENCRYPTION_SECRET: TEST_SECRET,
        GITHUB_CLIENT_ID: "test-client",
        GITHUB_CLIENT_SECRET: "test-secret",
        CALLBACK_URL: "http://localhost:5178/callback",
        DB: new Proxy({} as D1Database, {
            get() {
                throw new Error(
                    "D1 access attempted in base env. " +
                        "Assign env.DB from cloudflare:workers in your test setup."
                );
            },
        }),
        GITHUB_APP_ID: "123456",
        GITHUB_APP_PRIVATE_KEY:
            "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----",
        TOKEN_RATE_LIMITER: {
            limit: vi.fn<
                (_options: { key: string }) => Promise<{ success: boolean }>
            >(() => Promise.resolve({ success: true })),
        },
        ...overrides,
    };
}

/**
 * Create a JSON response for fetch mocks.
 */
export function jsonResponse(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

/**
 * Empty every table. Call in beforeEach to give each test a clean slate.
 * Deleting `agents` also deletes consents and cached tokens (cascade).
 */
export async function clearDb(db: D1Database): Promise<void> {
    await db.batch(
        ["agents", "github_cache"].map((table) =>
            db.prepare(`DELETE FROM ${table}`)
        )
    );
}

/**
 * Insert an agent row directly, for records registerAgentToken never writes
 * (e.g. agents that predate OIDC support and have no uid).
 */
export async function insertAgent(
    db: D1Database,
    agent: {
        token: string;
        agent_id: string;
        created_by?: string;
        created_by_id?: number;
        uid?: string;
    }
): Promise<void> {
    await db
        .prepare(
            `INSERT INTO agents (token, agent_id, label, created_at, created_by, created_by_id, uid)
             VALUES (?1, ?2, ?2, '2026-01-01T00:00:00.000Z', ?3, ?4, ?5)`
        )
        .bind(
            agent.token,
            agent.agent_id,
            agent.created_by ?? null,
            agent.created_by_id ?? null,
            agent.uid ?? null
        )
        .run();
}

/**
 * Wrap a D1 database to count round trips: every executed statement is one,
 * and so is a whole `batch()`. Use it to pin that a request does not issue one
 * query per row (N+1).
 */
export function countRoundTrips(db: D1Database): {
    db: D1Database;
    count: () => number;
} {
    let count = 0;
    const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

    function wrap(statement: D1PreparedStatement): D1PreparedStatement {
        const proxy = new Proxy(statement, {
            get(target, key) {
                if (key === "bind") {
                    return (...values: unknown[]) =>
                        wrap(target.bind(...values));
                }
                const value: unknown = Reflect.get(target, key);
                if (typeof value !== "function") return value;
                return (...args: unknown[]): unknown => {
                    count++;
                    return Reflect.apply(value, target, args);
                };
            },
        });
        originals.set(proxy, statement);
        return proxy;
    }

    const counted = new Proxy(db, {
        get(target, key) {
            if (key === "prepare") {
                return (sql: string) => wrap(target.prepare(sql));
            }
            if (key === "batch") {
                return (statements: D1PreparedStatement[]) => {
                    count++;
                    return target.batch(
                        statements.map((s) => originals.get(s) ?? s)
                    );
                };
            }
            const value: unknown = Reflect.get(target, key);
            if (typeof value !== "function") return value;
            return (...args: unknown[]): unknown => {
                count++;
                return Reflect.apply(value, target, args);
            };
        },
    });
    return { db: counted, count: () => count };
}

/** The stored OIDC consents of an agent, whoever owns it. */
export async function listOidcConsents(
    agentUid: string
): Promise<OidcConsentRecord[]> {
    const { results } = await env.DB.prepare(
        "SELECT * FROM oidc_consents WHERE agent_uid = ?"
    )
        .bind(agentUid)
        .all<OidcConsentRecord>();
    return results;
}

/** Register bare agents, which consents and cached tokens must reference. */
export async function seedAgents(
    db: D1Database,
    ...agentIds: string[]
): Promise<void> {
    for (const id of agentIds) {
        await insertAgent(db, { token: `seed-${id}`, agent_id: id });
    }
}

/**
 * Generate an RSA 2048-bit key pair and return the private key in PKCS#8 PEM format.
 * Useful for creating realistic GitHub App private keys in tests.
 */
export async function generateTestKeyPair(): Promise<{
    pkcs8Pem: string;
    keyPair: CryptoKeyPair;
}> {
    const keyPair = await crypto.subtle.generateKey(
        {
            name: "RSASSA-PKCS1-v1_5",
            modulusLength: 2048,
            publicExponent: new Uint8Array([1, 0, 1]),
            hash: "SHA-256",
        },
        true,
        ["sign", "verify"]
    );
    const pkcs8 = await crypto.subtle.exportKey("pkcs8", keyPair.privateKey);
    const b64 = btoa(String.fromCharCode(...new Uint8Array(pkcs8)));
    const lines = b64.match(/.{1,64}/g)?.join("\n") ?? b64;
    const pkcs8Pem = `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`;
    return { pkcs8Pem, keyPair };
}

/**
 * D1Database proxy that throws on any property access.
 *
 * Use in `it.concurrent` tests to guarantee they never accidentally read
 * or write D1 — a concurrent test touching D1 would cause data races with
 * other concurrent tests sharing the same Worker isolate.
 *
 * @example
 * ```ts
 * const env: HonoEnv["Bindings"] = { ...BASE_ENV, DB: THROWING_DB };
 * ```
 */
export const THROWING_DB = new Proxy({} as D1Database, {
    get() {
        throw new Error(
            "Concurrent test attempted D1 access — " +
                "move this test to a non-concurrent describe block (D1 is not isolated per test)."
        );
    },
});

/**
 * Creates a strict mock proxy that makes tests fail (softly) when accessing
 * unimplemented properties — preventing false positives from incomplete mocks.
 *
 * @template Target The target object type defining all expected properties.
 * @param obj A partial implementation to wrap in a strict proxy.
 * @returns A proxy that enforces strict property access via `expect.soft`.
 *
 * @example
 * ```ts
 * const mock = strictMock<SomeService>({ get: vi.fn() });
 * ```
 */
export function strictMock<const Target extends object>(
    obj: NoInfer<Partial<Target>>
): Target {
    return new Proxy<Target>(obj as Target, {
        get(target: Target, prop, receiver) {
            if (prop in target) {
                return Reflect.get(target, prop, receiver);
            }
            // Allow 'then' property access for proper Promise/await behavior.
            // JavaScript checks for 'then' to determine if an object is thenable.
            if (prop === "then") {
                return undefined;
            }
            expect
                .soft(
                    false,
                    `Property ${String(prop)} is not implemented on strict mock.`
                )
                .toBeTruthy();
        },
    });
}

// Intended, obj might contain any key
/**
 * Asserts that the given `body` object contains the specified property `prop`.
 */
// oxlint-disable-next-line typescript/no-explicit-any
export function contains<T extends keyof any>(
    obj: unknown,
    prop: T
): asserts obj is { [K in T]: unknown } {
    assert(obj);
    assert(typeof obj === "object");
    assert(prop in obj);
}
