// A talk whose members' trade ended while it went on is told to say goodbye two lines later (plan 2026-12-25-vg1-talk T3).
import { same, type Conversation } from "./state.ts";

/** Lines of the talk after the trade's end before she is told to say goodbye: room for thanks and an answer. */
const LINES_AFTER_END = 2;

export class TradeEndNotes {
  /** The talk's line count when a member's trade was first seen over; gone once it no longer is. */
  private readonly linesAtEnd = new WeakMap<Conversation, number>();

  constructor(
    private readonly self: string,
    private readonly tradeOver: (partner: string, sinceWallMs: number) => boolean,
    private readonly tradeOn: (name: string) => boolean,
  ) {}

  /**
   * Looks whether a member's trade is over since the talk began and no other member has something open with her (a goodbye
   * ends the talk for all), noting when; true once {@link LINES_AFTER_END} lines have passed since.
   */
  goodbyeDue(c: Conversation): boolean {
    const others = c.members.filter((name) => !same(name, this.self));
    if (!others.some((name) => this.tradeOver(name, c.startedWall)) || others.some((name) => this.tradeOn(name))) {
      this.linesAtEnd.delete(c);
      return false;
    }
    const at = this.linesAtEnd.get(c) ?? c.lines;
    this.linesAtEnd.set(c, at);
    return c.lines - at >= LINES_AFTER_END;
  }
}
