/**
 * @fileoverview
 * Shared building blocks for the OpenAPI documentation of the routes.
 */

import { resolver } from "hono-openapi";
import type { DescribeRouteOptions, GenerateSpecOptions } from "hono-openapi";
import * as z from "zod";
import { COOKIE_NAME } from "@/middleware";

type Responses = NonNullable<DescribeRouteOptions["responses"]>;
type ResponseObject = Responses[string];

/** Tags group the operations on the docs page. */
export const TAGS = {
    agent: "Agent tokens",
    oidc: "OIDC",
    consent: "Consent",
    user: "User",
    auth: "Login",
} as const;

export const documentation: GenerateSpecOptions["documentation"] = {
    info: {
        title: "Deplodash API",
        version: "1.0.0",
        description:
            "Deplodash — GitHub App Token Service. Issue scoped installation tokens for AI agents.",
    },
    servers: [],
    tags: [
        {
            name: TAGS.agent,
            description: "GitHub tokens for agents.",
        },
        {
            name: TAGS.oidc,
            description:
                "Identity tokens for Workload Identity Federation, and the issuer's public metadata.",
        },
        {
            name: TAGS.consent,
            description: "What a signed-in user allows their agents to do.",
        },
        {
            name: TAGS.user,
            description: "The signed-in user's profile, consents and agents.",
        },
        {
            name: TAGS.auth,
            description: "Browser redirects of the GitHub login.",
        },
    ],
    components: {
        securitySchemes: {
            agentToken: {
                type: "http",
                scheme: "bearer",
                description: "Agent token issued on the dashboard.",
            },
            session: {
                type: "apiKey",
                in: "cookie",
                name: COOKIE_NAME,
                description:
                    "Encrypted session cookie set by the GitHub login.",
            },
        },
    },
};

/** Values for `security` in `describeRoute`. Every route sets one. */
export const AGENT_TOKEN = [{ agentToken: [] }];
export const SESSION = [{ session: [] }];
export const PUBLIC: [] = [];

export const errorSchema = z.object({ error: z.string() });
export const okSchema = z.object({ status: z.literal("ok") });

/** What `validator` sends when the input does not match the schema. */
const validationErrorSchema = z.object({
    success: z.literal(false),
    /** Standard Schema issues. */
    error: z.array(z.looseObject({ message: z.string() })),
    /** The rejected input. */
    data: z.unknown(),
});

const textContent = { "text/plain": { schema: { type: "string" } } } as const;

export function jsonResponse(
    description: string,
    schema: z.ZodType
): ResponseObject {
    return {
        description,
        content: { "application/json": { schema: resolver(schema) } },
    };
}

export function errorResponse(description: string): ResponseObject {
    return jsonResponse(description, errorSchema);
}

export function textResponse(description: string): ResponseObject {
    return { description, content: textContent };
}

export function redirectResponse(description: string): ResponseObject {
    return {
        description,
        headers: {
            Location: {
                required: true,
                schema: { type: "string" },
            },
        },
    };
}

/**
 * 400 of a route with a `validator`: its own `{ error }` if it sends one, and
 * the validator's shape. Malformed JSON gets a plain-text message.
 */
export function badRequest(
    target: "json" | "query",
    { ownError }: { ownError: boolean }
): ResponseObject {
    return {
        description: "Bad request",
        content: {
            "application/json": {
                schema: resolver(
                    ownError
                        ? z.union([errorSchema, validationErrorSchema])
                        : validationErrorSchema
                ),
            },
            ...(target === "json" ? textContent : {}),
        },
    };
}

export const notAuthenticated: ResponseObject = errorResponse("Not signed in");
export const rateLimited: ResponseObject = errorResponse("Rate limited");
export const invalidAgentToken: ResponseObject = errorResponse(
    "Invalid or missing agent token"
);
export const bodyTooLarge: ResponseObject = textResponse(
    "Request body too large"
);
/** Hono's response when a handler throws, e.g. because GitHub is unreachable. */
export const unexpectedError: ResponseObject = textResponse("Unexpected error");
