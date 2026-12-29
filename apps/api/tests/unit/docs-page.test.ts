import { expect, it } from "vitest";
import app from "@/index";
import { encryptWith, getOrInitKey } from "@/crypto";
import { COOKIE_NAME } from "@/middleware";
import { makeBaseEnv } from "@tests/helpers";

// The API reference is on another origin and reads the spec from there.
it("lets other origins read the spec, but not the API", async () => {
    const init = { headers: { Origin: "https://other.example" } };
    const allowed = async (path: string) =>
        (await app.request(path, init, makeBaseEnv())).headers.get(
            "Access-Control-Allow-Origin"
        );

    expect(await allowed("/openapi.json")).toBe("*");
    expect(await allowed("/api/user/token")).toBeNull();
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
        expect(res.ok || res.status === 302).toBe(true);
        expect(res.headers.has("Set-Cookie")).toBe(false);

        const dashboard = await app.request("/api/user/token", init, env);
        expect(dashboard.headers.has("Set-Cookie")).toBe(true);
    }
);
