// A talk whose members' trade ended while it went on is told to say goodbye two lines later (plan 2026-12-25-vg1-talk T3).
import type { TradeEnd } from "../relations/views.ts";
import { same, type Conversation } from "./state.ts";

/** Lines of the talk after the trade's end before she is told to say goodbye: room for thanks and an answer. */
const LINES_AFTER_END = 2;

export class TradeEndNotes {
  /** The talk's line count when a member's trade was first seen over; gone once it no longer is. */
  private readonly linesAtEnd = new WeakMap<Conversation, number>();

  constructor(
    private readonly self: string,
    private readonly tradeOver: (partner: string, sinceWallMs: number) => TradeEnd | null,
    private readonly tradeOn: (name: string) => boolean,
  ) {}

  /**
   * Looks whether a member's trade is over since the talk began and no other member has something open with her (a goodbye
   * ends the talk for all), noting when; non-null once {@link LINES_AFTER_END} lines have passed since. `paid` only in a
   * talk of two: "both paid" names no one.
   */
  goodbyeDue(c: Conversation): { readonly paid: boolean } | null {
    const others = c.members.filter((name) => !same(name, this.self));
    const ends = others.map((name) => this.tradeOver(name, c.startedWall)).filter((end) => end !== null);
    if (ends.length === 0 || others.some((name) => this.tradeOn(name))) {
      this.linesAtEnd.delete(c);
      return null;
    }
    const at = this.linesAtEnd.get(c) ?? c.lines;
    this.linesAtEnd.set(c, at);
    return c.lines - at >= LINES_AFTER_END ? { paid: others.length === 1 && ends[0] === "paid" } : null;
  }
}
