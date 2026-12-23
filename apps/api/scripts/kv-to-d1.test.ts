import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { sqlLiteral } from "./d1-cli.ts";
import { convert, toSql, type KvEntry } from "./kv-to-d1.ts";

const NOW = 1_800_000_000;
const UID = "uid1uid1uid1uid1uid1u1";

const agent = (token: string, agentId: string, extra = {}): KvEntry => ({
    name: `agent_tokens:${token}`,
    value: {
        agent_id: agentId,
        label: agentId,
        created_at: "2026-01-01T00:00:00.000Z",
        ...extra,
    },
});
const consent = (
    key: string,
    extra = {},
    expiration: number | undefined = NOW + 100
): KvEntry => ({
    name: `consent:${key}`,
    expiration,
    value: {
        repo: "Owner/Repo",
        scopes: "contents:read",
        granted_at: "2026-01-01T00:00:00.000Z",
        ...extra,
    },
});
const oidcConsent = (uid: string): KvEntry => ({
    name: `oidc_consent:${uid}:abc`,
    value: {
        agent_id: "a",
        agent_uid: uid,
        audience: "//iam/x",
        provider: "gcp",
        granted_by: "alice",
        granted_at: "2026-01-01T00:00:00.000Z",
    },
});

/** Load the generated SQL into the real schema. */
function load(entries: KvEntry[]): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(
        readFileSync(
            new URL("../migrations/0001_init.sql", import.meta.url),
            "utf8"
        )
    );
    db.exec(toSql(convert(entries, NOW)));
    return db;
}

void test("sqlLiteral escapes quotes and rejects what SQL cannot hold", () => {
    assert.equal(sqlLiteral("a'); DROP TABLE x;--"), "'a''); DROP TABLE x;--'");
    assert.equal(sqlLiteral(null), "NULL");
    assert.equal(sqlLiteral(42), "42");
    assert.throws(() => sqlLiteral(Number.NaN));
    assert.throws(() => sqlLiteral("a\0b"));
});

void test("migrates agents, consents and OIDC consents into the schema", () => {
    const db = load([
        agent("t1", "a", { uid: UID, created_by: "alice", created_by_id: 7 }),
        agent("t2", "it's:legacy"),
        consent("it's:legacy:Owner/Repo:hash", {
            granted_by: "alice",
            repo_mode: "create-if-missing",
        }),
        oidcConsent(UID),
    ]);
    assert.deepEqual(
        { ...db.prepare("SELECT * FROM agents WHERE token = 't1'").get() },
        {
            token: "t1",
            agent_id: "a",
            label: "a",
            created_at: "2026-01-01T00:00:00.000Z",
            created_by: "alice",
            created_by_id: 7,
            uid: UID,
        }
    );
    assert.deepEqual(
        { ...db.prepare("SELECT * FROM consents").get() },
        {
            agent_id: "it's:legacy",
            repo_key: "owner/repo",
            scopes_hash: "hash",
            repo: "Owner/Repo",
            scopes: "contents:read",
            requested_scopes: null,
            granted_at: "2026-01-01T00:00:00.000Z",
            granted_by: "alice",
            repo_mode: "create-if-missing",
            expires_at: NOW + 100,
        }
    );
    db.exec("DELETE FROM agents");
    assert.equal(db.prepare("SELECT 1 FROM oidc_consents").get(), undefined);
    assert.equal(db.prepare("SELECT 1 FROM consents").get(), undefined);
});

void test("keeps the newest consent when casings collide, in either order", () => {
    const older = consent("a:Owner/Repo:h", { granted_by: "old" });
    const newer = consent("a:owner/repo:h", {
        granted_by: "new",
        granted_at: "2026-02-01T00:00:00.000Z",
    });
    for (const entries of [
        [agent("t", "a"), older, newer],
        [agent("t", "a"), newer, older],
    ]) {
        const result = convert(entries, NOW);
        assert.deepEqual(
            result.consents.map((row) => row.granted_by),
            ["new"]
        );
        assert.equal(result.notes.length, 1);
    }
});

void test("skips malformed, unowned and expired records", () => {
    const result = convert(
        [
            agent("t", "a"),
            { name: "agent_tokens:secret-token-value", value: { nope: 1 } },
            { name: "consent:a:o/r:h", value: "not json" },
            { name: "consent:a:o/r:h2", value: { repo: "o/r" } },
            consent("owner/repo:h"), // from before consents were per agent
            consent("a:o/r:h3", {}, NOW),
            consent("revoked-agent:o/r:h"),
            oidcConsent(UID),
        ],
        NOW
    );
    assert.equal(result.skipped.length, 7);
    assert.deepEqual([result.consents, result.oidcConsents], [[], []]);
    assert.ok(!JSON.stringify(result.skipped).includes("secret-token-value"));
});

void test("gives consents without a KV expiry 90 days", () => {
    const entry = consent("a:o/r:h");
    delete entry.expiration;
    const result = convert([agent("t", "a"), entry], NOW);
    assert.equal(result.consents[0]?.expires_at, NOW + 90 * 86400);
    assert.equal(result.notes.length, 1);
});

void test("reports agent_ids shared by several tokens", () => {
    const result = convert(
        [agent("token-one", "a"), agent("token-two", "a"), agent("t3", "b")],
        NOW
    );
    assert.deepEqual(
        result.duplicateAgentIds.map((d) => [d.agent_id, d.holders.length]),
        [["a", 2]]
    );
    assert.ok(!JSON.stringify(result.duplicateAgentIds).includes("token-one"));
});
