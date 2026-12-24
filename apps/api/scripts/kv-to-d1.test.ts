import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runNode, sqlLiteral } from "./d1-cli.ts";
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
    assert.throws(() => sqlLiteral("a\ud800"));
});

void test("decodes characters split across output chunks", async () => {
    // Three bytes each, so they cannot line up with the pipe's chunk size.
    const out = await runNode([
        "-e",
        "process.stdout.write('\\ud55c'.repeat(200_000))",
    ]);
    assert.ok(out === "\ud55c".repeat(200_000));
});

void test("names the record that SQL cannot hold, without its token", () => {
    const result = convert(
        [agent("secret-token-value", "a", { label: "x\0y" })],
        NOW
    );
    assert.throws(
        () => toSql(result),
        (err: Error) =>
            err.message.includes('agent_id "a"') &&
            !err.message.includes("secret-token-value")
    );
});

void test("drops consents granted to an earlier holder of the agent_id", () => {
    const result = convert(
        [
            agent("t", "a", { created_at: "2026-02-01T00:00:00.000Z" }),
            consent("a:o/r:old", { granted_at: "2026-01-31T23:59:59.999Z" }),
            consent("a:o/r:new", { granted_at: "2026-02-01T00:00:00.001Z" }),
        ],
        NOW
    );
    assert.deepEqual(
        result.consents.map((row) => row.scopes_hash),
        ["new"]
    );
    assert.equal(result.skipped.length, 1);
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
    assert.deepEqual(
        { ...db.prepare("SELECT * FROM oidc_consents").get() },
        oidcConsent(UID).value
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

void test("keeps consents that differ in agent, repository or scopes", () => {
    const db = load([
        agent("t1", "a"),
        agent("t2", "b"),
        consent("a:o/r:h1", { requested_scopes: "contents:read,issues:write" }),
        consent("a:o/r:h2"),
        consent("a:o/other:h1"),
        consent("b:o/r:h1"),
    ]);
    assert.deepEqual(
        db
            .prepare(
                "SELECT agent_id || ':' || repo_key || ':' || scopes_hash AS k FROM consents ORDER BY k"
            )
            .all()
            .map((row) => row.k),
        ["a:o/other:h1", "a:o/r:h1", "a:o/r:h2", "b:o/r:h1"]
    );
    assert.deepEqual(
        db
            .prepare(
                "SELECT requested_scopes AS r FROM consents WHERE requested_scopes IS NOT NULL"
            )
            .all()
            .map((row) => row.r),
        ["contents:read,issues:write"]
    );
});

void test("skips OIDC consents stored under another agent's key", () => {
    const entry = oidcConsent(UID);
    const result = convert(
        [
            agent("t", "a", { uid: UID }),
            { ...entry, name: "oidc_consent:other-uid:abc" },
        ],
        NOW
    );
    assert.deepEqual(result.oidcConsents, []);
    assert.equal(result.skipped.length, 1);
});

void test("skips agents whose uid could not be an OIDC subject", () => {
    const result = convert([agent("t", "a", { uid: "too-short" })], NOW);
    assert.deepEqual(result.agents, []);
    assert.equal(result.skipped.length, 1);
});

void test("keeps control characters of key names out of its messages", () => {
    const { skipped } = convert([consent("a\u001b[2K\r\nfake:o/r:h")], NOW);
    assert.equal(skipped.length, 1);
    // oxlint-disable-next-line no-control-regex
    assert.doesNotMatch(skipped[0]!, /[\u0000-\u001f]/);
});

void test("compares times, not their spelling", () => {
    const { agents, consents } = convert(
        [
            agent("t", "a", { created_at: "2026-02-01T00:00:00Z" }),
            // Sorts before the agent's as text, but is later.
            consent("a:o/r:h", { granted_at: "2026-02-01T00:00:00.500Z" }),
        ],
        NOW
    );
    assert.equal(agents[0]?.created_at, "2026-02-01T00:00:00.000Z");
    assert.equal(consents.length, 1);
});

void test("skips agents without a usable creation time", () => {
    for (const created_at of ["", "yesterday"]) {
        const result = convert([agent("t", "a", { created_at })], NOW);
        assert.deepEqual(result.agents, []);
        assert.equal(result.skipped.length, 1);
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
