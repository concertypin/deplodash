import { router } from "@/route";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { logger } from "hono/logger";
import { openAPIRouteHandler } from "hono-openapi";
import { purgeExpired } from "@/db";
import { documentation } from "@/openapi";
import type { Env, HonoEnv } from "@/types";
import type { AppType } from "@/route";

export type { AppType };
/**
 * @fileoverview
 * Main entry point — mounts logger, all routes, and the OpenAPI document.
 */

const OPENAPI_PATH = "/openapi.json";
/**
 * `docs/index.html`, on GitHub Pages. It runs a third-party script, which on
 * this origin could use the visitor's session.
 */
const DOCS_URL = "https://concertypin.github.io/deplodash/";

const apiPathPattern = /^\/api(?:\/|$)/i;
// Unknown well-known URIs (e.g. a relying party probing
// /.well-known/oauth-authorization-server) must not get the SPA's index.html
// with a 200.
const wellKnownPathPattern = /^\/\.well-known(?:\/|$)/i;

const app = new Hono<HonoEnv>().use("*", logger());

// ── OpenAPI documentation ─────────────────────────────────────────────────
// Ahead of the router: its session middleware would otherwise also run here,
// and could refresh the session or set a cookie on a public page.

app.get(
    OPENAPI_PATH,
    // The API reference reads it from another origin.
    cors(),
    openAPIRouteHandler(app, {
        documentation,
        // Otherwise /.well-known/jwks.json counts as a static file.
        excludeStaticFile: false,
        exclude: [OPENAPI_PATH, "/docs"],
    })
);
app.get("/docs", (c) => c.redirect(DOCS_URL));

app.route("/", router);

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
