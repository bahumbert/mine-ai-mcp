/** How many conversations this brain holds at once, which openings its bots have made on purpose, and what is remembered of a talk the model did not sum up. */
import type { ChatLine } from "../mind.ts";
import { saidText } from "../said-text.ts";

/** The most of a member's last line the fallback gist quotes. */
const FALLBACK_GIST_CHARS = 100;

/**
 * Conversations this brain's characters have opened and still hold; at most `max` at a time (`--max-conversations`).
 * It also holds the brain's register of deliberate openings (`noteOpening`), read by every bot of the brain.
 */
export class ConversationBudget {
  private taken = 0;
  private seq = 0;
  /** The sequence number of the latest opening each (sender, recipient) pair noted, names lower case. */
  private readonly noted = new Map<string, number>();
  /** The goodbye each (sender, recipient) pair noted last, as the text the sender said; read once by `takeGoodbye`. */
  private readonly goodbyes = new Map<string, string>();
  constructor(readonly max: number) {}

  tryTake(): boolean {
    if (this.taken >= this.max) return false;
    this.taken += 1;
    return true;
  }

  give(): void {
    this.taken = Math.max(0, this.taken - 1);
  }

  get active(): number {
    return this.taken;
  }

  /** The last note's sequence number: 0 before any note. */
  get position(): number {
    return this.seq;
  }

  /** `from` deliberately opened a talk to each of `to`: the brain's bots see it, whatever their own records hold. */
  noteOpening(from: string, to: readonly string[]): void {
    this.seq += 1;
    for (const name of to) {
      this.noted.set(pairKey(from, name), this.seq);
      this.goodbyes.delete(pairKey(from, name));
    }
  }

  /** `from` said `text` as its goodbye to `to`: when `to` hears that same text from `from`, the talk ends unanswered (read by `takeGoodbye` on `to`'s side). */
  noteGoodbye(from: string, to: string, text: string): void {
    this.goodbyes.set(pairKey(from, to), text);
  }

  /** Drops the goodbye note of (`from`, `to`), if any. */
  forgetGoodbye(from: string, to: string): void {
    this.goodbyes.delete(pairKey(from, to));
  }

  /** True, and the note is removed, when the note of (`from`, `to`) holds exactly `text`; else false and the note stays. */
  takeGoodbye(from: string, to: string, text: string): boolean {
    const key = pairKey(from, to);
    if (this.goodbyes.get(key) !== text) return false;
    this.goodbyes.delete(key);
    return true;
  }

  /** Whether `from` noted an opening to `to` after sequence number `seq`. */
  notedSince(from: string, to: string, seq: number): boolean {
    return (this.noted.get(pairKey(from, to)) ?? 0) > seq;
  }
}

/** The register's key for a (sender, recipient) pair: lower-case names joined by a NUL, which no name holds. */
function pairKey(from: string, to: string): string {
  return `${from.toLowerCase()}\u0000${to.toLowerCase()}`;
}

/** What is remembered of a talk the model did not sum up: its topic, else the last line another member said, else who it was with. Never empty. */
export function fallbackGist(topic: string, othersLines: readonly ChatLine[], others: readonly string[]): string {
  if (topic !== "") return topic;
  const last = othersLines.at(-1);
  if (last !== undefined) return `${last.speaker}'s last line was: ${saidText(last.text, FALLBACK_GIST_CHARS)}`;
  return `with ${others.join(", ")}`;
}

/** The `--max-conversations` flag: a whole number of conversations at once (0 = never opens one), default 2. */
export function maxConversations(value: string | undefined): number {
  if (value === undefined) return 2;
  const count = Number(value);
  if (value.trim() === "" || !Number.isInteger(count) || count < 0) throw new Error(`[BAD_START_ARG] --max-conversations expects a whole number (0 or more), got ${value}`);
  return count;
}
