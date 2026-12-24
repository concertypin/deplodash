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
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

const FAKE_WRANGLER = `
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const args = process.argv.slice(2);
const after = (flag) => args[args.indexOf(flag) + 1];
if (args[0] === "kv") {
    const kv = JSON.parse(fs.readFileSync(process.env.FAKE_KV, "utf8"));
    if (args[1] === "key") {
        let keys = Object.keys(kv).filter((k) => k.startsWith(after("--prefix")));
        // Like wrangler: only the first page of a local namespace.
        if (args.includes("--local")) keys = keys.slice(0, 1000);
        console.log(JSON.stringify(keys.map((name) => ({ name }))));
    } else {
        const names = JSON.parse(fs.readFileSync(args[3], "utf8"));
        const gone = process.env.FAKE_MISSING;
        console.log(JSON.stringify(Object.fromEntries(
            names.map((n) => [n, n === gone ? null : kv[n]])
        )));
    }
} else {
    const db = new DatabaseSync(process.env.FAKE_D1);
    if (args.includes("--file")) {
        const sql = fs.readFileSync(after("--file"), "utf8");
        // Someone else's identical command, in the same millisecond.
        if (process.env.FAKE_RACE) db.exec(sql.replace(/[0-9a-f]{48}/, "winner"));
        db.exec(sql);
    } else {
        console.log(JSON.stringify([{ results: db.prepare(after("--command")).all() }]));
    }
}
`;

function setUp(t: TestContext, kv: Record<string, unknown> = {}) {
    const dir = mkdtempSync(join(tmpdir(), "deplodash-test-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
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
    writeFileSync(join(dir, "kv.json"), JSON.stringify(kv));
    const db = new DatabaseSync(join(dir, "d1.sqlite"));
    t.after(() => db.close());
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
                env: {
                    ...process.env,
                    FAKE_KV: join(dir, "kv.json"),
                    FAKE_D1: join(dir, "d1.sqlite"),
                    ...env,
                },
            }
        );
        return { status, output: stdout + stderr };
    };
    return {
        db,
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

const agents = (count: number): Record<string, unknown> =>
    Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
            `agent_tokens:token-${i}`,
            {
                agent_id: `agent-${i}`,
                label: "",
                created_at: "2026-01-01T00:00:00.000Z",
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
    assert.doesNotMatch(output, /Bearer/);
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
    kv["agent_tokens:token-9"] = kv["agent_tokens:token-0"];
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
    assert.doesNotMatch(output, /revoked-token|agent-0/);
    assert.equal(tokens().length, 2);
});
