// Runs one hand-off for the agent: its context, what it took and what a gift costs its receiver, and how it ended, told to the trade controller.
import type { OrderStock } from "../agent/order-stock.ts";
import { type Clock, monotonicClock } from "../conversation/socialise.ts";
import { carried, readBag, type Stacks } from "../gathering/stacks.ts";
import type { Persona } from "../persona.ts";
import type { SkillContext } from "../skills.ts";
import { stockShare } from "./asking-cost.ts";
import type { TradeBoard } from "./board.ts";
import type { TradeController } from "./controller.ts";
import { GIVE_ALLOWANCE_MS, type GetBack, type Handoff, type HandoffEnd, handoffOutcome, type PartnerWitness, runHandoff, thrownEnd } from "./handoff.ts";
import { sideText } from "./items.ts";
import { awaitPayment, type MeetingHost, partnerWitness } from "./partner-meeting.ts";
import { overWords } from "./trade.ts";
import type { ItemCount } from "./types.ts";

type Give = Extract<Handoff, { kind: "give" }>;

/** What the agent tells of the hand-off it runs. */
export interface HandoffRun {
  /** What a toss and its credit run under: a stop of the hand-off's own signal waits for them. */
  readonly finishing?: AbortSignal;
  /** Whether a stopped hand-off stays on the agent's stack, to be taken up again. */
  readonly keptBelow?: () => boolean;
}

/** What a gift's hand-off asks of the record of what was fetched for each player (`OrderStock`). */
export type KeptStock = Pick<OrderStock, "keptFor" | "handedOver" | "lendLimit" | "countLent">;

export interface HandoffRunnerDeps {
  readonly trades: TradeController;
  readonly persona: Persona;
  readonly board?: TradeBoard;
  /** The clock of the waits for a partner's payment and record; monotonic unless a test moves it. */
  readonly clock?: Clock;
  readonly log: (line: string) => void;
  /** Stock given to `partner` costs it by its share (`asking-cost.ts`). */
  readonly stockGiven: (partner: string, share: number, what: string, tradeId: string) => void;
}

export class HandoffRunner {
  /** What was fetched for each player, the step runner's (`keepStock`); null before it: nothing was. */
  private keptStock: KeptStock | null = null;

  constructor(private readonly deps: HandoffRunnerDeps) {}

  /** The step runner's record of what was fetched for each player, which a gift's hand-off reads and uses up. */
  keepStock(stock: KeptStock): void { this.keptStock = stock; }

  /** Runs one hand-off and tells the controller how it ended. */
  async run(h: Handoff, context: SkillContext, o: HandoffRun = {}): Promise<HandoffEnd> {
    const { trades } = this.deps;
    if (h.kind === "await") return awaitPayment(h.tradeId, h.partner, { ...context, ...this.ledgerFacts() }, this.meetingWith(h.partner));
    if (h.kind === "fetch") return this.fetchLeft(h, context, o);
    const nothing = h.kind === "give" ? this.nothingToGive(h) : h.kind === "collect" ? this.nothingToCollect(h) : null;
    if (nothing !== null) return nothing;
    const end = await (h.kind === "give" ? this.give(h, context, o) : this.collect(h, context)).catch(thrownEnd);
    // A give set aside below a situation stays the agent's: it is not asked for again while it is kept.
    if (end.outcome !== "dropped") await trades.handoffEnded(h.tradeId, end.outcome, end.detail);
    else if (o.keptBelow?.() !== true) {
      if (end.cut === true) trades.handoffCut(h.tradeId, end.detail);
      else trades.handoffDropped(h.tradeId);
    }
    if (h.kind !== "give" || (end.walk !== true && end.outcome !== "not_there" && end.cannotTake === undefined)) return end;
    const said = end.detail.endsWith(".") ? end.detail : `${end.detail}.`;
    return { outcome: end.outcome, detail: `${said} ${this.afterMissedGive(h, end)}` };
  }

  /** What a step's or a hand-off's context hears of the trade ledger and tells it: what my trades are owed, and what my own dug doorway gave back. */
  ledgerFacts(): Required<Pick<SkillContext, "owed" | "dugBack">> {
    const { trades } = this.deps;
    return { owed: () => trades.owed(), dugBack: (items, before) => trades.dugBack(items, before) };
  }

  /** How a give ends that has nothing to hand over: queued behind a long order it may find its trade ended (a deadline broke it), or all given outside it. Null: it runs. */
  private nothingToGive({ tradeId, partner }: Give): HandoffEnd | null {
    const { trades } = this.deps;
    const over = trades.closedAs(tradeId);
    if (over === null && (trades.leftToGive(tradeId) ?? []).length > 0) return null;
    trades.handoffSkipped(tradeId);
    return over === null ? { outcome: "done", detail: "already handed over" } : { outcome: "failed", detail: `the trade with ${partner} is over (${over}): nothing given` };
  }

  /** How a collect ends that has nothing left to pick up: its goods were paid since it was queued (a walk-over, a credit). Null: it runs, and an unknown trade runs as queued. */
  private nothingToCollect({ tradeId }: Extract<Handoff, { kind: "collect" }>): HandoffEnd | null {
    const { trades } = this.deps;
    const left = trades.leftToCollect(tradeId);
    if (left === null || left.length > 0) return null;
    trades.handoffSkipped(tradeId);
    return { outcome: "done", detail: "already received" };
  }

  /** The give of what is left of my side: one made outside this hand-off (another objective's `give_item`) counts. */
  private async give(h: Give, context: SkillContext, { finishing }: HandoffRun): Promise<HandoffEnd> {
    const { trades } = this.deps;
    const left = trades.leftToGive(h.tradeId) ?? [];
    const taken: ItemCount[] = [];
    // A gift (nothing back) is charged by its share of the stock it took: the bag as it was before the hand-off, with what
    // the hand-off then took out of its own chests, tells that share. (A failed read leaves the hand-off running; only its
    // stock charge is skipped.)
    const gift = trades.asksNothing(h.tradeId);
    const bagBefore = gift ? await readBag(context.runtime) : null;
    const fromChests: Stacks[number][] = [];
    const tookStock = (out: readonly ItemCount[]) => void fromChests.push(...out.map(({ item, count }) => ({ name: item, count })));
    trades.giveRunning(h.tradeId, true);
    try {
      return handoffOutcome(await runHandoff({ ...this.handingOver(context), ...(gift && { tookStock }) }, { ...h, items: left }, (credit) => taken.push(credit), this.boundsOf(h), this.witnessOf(h), finishing));
    } finally {
      try {
        // What the partner took counts even when the rest was not taken, an error included: the retake gives only what is left.
        if (taken.length > 0) await trades.tookInHandoff(h.tradeId, taken);
        if (gift) this.settleGift(h, bagBefore === null ? null : [...bagBefore, ...fromChests], taken);
      } finally {
        trades.giveRunning(h.tradeId, false);
      }
    }
  }

  private async collect(h: Extract<Handoff, { kind: "collect" }>, context: SkillContext): Promise<HandoffEnd> {
    const { trades } = this.deps;
    trades.receiving(h.tradeId, true);
    try {
      // What is still owed when it runs: a part paid since it was queued is not asked for again.
      return handoffOutcome(await runHandoff(this.handingOver(context), { ...h, items: trades.leftToCollect(h.tradeId) ?? h.items }));
    } finally {
      // Also when a situation or a body kept down sets it aside: what I gain until it runs again is not theirs.
      trades.receiving(h.tradeId, false);
    }
  }

  /** The fetch of what a partner left in my chest: the trade counted it already, so only the fetch itself is told how it ended. A body kept down ends no fetch: it is thrown on (`thrownEnd`), and the work loop takes it up again. */
  private async fetchLeft(h: Extract<Handoff, { kind: "fetch" }>, context: SkillContext, { keptBelow }: HandoffRun): Promise<HandoffEnd> {
    const end = await runHandoff(this.handingOver(context), h).then(handoffOutcome, thrownEnd);
    // One kept below a situation stays the running one: it is taken up again there, or its going from the stack is seen.
    if (end.outcome !== "dropped" || keptBelow?.() !== true) this.deps.trades.fetchEnded(end.outcome);
    return end;
  }

  private boundsOf({ tradeId }: Give): GetBack {
    const { trades } = this.deps;
    return {
      getBackMs: Math.max(0, trades.payBackLeftMs(tradeId) - GIVE_ALLOWANCE_MS), stillDue: () => trades.closedAs(tradeId) === null, closed: trades.closing(tradeId),
    };
  }

  /**
   * What a gift's hand-off gave: what was fetched for the partner costs it nothing and is used up by what it took; the rest
   * costs by its share of the `stock` it came from (the bag before and what its own chests gave; null when the bag was
   * unread: no cost). A paid trade never comes here and uses up nothing: the partner paid for what it got, so what was
   * fetched for it stays its own.
   */
  private settleGift({ partner, tradeId }: Give, stock: Stacks | null, taken: readonly ItemCount[]): void {
    const kept = (item: string) => this.keptStock?.keptFor(this.deps.persona, partner, item) ?? 0;
    const totals = new Map<string, number>();
    for (const { item, count } of taken) totals.set(item, (totals.get(item) ?? 0) + count);
    // Goods it held none of (gathered or crafted for the gift during the hand-off) are no stock: no share to take.
    const charged = [...totals].flatMap(([item, count]) => {
      const beyond = count - Math.min(count, kept(item));
      return stock !== null && beyond > 0 && carried(stock, item) > 0 ? [{ item, count: beyond }] : [];
    });
    if (stock !== null && charged.length > 0) this.deps.stockGiven(partner, Math.max(...charged.map(({ item, count }) => stockShare(stock, kept, item, count))), sideText(charged), tradeId);
    this.keptStock?.handedOver(partner, taken);
  }

  /** A hand-off's context: it also tells what each of its actions brings (a step's gains are its own by kind, `OwnWork`). */
  private handingOver(context: SkillContext): SkillContext {
    return { ...context, ...this.ledgerFacts(), takingOut: (asked, before) => this.deps.trades.takingOut(asked, before) };
  }

  /** What is true next after a give that did not reach its partner (a failed or empty walk, a partner that can take nothing), once the controller counted it. */
  private afterMissedGive({ tradeId, partner }: Give, { outcome, cannotTake }: HandoffEnd): string {
    const { trades } = this.deps;
    const closed = trades.closedAs(tradeId);
    if (closed !== null) return overWords(closed);
    if (trades.leftToGive(tradeId) === null) return "Your side is given: nothing more to hand over.";
    // The reason it pauses the clock for; the reason it gave at the toss while its pause has not arrived.
    const busy = trades.partnerBusy(tradeId) ?? cannotTake ?? null;
    if (busy !== null) return `The trade stays: ${partner} ${busy}; your give is tried again by itself once they are free.`;
    return `The trade stays: your give is tried again by itself${outcome === "not_there" ? ` once you see ${partner}` : ""}.`;
  }

  private meetingWith(partner: string): MeetingHost {
    const { trades, persona, board, clock = monotonicClock } = this.deps;
    return { trades, persona, clock, meeting: trades.walksTo(partner) ? board : undefined };
  }

  /** The partner's witness for a give ({@link partnerWitness}); undefined for a player. */
  private witnessOf(h: Give): PartnerWitness | undefined {
    const { board, log } = this.deps;
    return board?.isLocal(h.partner) === true ? partnerWitness(h, { ...this.meetingWith(h.partner), board, log }) : undefined;
  }
}
