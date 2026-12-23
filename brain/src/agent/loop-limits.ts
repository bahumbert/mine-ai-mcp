// The agent loop's poll and retry pace, and how many chat lines it keeps as context.

/** How often the agent checks for new chat. */
export const DEFAULT_POLL_MS = 500;
export const STARTUP_RETRY_MS = 10_000;
/** Chat lines kept as conversational context. */
export const HISTORY_LINES = 12;
