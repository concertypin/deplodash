// ─── Custom Errors ───────────────────────────────────────────────────────────

export class TokenExpiredError extends Error {
    constructor(msg?: string) {
        super(msg ?? "GitHub token expired or invalid");
        this.name = "TokenExpiredError";
    }
}

/**
 * Thrown when a caller attempts to revoke a consent they do not own.
 */
export class ConsentOwnershipError extends Error {
    constructor(msg?: string) {
        super(msg ?? "You can only revoke your own consents.");
        this.name = "ConsentOwnershipError";
    }
}

/**
 * Thrown when the agent a consent was meant for has been revoked meanwhile.
 */
export class AgentGoneError extends Error {
    constructor(msg?: string) {
        super(msg ?? "Agent not found");
        this.name = "AgentGoneError";
    }
}

/**
 * Thrown when registering an agent under an `agent_id` that is already taken.
 */
export class DuplicateAgentIdError extends Error {
    constructor(msg?: string) {
        super(msg ?? "Agent ID already exists");
        this.name = "DuplicateAgentIdError";
    }
}
