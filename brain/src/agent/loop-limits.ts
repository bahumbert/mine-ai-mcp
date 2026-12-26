// The agent loop's poll pace, and how many chat lines it keeps as context (the start reads' retry pace: `start-reads.ts`).

/** How often the agent checks for new chat. */
export const DEFAULT_POLL_MS = 500;
/** Chat lines kept as conversational context. */
export const HISTORY_LINES = 12;
