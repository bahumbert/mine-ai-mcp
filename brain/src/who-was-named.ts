// Whom each player's lines named last, so a line naming nobody is shown to the models as following the one that did.
import { monotonicNow } from "./monotonic-clock.ts";
import type { PlayerMessage } from "./runtime-client.ts";

/** How long after a line naming a character a line naming nobody is still shown as following it. */
const TALKED_TO_MS = 60_000;

/** The words of a line, lower case: a name is a word of it, never a part of one ("Tomato" is not "Tom"). */
function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}_]+/u);
}

/**
 * Whether a public, not addressed line names only other characters (not `own`): `others` are the agent's fellow
 * characters, `own` the agent. The line's speaker is never one of its own namings. Reads names as words only.
 */
export function namesOnlyOthers(message: PlayerMessage, own: string, others: readonly string[]): boolean {
  if (message.channel === "whisper" || message.addressed) return false;
  const words = wordsOf(message.message);
  const speaker = message.username.toLowerCase();
  if (words.includes(own.toLowerCase())) return false;
  return others.some((name) => name.toLowerCase() !== speaker && words.includes(name.toLowerCase()));
}

/**
 * Whether a line is spoken to other characters, not to `own`: a line {@link namesOnlyOthers} takes, or a public, not
 * addressed line naming nobody that follows its speaker's last line to another character (within 60 s). Each pushed
 * line is noted, so the naming lines are remembered for the lines after them. `now` is the monotonic clock.
 */
export function spokenToOthers(own: string, others: () => readonly string[], now: () => number = monotonicNow): (message: PlayerMessage) => boolean {
  const who = new WhoWasNamed(own, others);
  return (message) => {
    const followsOther = who.note(message, now()) !== undefined;
    if (namesOnlyOthers(message, own, others())) return true;
    return message.channel !== "whisper" && !message.addressed && followsOther;
  };
}

/**
 * The inbox's supersede test for one agent: a line spoken to another character does not supersede this one's pending
 * reply (plan 2026-12-20-ranching-r1-fixes, R1).
 */
export function supersedesFor(own: string, others: () => readonly string[]): (message: PlayerMessage) => boolean {
  const spokenToOther = spokenToOthers(own, others);
  return (message) => !spokenToOther(message);
}

/** The character a player was lately talking to, as the chat tier gets it (`ChatInput.talkedTo`). */
export interface TalkedTo {
  readonly name: string;
  readonly secondsAgo: number;
}

/**
 * Remembers which character (this one or another agent) each speaker's line named; for a line naming none, who its
 * speaker named last when that was within {@link TALKED_TO_MS} (live 2026-10-11: "thanks, no rush" after a line to Vex
 * was answered by Ayla too). Names as words only, never what the line says.
 */
export class WhoWasNamed {
  /** Per speaker (lower case), the latest character a line of theirs named, and when. */
  private readonly lastNamed = new Map<string, { readonly name: string; readonly at: number }>();

  /** `otherAgents`: asked on every line, as the agent's own list is (a bot started from game chat joins it). */
  constructor(
    private readonly own: string,
    private readonly otherAgents: () => readonly string[],
  ) {}

  /** `at`: when the message was heard, on the monotonic clock. Returns who the speaker was lately talking to when this line names nobody. */
  note(message: PlayerMessage, at: number): TalkedTo | undefined {
    const { named, talkedTo } = this.read(message, at);
    if (named !== undefined) this.lastNamed.set(message.username.toLowerCase(), { name: named, at });
    return talkedTo;
  }

  /** What {@link note} would return for the line, recording nothing: the stop word asks it before the line is noted in `handle`. */
  peek(message: PlayerMessage, at: number): TalkedTo | undefined {
    return this.read(message, at).talkedTo;
  }

  /**
   * Whether, of lines the chat tier has not read yet (oldest first), the newest one naming a character names another
   * one and not this one: the speaker was talking to someone else. Records nothing.
   */
  lastNamedIsOther(lines: readonly PlayerMessage[]): boolean {
    const named = lines.map((line) => this.charactersNamed(line)).findLast((characters) => characters.length > 0);
    return named !== undefined && !named.some((name) => name.toLowerCase() === this.own.toLowerCase());
  }

  /** The characters (this one and the other agents) the line names as words, not its speaker. */
  private charactersNamed(message: PlayerMessage): string[] {
    const speaker = message.username.toLowerCase();
    const words = wordsOf(message.message);
    return [this.own, ...this.otherAgents()].filter((name) => name.toLowerCase() !== speaker && words.includes(name.toLowerCase()));
  }

  /** The character the line names first (to be recorded), or who its speaker was lately talking to when it names nobody. */
  private read(message: PlayerMessage, at: number): { readonly named?: string; readonly talkedTo?: TalkedTo } {
    const speaker = message.username.toLowerCase();
    const named = this.charactersNamed(message);
    if (this.otherAgents().some((name) => name.toLowerCase() === speaker)) return {};
    if (named.length > 0) return { named: named[0]! };
    const last = this.lastNamed.get(speaker);
    return last !== undefined && last.name.toLowerCase() !== this.own.toLowerCase() && at - last.at <= TALKED_TO_MS ? { talkedTo: { name: last.name, secondsAgo: Math.round((at - last.at) / 1_000) } } : {};
  }
}
