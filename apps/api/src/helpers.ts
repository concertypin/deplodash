import type { RepositoryMode } from "@/types";

// Re-export hashScopes for backward compatibility (tests import from @/helpers).
export { hashScopes } from "@/github/scopes";

// ─── Pure Helpers ────────────────────────────────────────────────────────────

export function escapeHtml(s: string): string {
    return s
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

export function parseRepo(s: string): { owner: string; repo: string } | null {
    const m = s.trim().match(/^([\w.-]+)\/([\w.-]+)$/);
    return m ? { owner: m[1]!, repo: m[2]! } : null;
}

export function isSafeRedirect(url: string): boolean {
    return (
        url.startsWith("/") &&
        (url.length === 1 || (url[1] !== "/" && url[1] !== "\\"))
    );
}

/**
 * Normalize a repository identity for consent keys and waiter matching.
 * GitHub repository names are case-insensitive, so consent recorded as
 * "Owner/Repo" must be found by a later request for "owner/repo".
 */
export function normalizeRepo(repo: string): string {
    return repo.trim().toLowerCase();
}

/**
 * Build the consent page URL an agent forwards to the user, asking them to
 * approve `scopes` for `repo` under `agentId`.
 *
 * `agentUid` pins the agent: its name may pass to someone else before the
 * link is approved. Only agents that predate uids (or come from the CLI) have
 * none.
 */
export function buildConsentUrl(
    baseUrl: string,
    params: {
        repo: string;
        agentId: string;
        agentUid: string | undefined;
        scopes: string[];
        repoMode: RepositoryMode;
    }
): string {
    const origin = baseUrl.replace(/\/+$/, "");
    const uid = params.agentUid
        ? `&agent_uid=${encodeURIComponent(params.agentUid)}`
        : "";
    return (
        `${origin}/auth/consent?repo=${encodeURIComponent(params.repo)}` +
        `&agent_id=${encodeURIComponent(params.agentId)}${uid}` +
        `&scopes=${encodeURIComponent(params.scopes.join(","))}` +
        `&repo_mode=${encodeURIComponent(params.repoMode)}`
    );
}

/**
 * Build the OIDC consent page URL an agent forwards to its owner, asking
 * them to let the agent mint identity tokens for `audience`.
 */
export function buildOidcConsentUrl(
    baseUrl: string,
    params: { agentId: string; agentUid: string; audience: string }
): string {
    const origin = baseUrl.replace(/\/+$/, "");
    return (
        `${origin}/auth/oidc-consent?agent_id=${encodeURIComponent(params.agentId)}` +
        `&agent_uid=${encodeURIComponent(params.agentUid)}` +
        `&audience=${encodeURIComponent(params.audience)}`
    );
}
