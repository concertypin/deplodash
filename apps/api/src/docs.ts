/**
 * @fileoverview
 * The API reference at /docs.
 *
 * It shares its origin with the dashboard, so whatever runs on it could act as
 * the signed-in user and read their tokens. See "API reference page" in
 * `SECURITY_NOTE.md` before changing the script or the policy.
 */

import { Scalar } from "@scalar/hono-api-reference";
import type { MiddlewareHandler } from "hono";
import { randomBytes } from "@/crypto";
import type { HonoEnv } from "@/types";

export const OPENAPI_PATH = "/openapi.json";

const SCRIPT_URL =
    "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.89.0/dist/browser/standalone.js";
/** SHA-384 of the file in the npm package. Audit the new version, then change both. */
const SCRIPT_INTEGRITY =
    "sha384-xe2T/vWpnA8/GyHv6E94/qAF/Ajwj9UzVI2Q5fRon0voFzu5RRIIc+3+XDsFp5zB";

type DocsEnv = HonoEnv & { Variables: { docsNonce: string } };

/** Adds what `Scalar` has no option for: SRI and the response's policy. */
export const docsProtection: MiddlewareHandler<DocsEnv> = async (c, next) => {
    const nonce = randomBytes(16);
    c.set("docsNonce", nonce);
    await next();

    const specUrl = new URL(OPENAPI_PATH, c.req.url).href;
    c.header(
        "Content-Security-Policy",
        [
            "default-src 'none'",
            `script-src 'nonce-${nonce}'`,
            "style-src 'unsafe-inline'",
            "img-src data:",
            "font-src data:",
            // Only the spec: not the dashboard's API, and no third party.
            `connect-src ${specUrl}`,
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors 'none'",
        ].join("; ")
    );
    c.res = new HTMLRewriter()
        .on("script[src]", {
            element(script) {
                script.setAttribute("integrity", SCRIPT_INTEGRITY);
                script.setAttribute("crossorigin", "anonymous");
            },
        })
        .transform(c.res);
};

export const docsPage = Scalar<DocsEnv>((c) => ({
    cdn: SCRIPT_URL,
    nonce: c.get("docsNonce"),
    pageTitle: "Deplodash API",
    url: OPENAPI_PATH,
    defaultHttpClient: { clientKey: "fetch", targetKey: "js" },
    defaultOpenAllTags: true,
    // Everything below sends data to Scalar or a third party, or sends
    // requests with the visitor's session.
    agent: { disabled: true },
    mcp: { disabled: true },
    hideClientButton: true,
    hideOpenInAiLinks: true,
    hideTestRequestButton: true,
    showDeveloperTools: "never",
    telemetry: false,
    withDefaultFonts: false,
}));
