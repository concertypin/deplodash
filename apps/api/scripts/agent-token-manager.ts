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
    runWrangler,
    sqlLiteral,
    withPrivateFile,
} from "./d1-cli.ts";

interface AgentRow {
    token: string;
    agent_id: string;
    label: string;
    created_at: string;
}

const cliArgs = process.argv.slice(2);
const cliCmd = cliArgs[0];
const target = cliArgs.includes("--local") ? "--local" : "--remote";

function help(): void {
    console.log(`
Usage:
  list                              List all agent tokens
  create <agent-id> [--label <n>]   Create a new token
  revoke <token>                    Revoke/delete a token

Options:
  --local    Operate on the local D1 database (wrangler dev)
`);
}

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
    const token = randomBytes(24).toString("hex");
    console.log(`Registering token for agent "${agentId}"...`);
    const createdAt = new Date().toISOString();
    const values = [token, agentId, label, createdAt];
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
    const [row] = await query<{ created_at: string }>(
        `SELECT created_at FROM agents WHERE agent_id = ${sqlLiteral(agentId)}`
    );
    if (row?.created_at !== createdAt) {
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
        switch (cliCmd) {
            case "list":
                await listTokens();
                break;
            case "create": {
                const agentId = cliArgs[1];
                if (!agentId || agentId.startsWith("--")) {
                    console.error("Error: agent-id is required");
                    help();
                    process.exit(1);
                }
                const labelIdx = cliArgs.indexOf("--label");
                const label =
                    labelIdx !== -1 && cliArgs[labelIdx + 1]
                        ? cliArgs[labelIdx + 1]!
                        : agentId;
                await createToken(agentId, label);
                break;
            }
            case "revoke": {
                const token = cliArgs[1];
                if (!token || token.startsWith("--")) {
                    console.error("Error: token is required");
                    help();
                    process.exit(1);
                }
                await revokeToken(token);
                break;
            }
            default:
                help();
                process.exit(1);
        }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Error: ${msg}`);
        process.exit(1);
    }
}

void main();
