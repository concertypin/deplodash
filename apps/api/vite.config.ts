/// <reference types="vitest/config" />
import {
    cloudflareTest,
    readD1Migrations,
} from "@cloudflare/vitest-pool-workers";
import { cloudflare } from "@cloudflare/vite-plugin";
import { type UserConfig, defineConfig } from "vite";
import { fileURLToPath } from "node:url";

type Config = Required<UserConfig>;

const isVitest = typeof process.env.VITEST !== "undefined";

const ignoredDir = [
    "node_modules",
    "dist",
    "coverage",
    ".wrangler",
    ".git",
    "dist-ts",
].map((dir) => `**/${dir}/**`);

const resolve: Config["resolve"] = {
    alias: {
        "@": fileURLToPath(new URL("src", import.meta.url)),
        "@tests": fileURLToPath(new URL("tests", import.meta.url)),
        "@root": fileURLToPath(new URL("../..", import.meta.url)),
    },
    external: [],
};

const testConfig: Config["test"] = {
    coverage: {
        enabled: true,
        include: ["src/**/*.ts", "src/**/*.tsx"],
        provider: "istanbul",
        reportOnFailure: true,
        reporter: ["text", "json-summary", "html"],
    },
    environment: "node",
    exclude: ignoredDir,
    globals: true,
    include: ["tests/**/*.test.ts", "tests/**/*.test.tsx"],
    setupFiles: ["./tests/setup.ts"],
    silent: "passed-only",
    env: { VITEST: "true" },
};

const buildConfig: Config["build"] = {
    lib: {
        entry: fileURLToPath(new URL("src/index.ts", import.meta.url)),
        formats: ["es"],
        fileName: "index",
    },
    outDir: "dist",
    sourcemap: true,
    rolldownOptions: {
        output: { codeSplitting: false },
    },
};

export default defineConfig(() => {
    const cloudflarePlugin = isVitest
        ? cloudflareTest(async () => ({
              wrangler: { configPath: "./wrangler.jsonc" },
              miniflare: {
                  bindings: {
                      // Applied to env.DB by tests/setup.ts
                      TEST_MIGRATIONS: await readD1Migrations(
                          fileURLToPath(new URL("migrations", import.meta.url))
                      ),
                  },
              },
          }))
        : cloudflare();
    return {
        plugins: [cloudflarePlugin],
        server: {
            watch: { ignored: ignoredDir },
        },
        build: buildConfig,
        clearScreen: false,
        oxc: {
            jsx: {
                importSource: "hono/jsx",
                runtime: "automatic",
            },
        },
        resolve,
        test: testConfig,
    } satisfies UserConfig;
});
