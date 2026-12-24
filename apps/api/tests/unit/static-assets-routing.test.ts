import { describe, expect, it } from "vitest";
import * as z from "zod";
import app from "@/index";
import workerConfigText from "@root/apps/api/wrangler.jsonc?raw";

const workerConfigSchema = z.object({
    assets: z.looseObject({
        directory: z.literal("../web/dist"),
        binding: z.literal("ASSETS"),
        not_found_handling: z.literal("single-page-application"),
        // `!` exceptions are not supported by `runsWorker` below.
        run_worker_first: z.array(z.string().startsWith("/")),
    }),
});

const { run_worker_first: patterns } = workerConfigSchema.parse(
    JSON.parse(workerConfigText)
).assets;

/** Whether Cloudflare hands `path` to the Worker (`*` only ever ends a pattern). */
function runsWorker(path: string): boolean {
    return patterns.some((pattern) =>
        pattern.endsWith("*")
            ? path.startsWith(pattern.slice(0, -1))
            : path === pattern
    );
}

describe("Cloudflare static asset routing", () => {
    // Any other path gets the SPA's index.html without running the Worker, so
    // a route missing from `run_worker_first` would silently stop working.
    it("runs the Worker for every route it defines", () => {
        const paths = new Set(
            app.routes.map(({ path }) => path).filter((path) => path !== "/*")
        );
        expect(paths).toContain("/callback");
        expect([...paths].filter((path) => !runsWorker(path))).toEqual([]);
    });

    // Not routes, but they must get the Worker's 404 instead of the SPA.
    it.each(["/api", "/api/unknown", "/.well-known", "/.well-known/unknown"])(
        "runs the Worker for %s",
        (path) => {
            expect(runsWorker(path)).toBe(true);
        }
    );

    it.each([
        "/",
        "/auth/consent",
        "/auth/oidc-consent",
        "/assets/index-123.js",
        "/vite.svg",
    ])("serves %s without running the Worker", (path) => {
        expect(runsWorker(path)).toBe(false);
    });
});
