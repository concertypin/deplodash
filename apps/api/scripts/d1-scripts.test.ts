/**
 * Runs the operator scripts as an operator would, against a stand-in for
 * wrangler that keeps D1 in a SQLite file and KV in a JSON file.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    copyFileSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";

const FAKE_WRANGLER = `
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const args = process.argv.slice(2);
// The real one appends all it prints to a log file unless told not to.
if (process.env.WRANGLER_WRITE_LOGS !== "false") throw new Error("would log tokens");
const after = (flag) => args[args.indexOf(flag) + 1];
const fail = (text) => { console.error(text); process.exit(1); };
const file = args.includes("--file") ? after("--file")
    : args[1] === "bulk" ? args[3] : undefined;
const local = args.includes("--local");
if (local === args.includes("--remote")) fail("need --local or --remote");
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({
    args,
    local,
    file,
    modes: file && [file, path.dirname(file)].map((f) => fs.statSync(f).mode & 0o777),
}) + "\\n");
if (args[0] === "kv") {
    if (!["list","get"].includes(args[2])) fail("KV is read-only");
    if (after("--namespace-id") !== "ns") fail("namespace not found");
    const kv = JSON.parse(fs.readFileSync(process.env.FAKE_KV, "utf8"));
    if (args[1] === "key") {
        let keys = Object.keys(kv).filter((k) => k.startsWith(after("--prefix")));
        // Like wrangler: only the first page of a local namespace.
        if (local) keys = keys.slice(0, 1000);
        console.log(JSON.stringify(keys.map((name) => ({
            name,
            expiration: kv[name].expiration,
        })), null, 2));
    } else {
        const names = JSON.parse(fs.readFileSync(file, "utf8"));
        if (names.length > 100) fail("too many keys");
        const gone = process.env.FAKE_MISSING;
        // Values are text; only a local namespace wraps them.
        console.log("a notice");
        console.log(JSON.stringify(Object.fromEntries(names.map((n) => {
            const value = n === gone ? null : JSON.stringify(kv[n].value);
            return [n, local ? { value } : value];
        })), null, 2));
    }
} else {
    if (args[2] !== "deplodash") fail("no such database");
    const db = new DatabaseSync(process.env.FAKE_D1);
    if (file) {
        if (!args.includes("--yes")) fail("prompt");
        if (process.env.FAKE_INTERRUPT) {
            process.kill(process.ppid, "SIGINT");
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
            process.exit(1);
        }
        let sql = fs.readFileSync(file, "utf8");
        // Someone else's identical command, in the same millisecond.
        if (process.env.FAKE_RACE) db.exec(sql.replace(/[0-9a-f]{48}/, "winner"));
        if (process.env.FAKE_IMPORT === "fail") fail("import failed");
        if (process.env.FAKE_IMPORT === "partial")
            sql = sql.split("\\n").filter((l) => !l.includes("INTO oidc_consents")).join("\\n");
        db.exec("BEGIN;" + sql + "\\n;COMMIT;");
    } else {
        if (!args.includes("--json")) console.log("a notice");
        try {
            console.log(JSON.stringify([{ results: db.prepare(after("--command")).all() }]));
        } catch (e) {
            // With --json, errors go to stdout, but warnings still to stderr.
            console.error("a warning");
            console.log(JSON.stringify({ error: { text: e.message } }));
            process.exit(1);
        }
    }
}
`;

type KvRecord = { value: unknown; expiration?: number };
type Call = { args: string[]; local: boolean; file?: string; modes?: number[] };

function setUp(t: TestContext, kv: Record<string, KvRecord> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "deplodash-test-"));
    // The scripts resolve wrangler from where they are.
    mkdirSync(join(dir, "scripts"));
    for (const name of [
        "agent-token-manager.ts",
        "d1-cli.ts",
        "kv-to-d1.ts",
        "migrate-kv-to-d1.ts",
    ]) {
        copyFileSync(
            new URL(name, import.meta.url),
            join(dir, "scripts", name)
        );
    }
    writeFileSync(join(dir, "package.json"), '{"type":"module"}');
    mkdirSync(join(dir, "node_modules/wrangler/bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules/wrangler/package.json"), "{}");
    writeFileSync(
        join(dir, "node_modules/wrangler/bin/wrangler.js"),
        FAKE_WRANGLER
    );
    symlinkSync(
        new URL("../node_modules/zod", import.meta.url),
        join(dir, "node_modules/zod"),
        "junction"
    );
    mkdirSync(join(dir, "tmp"));
    writeFileSync(join(dir, "log"), "");
    writeFileSync(join(dir, "kv.json"), JSON.stringify(kv));
    const db = new DatabaseSync(join(dir, "d1.sqlite"));
    t.after(() => {
        db.close(); // first: Windows does not delete open files
        rmSync(dir, { recursive: true, force: true });
    });
    db.exec(
        readFileSync(
            new URL("../migrations/0001_init.sql", import.meta.url),
            "utf8"
        )
    );

    const run = (
        script: string,
        args: string[],
        env: Record<string, string> = {}
    ) => {
        const { status, stdout, stderr } = spawnSync(
            process.execPath,
            [join(dir, "scripts", script), ...args],
            {
                encoding: "utf8",
                timeout: 30_000,
                env: {
                    ...process.env,
                    FAKE_KV: join(dir, "kv.json"),
                    FAKE_D1: join(dir, "d1.sqlite"),
                    FAKE_LOG: join(dir, "log"),
                    TMPDIR: join(dir, "tmp"),
                    TEMP: join(dir, "tmp"),
                    TMP: join(dir, "tmp"),
                    ...env,
                },
            }
        );
        return { status, output: stdout + stderr };
    };
    return {
        db,
        leftovers: () => readdirSync(join(dir, "tmp")),
        calls: () =>
            readFileSync(join(dir, "log"), "utf8")
                .split("\n")
                .filter(Boolean)
                .map((line) => JSON.parse(line) as Call),
        manage: (args: string[], env?: Record<string, string>) =>
            run("agent-token-manager.ts", args, env),
        migrate: (args: string[], env?: Record<string, string>) =>
            run("migrate-kv-to-d1.ts", ["--namespace-id", "ns", ...args], env),
        tokens: () =>
            db
                .prepare("SELECT token FROM agents ORDER BY token")
                .all()
                .map((row) => row.token),
    };
}

const agents = (count: number): Record<string, KvRecord> =>
    Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
            `agent_tokens:token-${i}`,
            {
                value: {
                    agent_id: `agent-${i}`,
                    label: "",
                    created_at: "2026-01-01T00:00:00.000Z",
                    uid: `uid${i}`.padEnd(22, "x"),
                },
            },
        ])
    );

void test("create prints the stored token", (t) => {
    const { manage, tokens } = setUp(t);
    const { status, output } = manage(["create", "bot"]);
    assert.equal(status, 0, output);
    assert.deepEqual(tokens(), [/Token: (\w+)/.exec(output)?.[1]]);
});

void test("create fails for a taken agent_id, even in the same millisecond", (t) => {
    const { manage, tokens } = setUp(t);
    const { status, output } = manage(["create", "bot"], { FAKE_RACE: "1" });
    assert.equal(status, 1, output);
    assert.match(output, /already exists/);
    assert.doesNotMatch(output, /Bearer|Token:/);
    assert.deepEqual(tokens(), ["winner"]);
});

void test("migrate writes only with --apply, and only once", (t) => {
    const { migrate, tokens } = setUp(t, agents(2));
    assert.equal(migrate([]).status, 0);
    assert.deepEqual(tokens(), []);
    const applied = migrate(["--apply"]);
    assert.equal(applied.status, 0, applied.output);
    assert.deepEqual(tokens(), ["token-0", "token-1"]);
    const again = migrate(["--apply"]);
    assert.equal(again.status, 1);
    assert.match(again.output, /not empty/);
});

void test("migrate stops when a listed key has no value", (t) => {
    const { migrate, tokens } = setUp(t, agents(2));
    const { status, output } = migrate(["--apply"], {
        FAKE_MISSING: "agent_tokens:token-1",
    });
    assert.equal(status, 1);
    assert.match(output, /had no value/);
    assert.deepEqual(tokens(), []);
});

void test("migrate stops when agents share an agent_id", (t) => {
    const kv = agents(1);
    kv["agent_tokens:token-9"] = kv["agent_tokens:token-0"]!;
    const { migrate, tokens } = setUp(t, kv);
    const { status, output } = migrate(["--apply"]);
    assert.equal(status, 1);
    assert.match(output, /share an agent_id/);
    assert.deepEqual(tokens(), []);
});

void test("migrate refuses a local listing that may be cut off", (t) => {
    const { migrate, tokens } = setUp(t, agents(1001));
    const local = migrate(["--local", "--apply"]);
    assert.equal(local.status, 1);
    assert.match(local.output, /first 1000 keys/);
    assert.deepEqual(tokens(), []);
    // A remote listing is complete.
    const remote = migrate(["--apply"]);
    assert.equal(remote.status, 0, remote.output);
    assert.equal(tokens().length, 1001);
});

void test("--verify lists what is no longer in KV and writes nothing", (t) => {
    const { db, migrate, tokens } = setUp(t, agents(1));
    db.exec(
        "INSERT INTO agents (token, agent_id, label, created_at) VALUES " +
            "('token-0', 'agent-0', '', 'x'), ('revoked-token', 'gone', '', 'x')"
    );
    const { status, output } = migrate(["--verify"]);
    assert.equal(status, 0, output);
    assert.match(output, /agents in D1 but not in KV: 1\n.*"gone"/);
    assert.doesNotMatch(output, /token-|agent-0/);
    assert.equal(tokens().length, 2);
});

const FUTURE = Math.floor(Date.now() / 1000) + 86400;
const UID = "uid0".padEnd(22, "x");
const consent = (scopes: string): KvRecord => ({
    expiration: FUTURE,
    value: { repo: "O/R", scopes, granted_at: "2026-01-02T00:00:00.000Z" },
});
const oidc = (audience: string): KvRecord => ({
    value: {
        agent_id: "agent-0",
        agent_uid: UID,
        audience,
        provider: "gcp",
        granted_by: "me",
        granted_at: "2026-01-02T00:00:00.000Z",
    },
});
const everything = () => ({
    ...agents(1),
    "consent:agent-0:O/R:h1": consent("contents:read"),
    "consent:agent-0:O/R:h2": consent("contents:write"),
    [`oidc_consent:${UID}:a1`]: oidc("aud-1"),
    [`oidc_consent:${UID}:a2`]: oidc("aud-2"),
});

for (const target of ["--local", "--remote"]) {
    void test(`migrate copies every table, all on ${target}`, (t) => {
        const { db, migrate, calls, leftovers } = setUp(t, everything());
        const { status, output } = migrate([target, "--apply"]);
        assert.equal(status, 0, output);
        const count = (table: string) =>
            db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n;
        assert.deepEqual(
            ["agents", "consents", "oidc_consents"].map(count),
            [1, 2, 2]
        );
        assert.equal(
            db.prepare("SELECT max(expires_at) AS e FROM consents").get()?.e,
            FUTURE
        );
        assert.ok(calls().every((c) => c.local === (target === "--local")));
        assert.ok(!JSON.stringify(calls()).includes("token-0"));
        if (process.platform !== "win32") {
            const modes = calls().flatMap((c) => (c.modes ? [c.modes] : []));
            assert.ok(modes.length > 0);
            for (const mode of modes) assert.deepEqual(mode, [0o600, 0o700]);
        }
        assert.deepEqual(leftovers(), []);
    });
}

void test("migrate reports a failed or incomplete import", (t) => {
    const { migrate, leftovers } = setUp(t, everything());
    const failed = migrate(["--apply"], { FAKE_IMPORT: "fail" });
    assert.equal(failed.status, 1);
    assert.match(failed.output, /import failed/);
    assert.deepEqual(leftovers(), []);
    const partial = migrate(["--apply"], { FAKE_IMPORT: "partial" });
    assert.equal(partial.status, 1);
    assert.match(partial.output, /Row counts differ/);
});

void test("the dry run already finds what --apply would refuse", (t) => {
    const nul = agents(1);
    (nul["agent_tokens:token-0"]!.value as { label: string }).label = "a\0b";
    const { migrate } = setUp(t, nul);
    const { status, output } = migrate([]);
    assert.equal(status, 1);
    assert.match(output, /NUL/);
    const kv = agents(1);
    kv["agent_tokens:token-9"] = kv["agent_tokens:token-0"]!;
    kv["agent_tokens:broken-secret"] = { value: "x" };
    const dup = setUp(t, kv).migrate([]);
    assert.equal(dup.status, 1);
    assert.match(dup.output, /skip: malformed agent record \(token broken…\)/);
});

void test("--verify compares all three tables and ignores expired rows", (t) => {
    const kv: Record<string, KvRecord> = everything();
    const { db, migrate } = setUp(t, kv);
    assert.equal(migrate(["--apply"]).status, 0);
    db.exec(`
        INSERT INTO consents VALUES ('agent-0', 'o/r', 'h3', 'O/R', 'issues:write', NULL, '2026-01-02', NULL, NULL, ${FUTURE});
        INSERT INTO consents VALUES ('agent-0', 'o/r', 'h4', 'O/R', 'expired', NULL, '2026-01-02', NULL, NULL, 1);
        INSERT INTO oidc_consents VALUES ('${UID}', 'aud-3', 'agent-0', 'gcp', 'me', '2026-01-02');`);
    const { status, output } = migrate(["--verify"], {
        FAKE_MISSING: "agent_tokens:token-0",
    });
    assert.equal(status, 0, output);
    assert.match(output, /warning: 1 listed key.*\n.*token-…/);
    assert.ok(!output.includes("token-0"));
    const ok = migrate(["--verify", "--apply"]);
    assert.match(ok.output, /agents in D1 but not in KV: 0/);
    assert.match(
        ok.output,
        /\nconsents in D1 but not in KV: 1\n.*issues:write/
    );
    assert.match(ok.output, /OIDC consents in D1 but not in KV: 1\n.*aud-3/);
});

void test("--verify --apply writes nothing", (t) => {
    const { migrate, tokens } = setUp(t, agents(1));
    assert.equal(migrate(["--verify", "--apply"]).status, 0);
    assert.deepEqual(tokens(), []);
});

void test("migrate refuses when only consents are left over", (t) => {
    const { db, migrate } = setUp(t, agents(1));
    db.exec(`PRAGMA foreign_keys = OFF;
        INSERT INTO oidc_consents VALUES ('u', 'a', 'x', 'gcp', 'me', 'now')`);
    assert.match(migrate(["--apply"]).output, /not empty/);
});

void test("a mistyped option is refused before anything runs", (t) => {
    const { manage, migrate, calls } = setUp(t, agents(1));
    // Ignored, each of these would act on production or store "--local".
    for (const { status, output } of [
        migrate(["--locla", "--apply"]),
        migrate(["local", "--apply"]),
        migrate(["--local", "--remote", "--apply"]),
        manage(["create", "bot", "--locla"]),
        manage(["create", "bot", "--label", "--local"]),
        manage(["create", "bot", "local"]),
        manage(["revoke", "token", "--locla"]),
    ]) {
        assert.equal(status, 1, output);
    }
    assert.deepEqual(calls(), []);
});

void test("create asks before it imports", (t) => {
    const { manage, calls } = setUp(t);
    assert.equal(manage(["create", "bot"]).status, 0);
    const before = calls().length;
    const { status, output } = manage(["create", "bot"]);
    assert.equal(status, 1);
    assert.match(output, /already exists/);
    // An import takes the remote database offline for a moment.
    assert.ok(
        calls()
            .slice(before)
            .every((call) => !call.file)
    );
});

void test("the stand-in enforces foreign keys like D1", (t) => {
    const { db, manage, migrate, tokens } = setUp(t, everything());
    assert.equal(migrate(["--apply"]).status, 0);
    // Through the scripts' own connection, not the one of this test.
    assert.equal(manage(["revoke", String(tokens()[0])]).status, 0);
    for (const table of ["consents", "oidc_consents"]) {
        assert.equal(
            db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n,
            0
        );
    }
});

void test("works with the real wrangler, also when colors are forced", (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "deplodash-test-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(
        join(cwd, "wrangler.json"),
        JSON.stringify({
            name: "test",
            compatibility_date: "2026-01-01",
            d1_databases: [
                {
                    binding: "DB",
                    database_name: "deplodash",
                    database_id: "test",
                    migrations_dir: fileURLToPath(
                        new URL("../migrations", import.meta.url)
                    ),
                },
            ],
        })
    );
    writeFileSync(
        join(cwd, "kv.json"),
        JSON.stringify(
            Object.entries(everything()).map(([key, { value, ...rest }]) => ({
                key,
                value: JSON.stringify(value),
                ...rest,
            }))
        )
    );
    const run = (script: string, args: string[]) => {
        const { status, stdout, stderr } = spawnSync(
            process.execPath,
            [fileURLToPath(new URL(script, import.meta.url)), ...args],
            {
                cwd,
                encoding: "utf8",
                timeout: 60_000,
                env: {
                    ...process.env,
                    CI: "1", // no prompts
                    FORCE_COLOR: "1",
                    WRANGLER_SEND_METRICS: "false",
                },
            }
        );
        assert.equal(status, 0, stdout + stderr);
        return stdout;
    };
    const wrangler = "../node_modules/wrangler/bin/wrangler.js";
    const kv = ["--namespace-id", "ns", "--local"];
    run(wrangler, ["d1", "migrations", "apply", "deplodash", "--local"]);
    run(wrangler, ["kv", "bulk", "put", "kv.json", ...kv]);
    run("migrate-kv-to-d1.ts", [...kv, "--apply"]);
    const report = run("migrate-kv-to-d1.ts", [...kv, "--verify"]);
    assert.doesNotMatch(report, /: [1-9]\d*$/m);
    assert.match(
        run("agent-token-manager.ts", ["list", "--local"]),
        /token-0 .*agent_id=agent-0/
    );
});

void test("list and revoke", (t) => {
    const { manage, tokens, calls } = setUp(t);
    for (const id of ["it's", "other"])
        assert.equal(
            manage(["create", id, "--label", `L-${id}`, "--local"]).status,
            0
        );
    const list = manage(["list", "--local"]).output;
    assert.match(list, /agent_id=it's {2}label=L-it's/);
    assert.match(list, /agent_id=other/);
    const token = /(\w+) +agent_id=it's/.exec(list)![1]!;
    const revoked = manage(["revoke", token, "--local"]);
    assert.match(revoked.output, /Revoked agent "it's"/);
    assert.ok(!revoked.output.includes(token));
    assert.equal(tokens().length, 1);
    const again = manage(["revoke", "x' OR '1'='1", "--local"]);
    assert.equal(again.status, 1);
    assert.match(again.output, /No such token/);
    assert.equal(tokens().length, 1);
    assert.ok(calls().every((c) => c.local));
    manage(["list"]);
    assert.equal(calls().at(-1)!.local, false);
    assert.equal(manage(["create", "--local"]).status, 1);
});

void test("shows an error that wrangler reports on stdout", (t) => {
    const { manage } = setUp(t);
    const { status, output } = manage(["list"], { FAKE_D1: ":memory:" });
    assert.equal(status, 1);
    assert.match(output, /no such table/);
});

void test("private files are deleted, also when interrupted", (t) => {
    const { migrate, leftovers } = setUp(t, agents(1));
    // Windows has no SIGINT to send: the script would just be killed.
    if (process.platform !== "win32") {
        assert.equal(migrate(["--apply"], { FAKE_INTERRUPT: "1" }).status, 1);
        assert.deepEqual(leftovers(), []);
    }
    assert.equal(migrate(["--apply"]).status, 0);
    assert.deepEqual(leftovers(), []);
});

void test("--verify shows consents that changed and what D1 lacks", (t) => {
    const consentAt = (granted_at: string, repo_mode: string): KvRecord => ({
        expiration: FUTURE,
        value: { repo: "o/r", scopes: "contents:read", granted_at, repo_mode },
    });
    const kv = {
        ...agents(2),
        "consent:agent-0:o/r:narrowed": consentAt(
            "2026-03-02T00:00:00.000Z",
            "existing-only"
        ),
        "consent:agent-0:o/r:same": consentAt(
            "2026-02-01T00:00:00.000Z",
            "existing-only"
        ),
        "consent:agent-0:o/r:renewed": consentAt(
            "2026-02-01T00:00:00.000Z",
            "existing-only"
        ),
    };
    const { db, migrate } = setUp(t, kv);
    db.exec(
        "INSERT INTO agents (token, agent_id, label, created_at) VALUES ('token-0', 'agent-0', '', 'x')"
    );
    for (const [hash, grantedAt] of [
        ["narrowed", "2026-02-01T00:00:00.000Z"],
        ["same", "2026-02-01T00:00:00.000Z"],
        ["renewed", "2026-03-01T00:00:00.000Z"], // approved after the deploy
    ]) {
        db.prepare(
            `INSERT INTO consents (agent_id, repo_key, scopes_hash, repo, scopes, granted_at, repo_mode, expires_at)
             VALUES ('agent-0', 'o/r', ?, 'o/r', 'contents:read', ?, 'create-if-missing', 99999999999)`
        ).run(hash!, grantedAt!);
    }
    const { status, output } = migrate(["--verify"]);
    assert.equal(status, 0, output);
    assert.match(
        output,
        /consents granted again in KV since .*: 1\n.*"narrowed".*"existing-only"/
    );
    assert.match(output, /consents in D1 but not in KV: 0/);
    assert.match(output, /agents in KV but not in D1: 1\n.*"agent-1"/);
});
