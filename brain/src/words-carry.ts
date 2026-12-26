// Whom words reach at any distance: the one rule of the talks, the relations and the chat lines (wild trade, plan 2026-12-24).

/** Whether `name` is one of the other bots listed in `otherAgents` (any case); a player is never one. */
export function isListedAgent(otherAgents: { names(): readonly string[] }, name: string): boolean {
  return otherAgents.names().some((other) => other.toLowerCase() === name.toLowerCase());
}

/** What tells whether words reach a name at any distance. */
export interface TalkReach {
  /** Whether a name is another of our bots; absent: nobody is one. */
  readonly isAgent?: (name: string) => boolean;
  /** Whether the server limits how far talk carries (Localized Chat). */
  readonly localized?: boolean;
}

/**
 * Whether words reach `name` at any distance: one of our bots, on a server with no chat distance. A player, and every
 * bot with Localized Chat, is heard within the talk range only.
 */
export function wordsCarryAnyDistance(reach: TalkReach, name: string): boolean {
  return reach.localized !== true && reach.isAgent?.(name) === true;
}
