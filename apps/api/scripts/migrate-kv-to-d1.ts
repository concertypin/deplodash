/**
 * One-off migration of agent tokens and consents from Workers KV to D1.
 *
 * Usage (from apps/api, after `wrangler d1 migrations apply`):
 *   node scripts/migrate-kv-to-d1.ts --namespace-id <id> [--local]           # dry run
 *   node scripts/migrate-kv-to-d1.ts --namespace-id <id> [--local] --apply
 *
 * KV is only ever read. D1 is only written with --apply, and only while it is
 * empty: a second run could bring back tokens revoked since the first one.
 */

import {
    DATABASE,
    runWrangler,
    sqlLiteral,
    withPrivateFile,
} from "./d1-cli.ts";
import { convert, PREFIXES, toSql, type KvEntry } from "./kv-to-d1.ts";

const args = process.argv.slice(2);
const target = args.includes("--local") ? "--local" : "--remote";
const apply = args.includes("--apply");
const idIndex = args.indexOf("--namespace-id");
const namespaceId = idIndex === -1 ? undefined : args[idIndex + 1];

const TABLES = ["agents", "consents", "oidc_consents"] as const;
/** `wrangler kv bulk get` accepts at most 100 keys. */
const BULK_GET_LIMIT = 100;

type KvKey = { name: string; expiration?: number };

/** wrangler prints notices around JSON output; take the JSON part. */
function parseJsonOutput(out: string, open: "[" | "{"): unknown {
    const close = open === "[" ? "]" : "}";
    return JSON.parse(out.slice(out.indexOf(open), out.lastIndexOf(close) + 1));
}

async function readKv(namespace: string): Promise<KvEntry[]> {
    const entries: KvEntry[] = [];
    let missing = 0;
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
                    missing++;
                    continue;
                }
                entries.push({ name, expiration, value: parseValue(raw) });
            }
        }
    }
    if (missing > 0) {
        console.warn(
            `warning: ${missing} listed key(s) had no value. Expected only for ` +
                "keys deleted or expired in the last minute."
        );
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

async function countRows(): Promise<Record<string, number>> {
    const sql = TABLES.map(
        (table) =>
            `SELECT ${sqlLiteral(table)} AS name, count(*) AS n FROM ${table}`
    ).join(" UNION ALL ");
    const out = await runWrangler([
        "d1",
        "execute",
        DATABASE,
        target,
        "--json",
        "--command",
        sql,
    ]);
    const [{ results }] = JSON.parse(out) as [
        { results: Array<{ name: string; n: number }> },
    ];
    return Object.fromEntries(results.map(({ name, n }) => [name, n]));
}

async function main(namespace: string): Promise<void> {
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
                "Revoke all but one of each, then run this again."
        );
    }
    if (!apply) {
        console.log("Dry run: nothing was written. Pass --apply to migrate.");
        return;
    }
    const sql = toSql(result);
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

if (!namespaceId || namespaceId.startsWith("--")) {
    console.error(
        "Usage: node scripts/migrate-kv-to-d1.ts --namespace-id <id> [--local] [--apply]"
    );
    process.exit(1);
}
try {
    await main(namespaceId);
} catch (err: unknown) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
}
