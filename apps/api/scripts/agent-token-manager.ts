/**
 * Agent Token Manager — CLI helper for managing deplodash agent tokens in D1.
 *
 * Usage:
 *   node scripts/agent-token-manager.ts list [--local]
 *   node scripts/agent-token-manager.ts create <agent-id> [--label <name>] [--local]
 *   node scripts/agent-token-manager.ts revoke <token> [--local]
 *
 * The `pnpm run token` package alias was removed; use the direct Node command
 * above or the dashboard instead.
 *
 * Options:
 *   --local    Operate on the local D1 database (for wrangler dev)
 */

import { randomBytes } from "node:crypto";
import {
    DATABASE,
    parseOptions,
    runWrangler,
    sqlLiteral,
    TARGET_OPTIONS,
    targetFlag,
    withPrivateFile,
} from "./d1-cli.ts";

interface AgentRow {
    token: string;
    agent_id: string;
    label: string;
    created_at: string;
}

const USAGE = `
Usage:
  list                              List all agent tokens
  create <agent-id> [--label <n>]   Create a new token
  revoke <token>                    Revoke/delete a token

Options:
  --local    Operate on the local D1 database (wrangler dev)
`;
const { values: options, positionals } = parseOptions(
    { ...TARGET_OPTIONS, label: { type: "string" } },
    USAGE,
    2
);
const [command, argument] = positionals;
const target = targetFlag(options);

/** Run one statement and return its rows. */
async function query<Row>(sql: string): Promise<Row[]> {
    const out = await runWrangler([
        "d1",
        "execute",
        DATABASE,
        target,
        "--json",
        "--command",
        sql,
    ]);
    const [result] = JSON.parse(out) as [{ results: Row[] }];
    return result.results;
}

async function listTokens(): Promise<void> {
    const rows = await query<AgentRow>(
        "SELECT token, agent_id, label, created_at FROM agents ORDER BY created_at"
    );
    if (rows.length === 0) {
        console.log("No agent tokens found.");
        return;
    }
    for (const row of rows) {
        console.log(
            `  ${row.token.padEnd(36)}  agent_id=${row.agent_id}  label=${row.label || "-"}  created=${row.created_at.slice(0, 10)}`
        );
    }
}

async function createToken(agentId: string, label: string): Promise<void> {
    const taken = await query(
        `SELECT 1 FROM agents WHERE agent_id = ${sqlLiteral(agentId)}`
    );
    // Ask first: the import below takes a remote database offline for a moment.
    if (taken.length > 0) {
        throw new Error(`Agent ID "${agentId}" already exists`);
    }
    const token = randomBytes(24).toString("hex");
    console.log(`Registering token for agent "${agentId}"...`);
    const values = [token, agentId, label, new Date().toISOString()];
    // D1 keeps the text of `--command` queries for its query insights, but not
    // of file imports, so the new token goes through a file.
    await withPrivateFile(
        "create.sql",
        `INSERT INTO agents (token, agent_id, label, created_at) ` +
            `VALUES (${values.map(sqlLiteral).join(", ")}) ` +
            `ON CONFLICT (agent_id) DO NOTHING;`,
        (path) =>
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
    // An import returns no rows: check that the stored row is ours.
    const [row] = await query<{ token: string }>(
        `SELECT token FROM agents WHERE agent_id = ${sqlLiteral(agentId)}`
    );
    if (row?.token !== token) {
        throw new Error(`Agent ID "${agentId}" already exists`);
    }
    console.log(`\n  Token: ${token}\n`);
    console.log(`  Authorization: Bearer ${token}`);
}

async function revokeToken(token: string): Promise<void> {
    console.log(`Revoking token ${token.slice(0, 16)}...`);
    const deleted = await query<{ agent_id: string }>(
        `DELETE FROM agents WHERE token = ${sqlLiteral(token)} RETURNING agent_id`
    );
    if (deleted.length === 0) throw new Error("No such token");
    console.log(`Done. Revoked agent "${deleted[0]!.agent_id}".`);
}

async function main(): Promise<void> {
    try {
        switch (command) {
            case "list":
                await listTokens();
                break;
            case "create": {
                if (!argument) {
                    console.error(`Error: agent-id is required\n${USAGE}`);
                    process.exit(1);
                }
                await createToken(argument, options.label || argument);
                break;
            }
            case "revoke": {
                if (!argument) {
                    console.error(`Error: token is required\n${USAGE}`);
                    process.exit(1);
                }
                await revokeToken(argument);
                break;
            }
            default:
                console.error(USAGE);
                process.exit(1);
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Error: ${msg}`);
        process.exit(1);
    }
}

void main();
