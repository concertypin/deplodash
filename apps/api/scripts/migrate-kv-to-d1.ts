/**
 * One-off migration of agent tokens and consents from Workers KV to D1.
 *
 * NOTE: the migration is done and this is kept for reference only. It is no
 * longer maintained or covered by security reviews.
 *
 * Usage (from apps/api, after `wrangler d1 migrations apply`):
 *   node scripts/migrate-kv-to-d1.ts --namespace-id <id> [--local]           # dry run
 *   node scripts/migrate-kv-to-d1.ts --namespace-id <id> [--local] --apply
 *   node scripts/migrate-kv-to-d1.ts --namespace-id <id> [--local] --verify  # after the deploy
 *
 * KV is only ever read. D1 is only written with --apply, and only while it is
 * empty: a second run could bring back tokens revoked since the first one.
 */

import {
    DATABASE,
    parseOptions,
    runWrangler,
    sqlLiteral,
    TARGET_OPTIONS,
    targetFlag,
    withPrivateFile,
} from "./d1-cli.ts";
import { convert, PREFIXES, toSql, type KvEntry } from "./kv-to-d1.ts";

const USAGE =
    "Usage: node scripts/migrate-kv-to-d1.ts --namespace-id <id> [--local] [--apply | --verify]";
const options = parseOptions(
    {
        ...TARGET_OPTIONS,
        apply: { type: "boolean", default: false },
        verify: { type: "boolean", default: false },
        "namespace-id": { type: "string" },
    },
    USAGE
).values;
const { apply, verify, "namespace-id": namespaceId } = options;
const target = targetFlag(options);

const TABLES = ["agents", "consents", "oidc_consents"] as const;
/** `wrangler kv bulk get` accepts at most 100 keys. */
const BULK_GET_LIMIT = 100;
/** With --local, `wrangler kv key list` returns one page and does not say so. */
const LOCAL_LIST_LIMIT = 1000;

type KvKey = { name: string; expiration?: number };

/** wrangler prints notices around JSON output; take the JSON part. */
function parseJsonOutput(out: string, open: "[" | "{"): unknown {
    const close = open === "[" ? "]" : "}";
    return JSON.parse(out.slice(out.indexOf(open), out.lastIndexOf(close) + 1));
}

async function readKv(namespace: string): Promise<KvEntry[]> {
    const entries: KvEntry[] = [];
    const missing: string[] = [];
    for (const prefix of PREFIXES) {
        const keys = parseJsonOutput(
            await runWrangler([
                "kv",
                "key",
                "list",
                "--namespace-id",
                namespace,
                "--prefix",
                prefix,
                target,
            ]),
            "["
        ) as KvKey[];
        if (target === "--local" && keys.length >= LOCAL_LIST_LIMIT) {
            throw new Error(
                `wrangler lists only the first ${LOCAL_LIST_LIMIT} keys of a local ` +
                    `namespace, so some "${prefix}" keys may be missing. ` +
                    "Rehearse with fewer."
            );
        }
        for (let i = 0; i < keys.length; i += BULK_GET_LIMIT) {
            const batch = keys.slice(i, i + BULK_GET_LIMIT);
            const values = await withPrivateFile(
                "keys.json",
                JSON.stringify(batch.map((key) => key.name)),
                async (path) =>
                    parseJsonOutput(
                        await runWrangler([
                            "kv",
                            "bulk",
                            "get",
                            path,
                            "--namespace-id",
                            namespace,
                            target,
                        ]),
                        "{"
                    ) as Record<string, unknown>
            );
            for (const { name, expiration } of batch) {
                const raw = unwrap(values[name]);
                if (raw === null || raw === undefined) {
                    missing.push(
                        // The rest of an agent_tokens key is the token.
                        name.startsWith("agent_tokens:")
                            ? `${name.slice(0, "agent_tokens:".length + 6)}…`
                            : JSON.stringify(name)
                    );
                    continue;
                }
                entries.push({ name, expiration, value: parseValue(raw) });
            }
        }
    }
    if (missing.length > 0) {
        const message =
            `${missing.length} listed key(s) had no value. Expected only for keys ` +
            `deleted or expired in the last minute:\n${missing.join("\n")}`;
        if (apply) throw new Error(`${message}\nWait a minute and run again.`);
        console.warn(`warning: ${message}`);
    }
    return entries;
}

/** Remote bulk get returns plain values, local returns `{ value }`. */
function unwrap(entry: unknown): unknown {
    return typeof entry === "object" && entry !== null && "value" in entry
        ? entry.value
        : entry;
}

function parseValue(raw: unknown): unknown {
    if (typeof raw !== "string") return raw;
    try {
        return JSON.parse(raw);
    } catch {
        return raw; // not JSON: reported as malformed
    }
}

async function queryD1<Row>(sql: string): Promise<Row[]> {
    const out = await runWrangler([
        "d1",
        "execute",
        DATABASE,
        target,
        "--json",
        "--command",
        sql,
    ]);
    const [{ results }] = JSON.parse(out) as [{ results: Row[] }];
    return results;
}

async function countRows(): Promise<Record<string, number>> {
    const sql = TABLES.map(
        (table) =>
            `SELECT ${sqlLiteral(table)} AS name, count(*) AS n FROM ${table}`
    ).join(" UNION ALL ");
    const results = await queryD1<{ name: string; n: number }>(sql);
    return Object.fromEntries(results.map(({ name, n }) => [name, n]));
}

/**
 * Compare D1 with KV. Until the new version is live, anyone may still change
 * KV, and D1 would keep accepting what they revoked or narrowed.
 */
async function reportDifferences(namespace: string): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const kv = convert(await readKv(namespace), now);
    const [agents, consents, oidcConsents] = [
        await queryD1<Record<string, string>>(
            "SELECT token, agent_id, created_at FROM agents"
        ),
        await queryD1<Record<string, string>>(
            `SELECT agent_id, repo_key, scopes_hash, scopes, repo_mode, granted_at FROM consents WHERE expires_at > ${now}`
        ),
        await queryD1<Record<string, string>>(
            "SELECT agent_uid, agent_id, audience, granted_at FROM oidc_consents"
        ),
    ];
    const report = (
        label: string,
        d1Rows: Array<Record<string, string>>,
        kvRows: Array<Record<string, unknown>>,
        key: string[]
    ): void => {
        const keyOf = (row: Record<string, unknown>) =>
            JSON.stringify(key.map((column) => row[column]));
        const print = (title: string, rows: Array<Record<string, unknown>>) => {
            console.log(`${label} ${title}: ${rows.length}`);
            for (const { token, ...row } of rows) {
                const prefix =
                    typeof token === "string"
                        ? `token ${token.slice(0, 6)}… `
                        : "";
                console.log(`  ${prefix}${JSON.stringify(row)}`);
            }
        };
        const inKv = new Map(kvRows.map((row) => [keyOf(row), row]));
        const inD1 = new Set(d1Rows.map(keyOf));
        print(
            "in D1 but not in KV",
            d1Rows.filter((row) => !inKv.has(keyOf(row)))
        );
        if (kvRows !== kv.agents)
            print(
                "granted again in KV since (KV version shown)",
                d1Rows.flatMap((row) => {
                    const kvRow = inKv.get(keyOf(row));
                    const grantedAt = kvRow?.granted_at;
                    return typeof grantedAt === "string" &&
                        grantedAt > (row.granted_at ?? "")
                        ? [kvRow!]
                        : [];
                })
            );
        print(
            "in KV but not in D1",
            kvRows.filter((row) => !inD1.has(keyOf(row)))
        );
    };
    report("agents", agents, kv.agents, ["token"]);
    report("consents", consents, kv.consents, [
        "agent_id",
        "repo_key",
        "scopes_hash",
    ]);
    report("OIDC consents", oidcConsents, kv.oidcConsents, [
        "agent_uid",
        "audience",
    ]);
    console.log(
        'What to do with these: "Moving from KV" in the README. KV can lag by a ' +
            "minute, so run this again a few minutes after the deploy. Nothing was written."
    );
}

async function main(namespace: string): Promise<void> {
    if (verify) return reportDifferences(namespace);
    const before = await countRows();
    if (Object.values(before).some((n) => n > 0)) {
        throw new Error(
            `D1 is not empty (${JSON.stringify(before)}). Refusing to migrate twice.`
        );
    }

    const result = convert(
        await readKv(namespace),
        Math.floor(Date.now() / 1000)
    );
    const expected: Record<string, number> = {
        agents: result.agents.length,
        consents: result.consents.length,
        oidc_consents: result.oidcConsents.length,
    };
    for (const line of result.skipped) console.log(`skip: ${line}`);
    for (const line of result.notes) console.log(`note: ${line}`);
    console.log("To migrate:", expected, `skipped: ${result.skipped.length}`);

    if (result.duplicateAgentIds.length > 0) {
        console.error(JSON.stringify(result.duplicateAgentIds, null, 2));
        throw new Error(
            "Several tokens share an agent_id, which D1 does not allow. " +
                "Delete all but one of each from KV (`wrangler kv key delete " +
                "agent_tokens:<token>`), then run this again."
        );
    }
    const sql = toSql(result); // before the dry run ends: it may reject a value
    if (!apply) {
        console.log("Dry run: nothing was written. Pass --apply to migrate.");
        return;
    }
    if (!sql) return;
    await withPrivateFile("import.sql", sql, (path) =>
        runWrangler([
            "d1",
            "execute",
            DATABASE,
            target,
            "--yes",
            "--file",
            path,
        ])
    );
    const after = await countRows();
    if (TABLES.some((table) => after[table] !== expected[table])) {
        throw new Error(
            `Row counts differ after the import: ${JSON.stringify(after)}`
        );
    }
    console.log("Migrated and verified.");
}

if (!namespaceId) {
    console.error(USAGE);
    process.exit(1);
}
try {
    await main(namespaceId);
} catch (err: unknown) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
}
