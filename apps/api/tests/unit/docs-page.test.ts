import { beforeAll, describe, expect, it } from "vitest";
import app from "@/index";
import { encryptWith, getOrInitKey } from "@/crypto";
import { COOKIE_NAME } from "@/middleware";
import { makeBaseEnv } from "@tests/helpers";

// /docs shares its origin with the dashboard, so its scripts can act as the
// signed-in user. See "API reference page" in SECURITY_NOTE.md.
describe("GET /docs", () => {
    let html: string;
    let policy: Map<string, string>;

    beforeAll(async () => {
        const res = await app.request(
            "http://localhost/docs",
            undefined,
            makeBaseEnv()
        );
        html = await res.text();
        policy = new Map(
            (res.headers.get("Content-Security-Policy") ?? "")
                .split("; ")
                .map((directive) => {
                    const [name = "", ...values] = directive.split(" ");
                    return [name, values.join(" ")];
                })
        );
    });

    it("only loads scripts pinned to an exact version and content", () => {
        const scripts = [
            ...html.matchAll(/<script[^>]*\ssrc="([^"]+)"[^>]*>/g),
        ];
        expect(scripts.length).toBeGreaterThan(0);
        for (const [tag, src] of scripts) {
            expect(src).toMatch(/@\d+\.\d+\.\d+\//);
            // The browser refuses the file when its content changed.
            expect(tag).toMatch(/\sintegrity="sha384-[A-Za-z0-9+/]{64}"/);
            // Without CORS the browser cannot check a cross-origin file.
            expect(tag).toContain('crossorigin="anonymous"');
        }
    });

    it("only runs its own scripts and only connects to the spec", () => {
        const nonce = /^'nonce-([\w-]+)'$/.exec(
            policy.get("script-src") ?? ""
        )?.[1];
        expect(nonce).toBeTruthy();
        for (const [tag] of html.matchAll(/<script[^>]*>/g)) {
            expect(tag).toContain(`nonce="${nonce}"`);
        }
        expect(policy.get("default-src")).toBe("'none'");
        expect(policy.get("connect-src")).toBe("http://localhost/openapi.json");
        expect(policy.get("frame-ancestors")).toBe("'none'");
    });
});

// The session middleware clears a session in an old format, so Set-Cookie
// would show that it ran.
it.each(["/docs", "/openapi.json"])(
    "GET %s does not touch the session",
    async (path) => {
        const env = makeBaseEnv();
        const key = await getOrInitKey(env.ENCRYPTION_SECRET);
        const oldSession = await encryptWith(key, "{}");
        const init = { headers: { Cookie: `${COOKIE_NAME}=${oldSession}` } };

        const res = await app.request(path, init, env);
        expect(res.status).toBe(200);
        expect(res.headers.has("Set-Cookie")).toBe(false);

        const dashboard = await app.request("/api/user/token", init, env);
        expect(dashboard.headers.has("Set-Cookie")).toBe(true);
    }
);
