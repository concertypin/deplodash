import { expect, it } from "vitest";
import app from "@/index";
import { makeBaseEnv } from "@tests/helpers";

// /docs shares its origin with the dashboard, so its scripts can act as the
// signed-in user. An unpinned URL would run whatever is published next.
it("GET /docs only loads scripts pinned to an exact version", async () => {
    const res = await app.request(
        "http://localhost/docs",
        undefined,
        makeBaseEnv()
    );
    const scripts = [
        ...(await res.text()).matchAll(/<script[^>]*\ssrc="([^"]+)"/g),
    ];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, src] of scripts) {
        expect(src).toMatch(/@\d+\.\d+\.\d+(\/|$)/);
    }
});
