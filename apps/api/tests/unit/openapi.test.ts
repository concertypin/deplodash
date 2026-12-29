import { env } from "cloudflare:workers";
import {
    afterEach,
    beforeAll,
    beforeEach,
    describe,
    expect,
    it,
    vi,
} from "vitest";
import * as z from "zod";
import app from "@/index";
import {
    clearDb,
    insertAgent,
    jsonResponse,
    makeBaseEnv,
} from "@tests/helpers";

const responseSchema = z.looseObject({
    description: z.string().min(1),
    content: z
        .record(z.string(), z.object({ schema: z.record(z.string(), z.any()) }))
        .optional(),
});
const operationSchema = z.looseObject({
    summary: z.string().min(1),
    tags: z.array(z.string()).length(1),
    security: z.array(z.record(z.string(), z.array(z.string()))),
    responses: z.record(z.string(), responseSchema),
});
const specSchema = z.looseObject({
    openapi: z.string(),
    paths: z.record(z.string(), z.record(z.string(), operationSchema)),
    components: z.looseObject({
        securitySchemes: z.record(z.string(), z.unknown()),
    }),
    tags: z.array(z.looseObject({ name: z.string() })),
});

let spec: z.infer<typeof specSchema>;
beforeAll(async () => {
    const res = await app.request("/openapi.json", {}, makeBaseEnv());
    spec = specSchema.parse(await res.json());
});

describe("/openapi.json", () => {
    // `query` operations only exist since OpenAPI 3.2.
    it("is OpenAPI 3.2", () => {
        expect(spec.openapi).toMatch(/^3\.2\./);
    });

    it("documents exactly the routes the Worker serves", () => {
        const undocumented = new Set(["GET /docs", "GET /openapi.json"]);
        const routes = new Set(
            app.routes
                // `ALL` entries are middleware.
                .filter(({ method }) => method !== "ALL")
                .map(({ method, path }) => `${method} ${path}`)
                .filter((route) => !undocumented.has(route))
        );
        const documented = Object.entries(spec.paths).flatMap(([path, item]) =>
            Object.keys(item).map((method) => `${method.toUpperCase()} ${path}`)
        );
        expect(documented).toContain("QUERY /api/wait");
        expect(new Set(documented)).toEqual(routes);
    });

    it("only refers to security schemes and tags it defines", () => {
        const schemes = Object.keys(spec.components.securitySchemes);
        const tags = spec.tags.map(({ name }) => name);
        for (const item of Object.values(spec.paths)) {
            for (const operation of Object.values(item)) {
                expect(tags).toEqual(expect.arrayContaining(operation.tags));
                expect(schemes).toEqual(
                    expect.arrayContaining(
                        operation.security.flatMap((s) => Object.keys(s))
                    )
                );
            }
        }
    });

    // The route's middleware decides who gets in, so the documented scheme
    // can silently become wrong.
    it("marks as public exactly the routes that let anyone in", async () => {
        const publicRoutes = Object.entries(spec.paths).flatMap(
            ([path, item]) =>
                Object.entries(item)
                    .filter(([, { security }]) => security.length === 0)
                    .map(([method]) => `${method} ${path}`)
        );
        const open: string[] = [];
        for (const [path, item] of Object.entries(spec.paths)) {
            for (const method of Object.keys(item)) {
                const res = await app.request(
                    path,
                    { method: method.toUpperCase() },
                    makeBaseEnv()
                );
                if (res.status !== 401) open.push(`${method} ${path}`);
            }
        }
        expect(open).toEqual(publicRoutes);
    });
});

// Failures come from middleware, the validator, GitHub and the handlers, so
// they are what the documentation gets wrong.
describe("documented failures", () => {
    type Bindings = ReturnType<typeof makeBaseEnv>;
    type Case = [
        label: string,
        route: string,
        status: number,
        body?: string | null,
        overrides?: Partial<Bindings>,
    ];

    const user = {
        id: 1,
        login: "alice",
        avatar_url: "https://a/",
        name: null,
    };
    const audience =
        "https://iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/pool/providers/provider";
    const oidcEnv = {
        OIDC_ISSUER: "https://deplodash.euroka.moe",
        OIDC_SIGNING_KEY: "not a key",
    };
    const limited = {
        TOKEN_RATE_LIMITER: {
            limit: () => Promise.resolve({ success: false }),
        },
    };
    const mockFetch = vi.fn<typeof fetch>();

    beforeEach(async () => {
        await clearDb(env.DB);
        // Owned by the user, but predates OIDC: no uid.
        await insertAgent(env.DB, {
            token: "agent-token",
            agent_id: "bot",
            created_by: user.login,
            created_by_id: user.id,
        });
        mockFetch.mockImplementation(() => Promise.resolve(jsonResponse(user)));
        vi.stubGlobal("fetch", mockFetch);
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    /** Send the request; says how the response differs from the spec, if at all. */
    async function mismatch(
        route: string,
        status: number,
        init: RequestInit = {},
        overrides: Partial<Bindings> = {}
    ): Promise<string | null> {
        const [method = "", path = ""] = route.split(" ");
        const res = await app.request(
            path,
            {
                headers: {
                    "Content-Type": "application/json",
                    Authorization: "Bearer agent-token",
                },
                ...init,
                method,
            },
            makeBaseEnv({
                DB: env.DB,
                GITHUB_TOKEN: "user-token",
                ...overrides,
            })
        );
        if (res.status !== status) return `status ${res.status}`;
        const { pathname } = new URL(path, "http://localhost");
        const documented =
            spec.paths[pathname]?.[method.toLowerCase()]?.responses[status];
        if (!documented) return `${status} is not documented`;

        const type = res.headers.get("Content-Type")?.split(";")[0];
        if (!type) return null;
        const schema = documented.content?.[type]?.schema;
        if (!schema) return `${type} is not documented for ${status}`;
        const body: unknown =
            type === "application/json" ? await res.json() : await res.text();
        const { error } = z.fromJSONSchema(schema).safeParse(body);
        return error ? z.prettifyError(error) : null;
    }

    const repo = '{"repo":"alice/repo"}';
    const consent = '{"repo":"alice/repo","agent_id":"bot","scopes":"admin"}';
    const uid = "A".repeat(22);
    const oidcConsent = JSON.stringify({ agent_uid: uid, audience });
    const huge = `"${"x".repeat(60 * 1024)}"`;

    it.each<Case>([
        ["cut-off JSON", "POST /api/token", 400, "{"],
        ["no repo", "POST /api/token", 400, "{}"],
        [
            "unsupported scope",
            "POST /api/token",
            400,
            '{"repo":"alice/repo","scopes":["nope"]}',
        ],
        ["huge body", "POST /api/token", 413, huge],
        ["rate limit", "POST /api/token", 429, repo, limited],
        ["no GitHub App", "POST /api/token", 500, repo, { GITHUB_APP_ID: "" }],
        ["cut-off JSON", "QUERY /api/wait", 400, "{"],
        ["huge body", "QUERY /api/wait", 413, huge],
        ["rate limit", "QUERY /api/wait", 429, repo, limited],
        [
            "no issuer",
            "POST /api/oidc/token",
            503,
            `{"audience":"${audience}"}`,
        ],
        [
            "unsupported audience",
            "POST /api/oidc/token",
            400,
            '{"audience":"https://example.com"}',
            oidcEnv,
        ],
        ["no audience", "POST /api/oidc/token", 400, "{}", oidcEnv],
        [
            "agent without a uid",
            "POST /api/oidc/token",
            409,
            `{"audience":"${audience}"}`,
            oidcEnv,
        ],
        [
            "agent without a uid",
            "QUERY /api/oidc/wait",
            409,
            `{"audience":"${audience}"}`,
        ],
        ["huge body", "QUERY /api/oidc/wait", 413, huge],
        [
            "no scopes",
            "POST /api/consent",
            400,
            '{"repo":"alice/repo","agent_id":"bot"}',
        ],
        ["bad repo", "POST /api/consent", 400, '{"repo":"x","agent_id":"bot"}'],
        [
            "revoked agent",
            "POST /api/consent",
            404,
            '{"repo":"alice/repo","agent_id":"gone","scopes":"contents:read"}',
        ],
        [
            "link for another agent",
            "POST /api/consent",
            409,
            `{"repo":"alice/repo","agent_id":"bot","agent_uid":"${uid}","scopes":"contents:read"}`,
        ],
        ["rate limit", "POST /api/consent", 429, consent, limited],
        ["no scopes", "POST /api/consent/revoke", 400, repo],
        ["unknown agent", "POST /api/consent/oidc", 403, oidcConsent],
        ["rate limit", "POST /api/consent/oidc", 429, oidcConsent, limited],
        [
            "unsupported audience",
            "POST /api/consent/oidc/revoke",
            400,
            `{"agent_uid":"${uid}","audience":"x"}`,
        ],
        ["bad uid", "GET /api/consent/oidc/agent?agent_uid=x", 400],
        ["unknown uid", `GET /api/consent/oidc/agent?agent_uid=${uid}`, 403],
        [
            "name taken",
            "POST /api/user/agent/create",
            409,
            '{"agent_id":"bot"}',
        ],
        ["empty name", "POST /api/user/agent/create", 400, '{"agent_id":""}'],
        ["unknown token", "POST /api/user/agent/revoke", 403, '{"token":"x"}'],
        ["open redirect", "GET /auth/github?next=https://evil.example", 400],
        ["rate limit", "GET /auth/github", 429, null, limited],
        ["no code", "GET /callback", 400],
        ["forged state", "GET /callback?code=x&state=x", 400],
        ["rate limit", "GET /callback", 429, null, limited],
        ["no issuer", "GET /.well-known/openid-configuration", 404],
        ["no issuer", "GET /.well-known/jwks.json", 404],
        [
            "broken key",
            "GET /.well-known/openid-configuration",
            503,
            null,
            oidcEnv,
        ],
        ["broken key", "GET /.well-known/jwks.json", 503, null, oidcEnv],
    ])(
        "%s: %s sends the documented %i",
        async (_l, route, status, body = null, o) => {
            expect(await mismatch(route, status, { body }, o)).toBeNull();
        }
    );

    it.each<[route: string, status: number, body?: string | null]>([
        ["GET /api/user/me", 500],
        ["GET /api/user/consents", 500],
        ["GET /api/user/oidc-consents", 500],
        ["GET /api/user/agent/list", 500],
        ["POST /api/user/agent/create", 500, '{"agent_id":"new"}'],
        ["POST /api/user/agent/revoke", 500, '{"token":"agent-token"}'],
        ["POST /api/consent", 401, consent],
        ["POST /api/consent/oidc", 401, oidcConsent],
        [`GET /api/consent/oidc/agent?agent_uid=${uid}`, 401],
    ])(
        "GitHub unreachable: %s sends the documented %i",
        async (route, status, body = null) => {
            mockFetch.mockRejectedValue(new Error("network down"));
            expect(await mismatch(route, status, { body })).toBeNull();
        }
    );

    it.each<[route: string, body: string]>([
        ["POST /api/consent", consent],
        [
            "POST /api/consent/revoke",
            '{"repo":"alice/repo","scopes":"contents:read"}',
        ],
        ["POST /api/consent/oidc", oidcConsent],
        ["POST /api/consent/oidc/revoke", oidcConsent],
    ])("cross-origin: %s sends the documented 403", async (route, body) => {
        const headers = {
            "Content-Type": "application/json",
            Origin: "https://evil.example",
        };
        expect(await mismatch(route, 403, { headers, body })).toBeNull();
    });

    it("documents that an agent without a uid has no OIDC subject", async () => {
        expect(await mismatch("GET /api/user/agent/list", 200)).toBeNull();
    });
});
