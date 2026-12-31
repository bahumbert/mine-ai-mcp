// The pause of a trade's pay-back clock while a side of it deals with a situation, is shut in or is away on a player's
// order: held by each side's record, timed on the monotonic clock while it runs, kept with the trade, capped per trade.
import { isOpen, owedItems } from "./trade.ts";
import { MINUTE_MS, type Trade } from "./types.ts";

/** The most a trade's pay-back clock ever waits, all its pauses together. */
export const MAX_PAUSE_MS = 15 * MINUTE_MS;

/** Who holds a trade's pause open: me (my situation, or shut in) or them (the partner said so). */
export type PauseSide = "me" | "them";

interface OpenPause {
  /** Monotonic reading of its start. */
  readonly since: number;
  /** Each side that holds it, true when its pause stops the clocks alone (a payer away on a player's order): gives and waits go on. */
  readonly sides: Map<PauseSide, boolean>;
}

/** Whether something of the trade changed hands (a part payment too) and my side is still due: its clock waits while I am busy. */
export function owesOnPaid(t: Trade, givenOfMine: ReadonlyMap<string, number> | undefined): boolean {
  if (!isOpen(t) || t.state === "proposed" || t.gaveAt !== null || t.give.length === 0) return false;
  return t.received.length > 0 || t.gaveSome.length > 0 || [...(givenOfMine?.values() ?? [])].some((count) => count > 0);
}

/** Whether their side is still to come on a trade I paid in full, or on a gift to me: their give must find me free (a part payment: `owesOnPaid`). */
export function awaitsOnPaid(t: Trade): boolean {
  if (!isOpen(t) || t.state === "proposed" || owedItems(t).length === 0) return false;
  return t.give.length === 0 || t.gaveAt !== null;
}

export class PayBackPauses {
  private readonly open = new Map<string, OpenPause>();
  /** Why the partner's pause runs, by trade id, while it does. */
  private readonly theirWhy = new Map<string, string>();

  /** `now`: monotonic (how long a pause runs); `wallNow`: wall (when it opened, kept for a restart). */
  constructor(private readonly now: () => number, private readonly wallNow: () => number) {}

  /** All the time the trade's clock has waited so far: what every reader of the clock takes off. */
  pausedMs(t: Trade): number {
    const open = this.open.get(t.id);
    return Math.min(MAX_PAUSE_MS, (t.pausedMs ?? 0) + (open === undefined ? 0 : this.now() - open.since));
  }

  holds(tradeId: string, side: PauseSide): boolean { return this.clockOnlyOf(tradeId, side) !== null; }

  /** Whether `side`'s pause stops the clocks alone; null while that side holds none. */
  clockOnlyOf(tradeId: string, side: PauseSide): boolean | null { return this.open.get(tradeId)?.sides.get(side) ?? null; }

  /** Whether `side`'s pause stops the trade's gives and waits too: that side can deal with none. */
  holdsFully(tradeId: string, side: PauseSide): boolean { return this.clockOnlyOf(tradeId, side) === false; }

  /** The partner can deal with no give and the trade's pauses are not used up: none goes to it, and a give that ends counts no try. */
  partnerHeld(t: Trade): boolean { return this.holdsFully(t.id, "them") && this.pausedMs(t) < MAX_PAUSE_MS; }

  /** Why the partner can deal with no give or wait of the trade; null while it can, a clock-only pause included. */
  theirReason(tradeId: string): string | null { return this.holdsFully(tradeId, "them") ? this.theirWhy.get(tradeId) ?? null : null; }

  /** `side` pauses the trade's clock (`clockOnly`: nothing else of it). The trade to save when the pause opened with this, else null. */
  begin(t: Trade, side: PauseSide, why?: string, clockOnly = false): Trade | null {
    if (why !== undefined) this.theirWhy.set(t.id, why);
    const open = this.open.get(t.id);
    if (open !== undefined) {
      open.sides.set(side, clockOnly);
      return null;
    }
    this.open.set(t.id, { since: this.now(), sides: new Map([[side, clockOnly]]) });
    return { ...t, pausedSince: this.wallNow() };
  }

  /** `side` no longer pauses the clock. The trade to save when the pause closed with this (no side holds it), else null. */
  end(t: Trade, side: PauseSide): Trade | null {
    const open = this.open.get(t.id);
    if (side === "them") this.theirWhy.delete(t.id);
    if (open === undefined || !open.sides.delete(side) || open.sides.size > 0) return null;
    return this.close(t);
  }

  /** The trade with its pause closed, whoever held it: at its end, its clock is read with the pauses kept on it. */
  close(t: Trade): Trade {
    if (!this.open.has(t.id) && t.pausedSince == null) return t;
    const paused = this.pausedMs(t);
    this.open.delete(t.id);
    this.theirWhy.delete(t.id);
    return { ...t, pausedMs: paused, pausedSince: null };
  }

  /** A pause saved open that no one holds now was left by a restart: it ends here. The trade to save, else null. */
  endLeftOpen(t: Trade): Trade | null {
    if (t.pausedSince == null || this.open.has(t.id)) return null;
    return { ...t, pausedMs: Math.min(MAX_PAUSE_MS, (t.pausedMs ?? 0) + Math.max(0, this.wallNow() - t.pausedSince)), pausedSince: null };
  }
}
