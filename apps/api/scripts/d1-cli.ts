/**
 * Shared helpers for operator scripts that talk to D1/KV through wrangler.
 */

import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const DATABASE = "deplodash";

/**
 * Quote a value as a SQL literal. `wrangler d1 execute` has no bound
 * parameters, so every value in a script's SQL must go through this.
 */
export function sqlLiteral(value: string | number | null): string {
    if (value === null) return "NULL";
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value)) {
            throw new Error(`Not a safe integer: ${value}`);
        }
        return String(value);
    }
    // Written to a file as UTF-8, an unpaired surrogate becomes another character.
    if (!value.isWellFormed()) {
        throw new Error("Unpaired surrogate in a SQL value");
    }
    // SQLite stops reading a statement at NUL.
    if (value.includes("\0")) throw new Error("NUL byte in a SQL value");
    return `'${value.replaceAll("'", "''")}'`;
}

/**
 * Run through Node directly: `pnpm wrangler` mixes its own warnings into
 * stdout, and `cmd /c` on Windows would reinterpret quotes in the SQL.
 */
const wranglerBin = join(
    dirname(createRequire(import.meta.url).resolve("wrangler/package.json")),
    "bin",
    "wrangler.js"
);

export function runWrangler(args: string[]): Promise<string> {
    return runNode([wranglerBin, ...args]);
}

/** Run Node with `args` and return its stdout. Exported for tests. */
export async function runNode(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        const proc = spawn(process.execPath, args, {
            stdio: ["ignore", "pipe", "pipe"],
            // Its log files would collect every user's tokens.
            env: { ...process.env, WRANGLER_WRITE_LOGS: "false" },
        });
        let out = "";
        let err = "";
        // Decode as a stream: a character can be split across two chunks.
        proc.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
        proc.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
        proc.on("close", (code) => {
            if (code === 0) resolve(out);
            // With --json, wrangler reports errors on stdout, warnings on stderr.
            else {
                const output = [err.trim(), out.trim()].filter(Boolean);
                reject(new Error(output.join("\n") || `exit code ${code}`));
            }
        });
        proc.on("error", reject);
    });
}

/**
 * Write `content` to a private temporary file for the duration of `use`.
 * Keeps tokens out of the process list, where arguments are visible.
 */
export async function withPrivateFile<T>(
    name: string,
    content: string,
    use: (path: string) => Promise<T>
): Promise<T> {
    // mkdtemp creates the directory with mode 0700
    const dir = await mkdtemp(join(tmpdir(), "deplodash-"));
    // `finally` does not run when a signal ends the process.
    const abort = (): never => {
        rmSync(dir, { recursive: true, force: true });
        process.exit(1);
    };
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const signal of signals) process.once(signal, abort);
    try {
        const path = join(dir, name);
        await writeFile(path, content, { mode: 0o600 });
        return await use(path);
    } finally {
        await rm(dir, { recursive: true, force: true });
        for (const signal of signals) process.off(signal, abort);
    }
}
