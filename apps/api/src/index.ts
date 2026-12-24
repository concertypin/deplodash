import { router } from "@/route";
import { Scalar } from "@scalar/hono-api-reference";
import { Hono } from "hono";
import { logger } from "hono/logger";
import { openAPIRouteHandler } from "hono-openapi";
import { purgeExpired } from "@/db";
import type { Env, HonoEnv } from "@/types";
import type { AppType } from "@/route";

export type { AppType };
/**
 * @fileoverview
 * Main entry point — mounts logger, all routes, and OpenAPI/Scalar docs.
 */

const apiPathPattern = /^\/api(?:\/|$)/i;
// Unknown well-known URIs (e.g. a relying party probing
// /.well-known/oauth-authorization-server) must not get the SPA's index.html
// with a 200.
const wellKnownPathPattern = /^\/\.well-known(?:\/|$)/i;

const app = new Hono<HonoEnv>().use("*", logger()).route("/", router);

// ── OpenAPI documentation ─────────────────────────────────────────────────

app.get(
    "/openapi.json",
    openAPIRouteHandler(app, {
        documentation: {
            info: {
                title: "Deplodash API",
                version: "1.0.0",
                description:
                    "Deplodash — GitHub App Token Service. Issue scoped installation tokens for AI agents.",
            },
            servers: [],
        },
    })
);
app.get(
    "/docs",
    Scalar({
        // Pinned: this script runs on the dashboard's origin, so whatever a new
        // release contains could act as the signed-in user.
        cdn: "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.89.0",
        defaultHttpClient: {
            clientKey: "fetch",
            targetKey: "js",
        },
        url: "/openapi.json",
    })
);

app.notFound((c) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
        return c.text("Not Found", 404);
    }

    const pathname = c.req.path;
    if (apiPathPattern.test(pathname) || wellKnownPathPattern.test(pathname)) {
        return c.text("Not Found", 404);
    }

    // Non-API GET/HEAD requests may be static assets or SPA routes.
    // Let the ASSETS binding serve files and apply SPA fallback handling.
    const assets = c.env.ASSETS;
    if (!assets) return c.text("Static assets binding unavailable", 500);
    return assets.fetch(c.req.raw);
});

const scheduled: ExportedHandlerScheduledHandler<Env> = async (_event, env) => {
    await purgeExpired(env.DB);
};

export default Object.assign(app, { scheduled });
