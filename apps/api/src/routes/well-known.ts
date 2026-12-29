/**
 * Well-known routes — OIDC discovery document and JWKS.
 *
 * Public (no session): mounted ahead of the session middleware in
 * `route.ts`. They must be registered explicitly: `app.notFound` would
 * otherwise hand unknown GET paths to the SPA assets binding.
 */

import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import * as z from "zod";
import type { HonoEnv } from "@/types";
import {
    JWKS_PATH,
    OPENID_CONFIGURATION_PATH,
    SUPPORTED_CLAIMS,
    buildDiscoveryDocument,
    buildJwks,
    getIssuerConfig,
} from "@/oidc/issuer";
import type { PublishedJwk } from "@/oidc/jwk";
import {
    PUBLIC,
    TAGS,
    errorResponse,
    jsonResponse,
    textResponse,
} from "@/openapi";

const CACHE_CONTROL = "public, max-age=300";
const MISCONFIGURED = { error: "OIDC signing keys are misconfigured" };

const discoverySchema = z.object({
    issuer: z.string(),
    jwks_uri: z.string(),
    response_types_supported: z.array(z.string()),
    subject_types_supported: z.array(z.string()),
    scopes_supported: z.array(z.string()),
    id_token_signing_alg_values_supported: z.array(z.string()),
    claims_supported: z.array(z.enum(SUPPORTED_CLAIMS)),
}) satisfies z.ZodType<ReturnType<typeof buildDiscoveryDocument>>;

const jwksSchema = z.object({
    keys: z.array(
        z.object({
            kty: z.literal("RSA"),
            n: z.string(),
            e: z.string(),
            use: z.literal("sig"),
            alg: z.literal("RS256"),
            kid: z.string(),
        }) satisfies z.ZodType<PublishedJwk>
    ),
});

const unavailable = {
    404: textResponse("The OIDC issuer is not configured"),
    503: errorResponse("The signing keys are misconfigured"),
};

export const wellKnownRouter = new Hono<HonoEnv>()
    .get(
        OPENID_CONFIGURATION_PATH,
        describeRoute({
            summary: "OIDC discovery document",
            tags: [TAGS.oidc],
            security: PUBLIC,
            responses: {
                200: jsonResponse("The issuer's metadata", discoverySchema),
                ...unavailable,
            },
        }),
        async (c) => {
            const config = getIssuerConfig(c.env);
            if (!config) return c.text("Not Found", 404);
            try {
                // Build the JWKS here too (signing key and rotation keys), so a
                // WIF provider is never created against an issuer whose JWKS
                // cannot be served.
                await buildJwks(config, c.env.OIDC_ADDITIONAL_JWKS);
            } catch (err: unknown) {
                console.error("well-known: invalid OIDC signing key", err);
                return c.json(MISCONFIGURED, 503);
            }
            return c.json(buildDiscoveryDocument(config), 200, {
                "Cache-Control": CACHE_CONTROL,
            });
        }
    )
    .get(
        JWKS_PATH,
        describeRoute({
            summary: "Public keys that verify identity tokens",
            tags: [TAGS.oidc],
            security: PUBLIC,
            responses: {
                200: jsonResponse("JSON Web Key Set", jwksSchema),
                ...unavailable,
            },
        }),
        async (c) => {
            const config = getIssuerConfig(c.env);
            if (!config) return c.text("Not Found", 404);
            try {
                return c.json(
                    await buildJwks(config, c.env.OIDC_ADDITIONAL_JWKS),
                    200,
                    { "Cache-Control": CACHE_CONTROL }
                );
            } catch (err: unknown) {
                // Misconfigured key material: messages never contain key bytes.
                console.error("well-known: failed to build JWKS", err);
                return c.json(MISCONFIGURED, 503);
            }
        }
    );
