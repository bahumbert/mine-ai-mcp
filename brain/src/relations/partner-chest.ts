// A trade's side left in the partner's own chest while the partner is out of sight (private ticket #27): the partner, a
// character of this brain, names the chest itself (nobody reads its files), counts what was left, and fetches it.
import type { ActOutcome } from "../body.ts";
import { hasRoom } from "../bot-data-sql.ts";
import { privateContainers } from "../chest-facts.ts";
import { atMost, chestKey, countOf, justTake, seenContents, takeFromChests, transfersOf } from "../gathering/chest-stock.ts";
import type { Stacks } from "../gathering/stacks.ts";
import type { BotRuntime, Position } from "../runtime-client.ts";
import { openHomeDoorway } from "../shelter/doorway.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { findPlayer, isInView } from "../skills/positions.ts";
import { answered, bodyTaken } from "../skills/step-outcome.ts";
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

/**
 * My own chest with room nearest to a giver at `from`, within {@link TRADE_CHEST_REACH} of the giver and of me, the village
 * warehouse's chests left out; null when I have none. A failed read counts as none. `whereverIAm`: the chest is for goods
 * I will take later (an errand's), so it need not be near me, nor in my dimension.
 */
export async function ownChestFor(runtime: Pick<BotRuntime, "knownContainers" | "readProtectedRegions" | "status">, self: string, from: Place, { whereverIAm = false }: { readonly whereverIAm?: boolean } = {}): Promise<Position | null> {
  const me = whereverIAm ? null : await runtime.status().catch(() => null);
  if (!whereverIAm && (me === null || me.dimension !== from.dimension)) return null;
  const known = await privateContainers(runtime, self, from.position, TRADE_CHEST_REACH, from.dimension);
  const away = (chest: Position, to: Position): number => Math.hypot(chest.x - to.x, chest.z - to.z);
  const [nearest] = known
    .filter((chest) => hasRoom(chest) && away(chest, from.position) <= TRADE_CHEST_REACH && (me === null || away(chest, me.position) <= TRADE_CHEST_REACH))
    .sort((a, b) => away(a, from.position) - away(b, from.position));
  return nearest === undefined ? null : { x: nearest.x, y: nearest.y, z: nearest.z };
}

/** What a giver asks of a partner of this brain that it cannot see. */
export interface ChestOfPartner {
  /** One of the partner's own chests near both; null when it has none. */
  readonly find: (from: Place) => Promise<Position | null>;
  /** Tells the partner what now lies in its chest. */
  readonly left: (at: Position, items: readonly ItemCount[]) => void;
  /** The trade's deposit in that chest the server never answered, kept until it is counted. */
  readonly unanswered: { readonly get: () => UnansweredDeposit | undefined; readonly set: (deposit: UnansweredDeposit | undefined) => void };
}

/** A deposit of my side whose count is only the client's guess: what it asked and answered, and my bag before it. */
export interface UnansweredDeposit {
  readonly at: Position;
  readonly items: readonly ItemCount[];
  /** What the runtime said had gone in; null when it gave no count. */
  readonly counted: readonly ItemCount[] | null;
  readonly before: Stacks;
  /** Looks at the chest since that failed by no cut. */
  readonly looks: number;
}

/** The failed look at which an unanswered deposit is counted from my bag as it is: its chest may be gone for good. */
const UNANSWERED_LOOKS = 3;

/** What a deposit's or a later result says when the server's answer is missing (`src/actions/use-container/contract.ts`). */
const COUNT_UNCONFIRMED = "[CONTAINER_COUNT_UNCONFIRMED]";

/** How long the put grant of a left side lasts when its end is lost with the runtime: it is ended as the deposit ends. */
const PUT_GRANT_MINUTES = 10;

/** Writes the put grant; one not written is logged with why. It stops nothing: a chest that needs none takes the deposit, a claimed one refuses it. */
async function writePutGrant(runtime: Pick<BotRuntime, "chestAccess">, partner: string, items: readonly ItemCount[], log: DepositBounds["log"]): Promise<void> {
  const refused = await runtime.chestAccess({ operation: "grant", kind: "put", owner: partner, items, minutes: PUT_GRANT_MINUTES })
    .then(({ status, error }) => (status === "succeeded" ? null : error ?? status), (error: unknown) => String(error));
  if (refused !== null) log?.(`trade: no leave to put ${sideText(items)} in ${partner}'s chest is written, so ${partner}'s chest may refuse my side: ${refused}`);
}

/**
 * Runs `deposit` under the put grant of `partner`: naming the chest was its yes to exactly these items in it, which the
 * runtime's owner gate asks for in a claimed house. The grant ends with the deposit, however that ended. A leave the
 * partner gave to an ask of mine shares the runtime's row, so the board holds it back until then.
 */
async function underPutGrant<T>({ runtime, chestBoard, self = "" }: SkillContext, partner: string, items: readonly ItemCount[], log: DepositBounds["log"], deposit: () => Promise<T>): Promise<T> {
  const release = chestBoard?.holdPut(partner, self);
  try {
    await writePutGrant(runtime, partner, items, log);
    return await deposit();
  } finally {
    // Never in the way of what went in being counted: an end that is lost runs out by itself.
    await runtime.chestAccess({ operation: "revoke", kind: "put", owner: partner }).catch(() => undefined);
    release?.();
  }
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
  readonly log?: (line: string) => void;
  /** The deposit runs with the partner in view too, and is not cut when it comes into view (goods for a walking asker). */
  readonly partnerInView?: true;
  /** Only what the runtime or the chest itself shows is booked, never the bag's drop: a death empties the bag with nothing put in. */
  readonly ownCountOnly?: true;
  /** The reason line of the look and the deposit; a trade's by default. */
  readonly why?: string;
}

/** Counts `left` toward my side and tells the partner it lies in its chest. */
function tellLeft(chest: ChestOfPartner, at: Position, left: readonly ItemCount[], credit: TakenCredit | undefined): void {
  if (left.length === 0) return;
  for (const entry of left) credit?.(entry);
  chest.left(at, left);
}

/**
 * Counts the trade's unanswered deposit, once my bag can be read back: opening that chest again makes the server send it.
 * Per item no more than the runtime guessed (what I ate since is no payment) and no more than left the bag (it may all
 * still be there). What went in is credited and told to the partner; none waiting gives nothing. While the chest does not
 * answer, returns how the give ends instead (cut, so no try is counted): nothing is counted, and nothing may be given
 * before, or it could be paid twice. A look a cut did not spoil fails at most `UNANSWERED_LOOKS` times.
 */
export async function countUnanswered(context: SkillContext, partner: string, chest: ChestOfPartner, credit: TakenCredit | undefined): Promise<readonly ItemCount[] | SkillResult> {
  const deposit = chest.unanswered.get();
  if (deposit === undefined) return [];
  const { at, items, counted, before, looks } = deposit;
  // No stop cuts it: as with a toss on its way, this is what keeps the items from being given twice.
  const seen = await context.body.act("use_container", { operation: "inspect", ...at }, `See what my deposit in ${partner}'s chest did.`);
  const cut = bodyTaken(seen);
  if (!answered(seen) && (cut || looks + 1 < UNANSWERED_LOOKS)) {
    if (!cut) chest.unanswered.set({ ...deposit, looks: looks + 1 });
    return { status: "failed", detail: `what my deposit in ${partner}'s chest did is not known yet, nothing counted: ${seen.error ?? "the look at it was cut"}`, reason: "body_taken" };
  }
  const { inventory } = await context.runtime.status();
  const left = (item: string): number => carriedOf(before, item) - carriedOf(inventory, item);
  const went = atMost(items, (item) => Math.min(left(item), counted === null ? Infinity : countOf(counted, item)));
  tellLeft(chest, at, went, credit);
  chest.unanswered.set(undefined);
  return went;
}

/**
 * Puts my side into the chest a partner out of sight names; null when it names none. The way there ends once the partner is
 * in view: "in_view", with nothing left in the chest, so the give goes on to the hand-over. The chest is looked into first;
 * what went in is counted by {@link deposited}, or by {@link countUnanswered} for a count the server never confirmed, and
 * credited; a rest leaves the give failed and due.
 */
export async function leaveInChest(context: SkillContext, partner: string, items: readonly ItemCount[], chest: ChestOfPartner, { known, credit, closed, log, partnerInView, ownCountOnly, why }: DepositBounds): Promise<ChestResult | "in_view" | null> {
  const before = await context.runtime.status();
  if (partnerInView !== true && (findPlayer(before, partner)?.position ?? null) !== null) return "in_view";
  const at = await chest.find(before) ?? known;
  if (context.signal.aborted) return { status: "stopped" };
  // Read at each look: the trade may end at any await.
  const over = (): boolean => closed?.aborted === true;
  if (over()) return { status: "failed", detail: "the trade is over: nothing given" };
  if (at === null) return null;
  const signal = closed === undefined ? context.signal : AbortSignal.any([context.signal, closed]);
  const cutBy = { signal, ...(partnerInView !== true && { interruptWhen: () => isInView(context.runtime, partner) }) };
  const look = await context.body.act("use_container", { operation: "inspect", ...at }, why ?? `Go to ${partner}'s chest and look into it before leaving my side.`, cutBy);
  if (look.status !== "succeeded") return endOf(context, partner, at, items, [], look, over);
  // Read after the look: a partner that came into view by its end is handed the items, not put in the chest.
  if (context.signal.aborted || over()) return endOf(context, partner, at, items, [], look, over);
  const now = await context.runtime.status();
  if (partnerInView !== true && (findPlayer(now, partner)?.position ?? null) !== null) return "in_view";
  const held = await seenContents(context.runtime, at, before.dimension);
  const outcome = await underPutGrant(context, partner, items, log, () => context.body.act("use_container", { operation: "deposit", ...at, items: items.map(({ item, count }) => ({ item_name: item, count })) }, why ?? `Leave ${partner} my side of our trade in their chest.`, cutBy));
  // Counted even when the step was stopped after the deposit: the items are in their chest.
  let left: readonly ItemCount[];
  if (outcome.error?.includes(COUNT_UNCONFIRMED) === true) {
    chest.unanswered.set({ at, items, counted: transfersOf(outcome) ?? (ownCountOnly === true ? [] : null), before: now.inventory, looks: 0 });
    const counted = await countUnanswered(context, partner, chest, credit);
    if ("status" in counted) return counted;
    left = counted;
  } else {
    left = await deposited(context, outcome, { at, dimension: before.dimension, held, bag: ownCountOnly === true ? null : now.inventory }, items);
    tellLeft(chest, at, left, credit);
  }
  return endOf(context, partner, at, items, left, outcome, over);
}

/** The chest and the bag as they were before a deposit. */
interface BeforeDeposit {
  readonly at: Position;
  readonly dimension: string;
  /** What this bot last saw in the chest; null when not known. */
  readonly held: readonly ItemCount[] | null;
  /** Null: the bag is not to be counted by (`DepositBounds.ownCountOnly`). */
  readonly bag: Stacks | null;
}

/**
 * What a deposit put into the chest, never more than was asked: the answer's transfers (a refusal of a resumed one says
 * what its earlier attempts put in); else nothing when it never went out (refused, or unsent), whatever the bag shows;
 * else the chest's contents after less before, when both are known; else what the bag lost, which also loses what I eat
 * and gains what I pick up.
 */
async function deposited(context: SkillContext, outcome: ActOutcome, { at, dimension, held, bag }: BeforeDeposit, items: readonly ItemCount[]): Promise<readonly ItemCount[]> {
  const transfers = transfersOf(outcome);
  if (transfers !== null) return atMost(items, (item) => countOf(transfers, item));
  if (outcome.unsent === true || outcome.status === "refused") return [];
  const contents = await seenContents(context.runtime, at, dimension);
  if (held !== null && contents !== null) return atMost(items, (item) => countOf(contents, item) - countOf(held, item));
  if (bag === null) return [];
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
  const stop = { ...h.chest, blockName: "container I own", takes: h.items };
  const { clauses, stopped, cut, gaveAt } = await takeFromChests(context, h.items, async (_short, visited) => visited.has(chestKey(stop)) ? undefined : stop, justTake);
  // Done by what came out, never by a refusal's clause (`takeFromChests` says those too).
  if (gaveAt > 0) return { status: "done", detail: clauses.join("; ") };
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
