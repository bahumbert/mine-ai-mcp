// A trade's side left in the partner's own chest while the partner is out of sight (private ticket #27): the partner, a
// character of this brain, names the chest itself (nobody reads its files), counts what was left, and fetches it.
import type { ActOutcome } from "../body.ts";
import { atMost, countOf, seenContents, takeFromChests, transfersOf } from "../gathering/chest-stock.ts";
import type { Stacks } from "../gathering/stacks.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import { openHomeDoorway } from "../shelter/doorway.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { findPlayer, isInView } from "../skills/positions.ts";
import { bodyTaken } from "../skills/step-outcome.ts";
import { RETAKE_AFTER_MS } from "./gives.ts";
import type { Handoff, TakenCredit } from "./handoff.ts";
import { carriedOf, sideText } from "./items.ts";
import { TRADE_CHEST_REACH } from "./own-chests.ts";
import type { ItemCount } from "./types.ts";

/** How often a fetch of what a partner left is taken before the items stay in the chest. */
const FETCH_TRIES = 3;

/** Where the giver stands when it asks for a chest. */
export interface Place { readonly position: Position; readonly dimension: string }

const cellText = ({ x, y, z }: Position): string => `${x} ${y} ${z}`;

/** My own chest with room nearest to a giver at `from`, within {@link TRADE_CHEST_REACH} of the giver and of me; null when I have none. A failed read counts as none. */
export async function ownChestFor(runtime: Pick<BotRuntime, "knownContainers" | "status">, self: string, from: Place): Promise<Position | null> {
  const me = await runtime.status().catch(() => null);
  if (me === null || me.dimension !== from.dimension) return null;
  const known = await runtime.knownContainers(self, from.position, TRADE_CHEST_REACH, from.dimension).catch(() => []);
  const away = (chest: Position, to: Position): number => Math.hypot(chest.x - to.x, chest.z - to.z);
  const [nearest] = known
    .filter((chest) => (chest.slotCount === null || chest.usedSlots < chest.slotCount) && away(chest, from.position) <= TRADE_CHEST_REACH && away(chest, me.position) <= TRADE_CHEST_REACH)
    .sort((a, b) => away(a, from.position) - away(b, from.position));
  return nearest === undefined ? null : { x: nearest.x, y: nearest.y, z: nearest.z };
}

/** What a giver asks of a partner of this brain that it cannot see. */
export interface ChestOfPartner {
  /** One of the partner's own chests near both; null when it has none. */
  readonly find: (from: Place) => Promise<Position | null>;
  /** Tells the partner what now lies in its chest. */
  readonly left: (at: Position, items: readonly ItemCount[]) => void;
}

/** How a deposit ended; `tookNothing`: it failed with all of my side still in the bag, so what was true before it still is. */
export type ChestResult = SkillResult | { readonly status: "failed"; readonly detail: string; readonly tookNothing: true };

/** What a deposit in a partner's chest is told beside the items. */
export interface DepositBounds {
  /** The chest the partner named earlier in this give, for when it names none from where I stand now; null: none. */
  readonly known: Position | null;
  /** Hears what went in. */
  readonly credit?: TakenCredit;
  /** Aborted when the trade ends, which cuts the deposit. */
  readonly closed?: AbortSignal;
}

/**
 * Puts my side into the chest a partner out of sight names; null when it names none. The way there ends once the partner is
 * in view: "in_view", with nothing left in the chest, so the give goes on to the hand-over. The chest is looked into first;
 * what went in is counted from the deposit's answer, else from the contents this bot last saw of the chest before and after, else from the bag,
 * and credited; a rest leaves the give failed and due.
 */
export async function leaveInChest(context: SkillContext, partner: string, items: readonly ItemCount[], chest: ChestOfPartner, { known, credit, closed }: DepositBounds): Promise<ChestResult | "in_view" | null> {
  const before = await context.runtime.status();
  if ((findPlayer(before, partner)?.position ?? null) !== null) return "in_view";
  const at = await chest.find(before) ?? known;
  if (context.signal.aborted) return { status: "stopped" };
  // Read at each look: the trade may end at any await.
  const over = (): boolean => closed?.aborted === true;
  if (over()) return { status: "failed", detail: "the trade is over: nothing given" };
  if (at === null) return null;
  const signal = closed === undefined ? context.signal : AbortSignal.any([context.signal, closed]);
  const interruptWhen = () => isInView(context.runtime, partner);
  const look = await context.body.act("use_container", { operation: "inspect", ...at }, `Go to ${partner}'s chest and look into it before leaving my side.`, { signal, interruptWhen });
  if (look.status !== "succeeded") return endOf(context, partner, at, items, [], look, over);
  // Read after the look: a partner that came into view by its end is handed the items, not put in the chest.
  if (context.signal.aborted || over()) return endOf(context, partner, at, items, [], look, over);
  const now = await context.runtime.status();
  if ((findPlayer(now, partner)?.position ?? null) !== null) return "in_view";
  const held = await seenContents(context.runtime, at, before.dimension);
  const outcome = await context.body.act("use_container", { operation: "deposit", ...at, items: items.map(({ item, count }) => ({ item_name: item, count })) }, `Leave ${partner} my side of our trade in their chest.`, { signal, interruptWhen });
  const left = await deposited(context, outcome, { at, dimension: before.dimension, held, bag: now.inventory }, items);
  // Counted even when the step was stopped after the deposit: the items are in their chest.
  if (left.length > 0) {
    for (const entry of left) credit?.(entry);
    chest.left(at, left);
  }
  return endOf(context, partner, at, items, left, outcome, over);
}

/** The chest and the bag as they were before a deposit. */
interface BeforeDeposit {
  readonly at: Position;
  readonly dimension: string;
  /** What this bot last saw in the chest; null when not known. */
  readonly held: readonly ItemCount[] | null;
  readonly bag: Stacks;
}

/**
 * What a deposit put into the chest, never more than was asked: nothing when it never went out (refused, or unsent),
 * whatever the bag shows; else the answer's transfers; else the chest's contents after less before, when both are known;
 * else what the bag lost.
 */
async function deposited(context: SkillContext, outcome: ActOutcome, { at, dimension, held, bag }: BeforeDeposit, items: readonly ItemCount[]): Promise<readonly ItemCount[]> {
  if (outcome.unsent === true || outcome.status === "refused") return [];
  const transfers = transfersOf(outcome);
  if (transfers !== null) return atMost(items, (item) => countOf(transfers, item));
  const contents = await seenContents(context.runtime, at, dimension);
  if (held !== null && contents !== null) return atMost(items, (item) => countOf(contents, item) - countOf(held, item));
  const after = (await context.runtime.status()).inventory;
  return atMost(items, (item) => carriedOf(bag, item) - carriedOf(after, item));
}

/** How a deposit, or the look before it, ended with `left` in the chest: done, stopped, the trade over, in view, cut, or failed. */
function endOf(context: SkillContext, partner: string, at: Position, items: readonly ItemCount[], left: readonly ItemCount[], outcome: ActOutcome, over: () => boolean): ChestResult | "in_view" {
  const whole = items.every(({ item, count }) => left.some((entry) => entry.item === item && entry.count === count));
  if (whole) return { status: "done", detail: `left ${sideText(items)} in ${partner}'s chest at ${cellText(at)}` };
  if (context.signal.aborted) return { status: "stopped" };
  if (over()) {
    return { status: "failed", detail: left.length === 0 ? "the trade is over: nothing given" : `the trade is over: nothing more given (${sideText(left)} had gone into ${partner}'s chest at ${cellText(at)})` };
  }
  if (outcome.preempted && left.length === 0) return "in_view";
  // The reflex had the body, or the partner came into view with a part of it in: no try counted, the give is taken again.
  if (outcome.preempted || bodyTaken(outcome)) return { status: "failed", detail: `the deposit in ${partner}'s chest was cut: ${outcome.preempted ? `${partner} came into view, with ${sideText(left)} in it` : outcome.error ?? `use_container ${outcome.status}`}`, reason: "body_taken" };
  const why = `in ${partner}'s chest at ${cellText(at)}: ${outcome.error ?? "it has no more room"}`;
  return left.length === 0 ? { status: "failed", detail: `could not leave my side ${why}`, tookNothing: true } : { status: "failed", detail: `left only ${sideText(left)} ${why}` };
}

type Fetch = Extract<Handoff, { kind: "fetch" }>;

/**
 * Takes what a partner left in my chest: done when any of it came out (the bag may be full), also when a stop came with it:
 * taken a second time it would be my own stock.
 */
export async function fetchLeft(context: SkillContext, h: Fetch): Promise<SkillResult> {
  // The walk is no skill step: my small home's closed doorway opens here, as `runStep` would open it.
  if (await openHomeDoorway(context, { skill: "get_items", items: [...h.items] }) === "stopped") return { status: "stopped" };
  const { clauses, stopped, cut } = await takeFromChests(context, [{ ...h.chest, blockName: "container I own", takes: h.items }]);
  if (clauses.length > 0) return { status: "done", detail: clauses.join("; ") };
  if (stopped) return { status: "stopped" };
  const detail = `took nothing of the ${sideText(h.items)} left in my chest at ${cellText(h.chest)}`;
  return cut === undefined ? { status: "failed", detail } : { status: "failed", detail: `${detail}: ${cut}`, reason: "body_taken" };
}

/** A fetch still to make; `until`: when one that ends with nothing is given up, whatever ended it. */
interface Waiting {
  readonly fetch: Fetch;
  readonly until: number;
  tries: number;
  notBefore: number;
  running: boolean;
}

/** What {@link LeftForMe} is given: the monotonic clock, how long a fetch is tried after its deposit was told, and where fetches and log lines go. */
interface FetchHost {
  readonly now: () => number;
  readonly triedForMs: number;
  readonly take: (h: Handoff) => void;
  readonly log: (line: string) => void;
}

/** What partners left in my chests and I have not fetched. Memory only: after a restart the items simply lie in my chest. */
export class LeftForMe {
  private readonly waiting: Waiting[] = [];

  constructor(private readonly host: FetchHost) {}

  get size(): number { return this.waiting.length; }

  add(tradeId: string, chest: Position, items: readonly ItemCount[]): void {
    const now = this.host.now();
    this.waiting.push({ fetch: { kind: "fetch", tradeId, chest, items }, until: now + this.host.triedForMs, tries: 0, notBefore: now, running: false });
  }

  /** Hands the agent the next fetch that is due, one at a time. */
  start(): void {
    if (this.waiting.some((w) => w.running)) return;
    const due = this.waiting.find((w) => this.host.now() >= w.notBefore);
    if (due === undefined) return;
    due.running = true;
    this.host.take(due.fetch);
  }

  /** The running fetch ended: done, it is over; else it is taken again after a wait, {@link FETCH_TRIES} times at the most. */
  ended(done: boolean): void {
    const ran = this.waiting.find((w) => w.running);
    if (ran === undefined) return;
    ran.tries += 1;
    if (done) this.waiting.splice(this.waiting.indexOf(ran), 1);
    else this.againOrGivenUp(ran);
  }

  /** The running fetch was stopped, or the reflex took the body: taken again after a wait, no try counted. */
  dropped(): void {
    const ran = this.waiting.find((w) => w.running);
    if (ran !== undefined) this.againOrGivenUp(ran);
  }

  /** What is given up stays in my chest, as my own. */
  private againOrGivenUp(ran: Waiting): void {
    const now = this.host.now();
    ran.running = false;
    ran.notBefore = now + RETAKE_AFTER_MS;
    if (ran.tries < FETCH_TRIES && now < ran.until) return;
    this.waiting.splice(this.waiting.indexOf(ran), 1);
    this.host.log(`trade: gave up fetching ${sideText(ran.fetch.items)} left in my chest at ${cellText(ran.fetch.chest)}: they stay there`);
  }

  /** The key of the running fetch, for the look at the agent's stack; null when none runs. */
  running(): string | null {
    const ran = this.waiting.find((w) => w.running);
    return ran === undefined ? null : fetchKey(ran.fetch.tradeId);
  }
}

export const fetchKey = (tradeId: string): string => `fetch:${tradeId}`;
