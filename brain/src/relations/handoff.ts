// The hand-off routines of a trade, as code (no work-tier call): give my side with `give_item` (walking to where the partner waits), wait for theirs, or collect it from the ground.
import { BodyDown } from "../body-down.ts";
import { type ActOutcome, type Body, MEMORY_TOOLS } from "../body.ts";
import type { Clock } from "../conversation/socialise.ts";
import { manhattan } from "../conversation/state.ts";
import type { Position } from "../runtime-client.ts";
import { openHomeDoorway } from "../shelter/doorway.ts";
import { holeWalkField } from "../shelter/resume.ts";
import { SITUATION_STOP } from "../actions.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { giveTo } from "../skills/give-item.ts";
import { distanceBetween, findPlayer, GO_TO_RANGE, navigateInput } from "../skills/positions.ts";
import { bodyTaken } from "../skills/step-outcome.ts";
import { armTimeout } from "../wall-timers.ts";
import { RETAKE_AFTER_MS } from "./gives.ts";
import { carriedOf, heldTotal, holdsBack, sideText } from "./items.ts";
import { fetchFromOwnChests } from "./own-chest-fetch.ts";
import { type ChestOfPartner, type ChestResult, countUnanswered, fetchKey, fetchLeft, leaveInChest } from "./partner-chest.ts";
import { type ItemCount, MINUTE_MS } from "./types.ts";
import { walkToWaiter, type WalkToWaiter } from "./walk-to-waiter.ts";

/** How far around itself a collect looks for the partner's items. */
export const COLLECT_RADIUS = 6;
/**
 * How far (3-D, from the toss spot, as `pick_up_items` filters) around the spot it tossed from a giver looks for the items
 * the partner left. Centred on the giver itself, 6 missed them (Mine Labs hand-over-walks-off: it walks off). Measured
 * 2026-11-01 (Mine Labs barter/toss-rest-distance*.yaml, 5 runs each, receiver with a full inventory): flat grass
 * 0.74-0.99 (up to 1.57 from the 2-block reach), a 2-block stair slope 0.51-0.71, still water 3.16-3.49 (tossed from inside the pool: the giver wades in), ice 3.96-4.40
 * (4.95-5.53 tossed from the full 2-block reach); the largest, 5.53, plus 2 is under 8, so 8 stays. Flowing water carries a
 * toss with no bound: not measured, and the radius cannot cover it.
 */
export const PICK_BACK_RADIUS = 8;
/** How often a wait for the partner's payment looks at whether it came. */
const AWAIT_POLL_MS = 1_000;
/** A waiting partner who stands this far (Manhattan) from the spot of my last walk to them has moved: the wait walks to them again. */
const REWALK_MOVED = 3;
export type Handoff =
  | { readonly kind: "give"; readonly tradeId: string; readonly partner: string; readonly items: readonly ItemCount[] }
  /** `spot`: where an earlier pick-up of theirs was cut; walked back to first. */
  | { readonly kind: "collect"; readonly tradeId: string; readonly items: readonly ItemCount[]; readonly spot?: Position }
  | { readonly kind: "await"; readonly tradeId: string; readonly partner: string }
  /** Their side, left in my own `chest` while I was out of sight: counted already, only to be taken out. */
  | { readonly kind: "fetch"; readonly tradeId: string; readonly chest: Position; readonly items: readonly ItemCount[] };

/** What the agent's stack and the controller call a hand-off by: the trade id, except a wait and a fetch from my chest, which share their trade with a give or a collect. */
export const handoffKey = (h: Handoff): string => (h.kind === "await" ? awaitKey(h.tradeId) : h.kind === "fetch" ? fetchKey(h.tradeId) : h.tradeId);
export const awaitKey = (tradeId: string): string => `await:${tradeId}`;

/** Whether `h` is my give for a trade with `name` (any case): the hand-off an order of theirs, let through by that trade, waits below or goes under (spec 2026-11-08-trading-p2-fixes D3). */
const isGiveTo = (h: Handoff | undefined, name: string | null): boolean => h?.kind === "give" && name !== null && h.partner.toLowerCase() === name.toLowerCase();

/** Whether `h` holds an order of `name` back: my give to them (`isGiveTo`), or, for a bot partner whose give walks to me (`walks`), my wait for their side of our trade (plan 2026-12-26-l7-trade-talk T2, K2a). */
export const holdsForPartner = (h: Handoff | undefined, name: string | null, walks: (partner: string) => boolean): boolean =>
  isGiveTo(h, name) || (h?.kind === "await" && name !== null && h.partner.toLowerCase() === name.toLowerCase() && walks(h.partner));

/**
 * K2a: the trading order a wait for a partner's side ends with, when that wait ended done (`h`, its end `outcome`), and the detail
 * it ends with: the last of `below` (the stack under the wait, bottom first) with the partner as requester, purpose trading and no
 * errand; null when none, or when the trade is not done on their side (state `done`, or `they_gave` when they paid first: my give
 * is still to come, and the detail says so).
 */
export function tradingOrderUnderWait<W extends { readonly objective: { readonly requester: string | null; readonly purpose: string | null; readonly errand?: unknown } }>(h: Handoff | undefined, outcome: string, relations: { readonly book: { trades(): readonly { readonly id: string; readonly state: string }[] } } | null, below: readonly W[]): { readonly order: W; readonly detail: string } | undefined {
  if (h?.kind !== "await" || outcome !== "done") return undefined;
  const state = relations?.book.trades().find((trade) => trade.id === h.tradeId)?.state;
  if (state !== "done" && state !== "they_gave") return undefined;
  const partner = h.partner.toLowerCase();
  const order = below.findLast((w) => w.objective.requester?.toLowerCase() === partner && w.objective.purpose === "trading" && w.objective.errand === undefined);
  if (order === undefined) return undefined;
  return { order, detail: state === "done" ? `the trade with ${h.partner} is done` : `${h.partner}'s side of the trade is in; my give is still to come` };
}

/** The objective text of a hand-off, as the monitor and the logs show it. */
export function describeHandoff(h: Handoff): string {
  if (h.kind === "await") return `wait for ${h.partner} to give their side (trade)`;
  if (h.kind === "fetch") return `take ${sideText(h.items)} the partner of my trade left in my chest (trade)`;
  return h.kind === "give" ? `hand over ${sideText(h.items)} to ${h.partner} (trade)` : `pick up ${sideText(h.items)} the partner of my trade gave me (trade)`;
}

export interface HandoffEnd {
  readonly outcome: "done" | "items_gone" | "not_taken" | "busy" | "not_there" | "failed" | "dropped";
  readonly detail: string;
  /** A walk to where the partner waits failed: what is true next is said with the detail. */
  readonly walk?: true;
  /** A `dropped` the survival reflex, or a restart under the body, made: no failed try (`TradeController.handoffCut`). */
  readonly cut?: true;
  /** A `busy` end of a partner that says why it can take no goods ("is sheltering until day"). */
  readonly cannotTake?: string;
}

/** A partner that says it can take no goods now: nothing was tossed. */
type ShutResult = { readonly status: "failed"; readonly detail: string; readonly reason: "recipient_busy"; readonly cannotTake: string };

/** How a hand-off's routine ended: a step's result, a failed walk to where the partner waits, nobody there, or a partner that can take nothing. */
export type HandoffResult = SkillResult | ShutResult | { readonly status: "not_there"; readonly detail: string } | { readonly status: "failed"; readonly detail: string; readonly walk: true; readonly reason?: never };

/** The controller's reading of a hand-off's result: stopped is dropped (the trade stays due), and so is a body the reflex took; items gone, not taken and a busy recipient are told apart by the result's reason. */
export function handoffOutcome(result: HandoffResult): HandoffEnd {
  if (result.status === "not_there") return { outcome: "not_there", detail: result.detail };
  if (result.status === "stopped") return { outcome: "dropped", detail: "stopped" };
  if (result.status === "done") return { outcome: "done", detail: result.detail };
  if (result.reason === "body_taken") return { outcome: "dropped", detail: result.detail, cut: true };
  if ("walk" in result) return { outcome: "failed", detail: result.detail, walk: true };
  if (result.reason === "items_gone" || result.reason === "not_taken") return { outcome: result.reason, detail: result.detail };
  if (result.reason === "recipient_busy") return { outcome: "busy", detail: result.detail, ...("cannotTake" in result && { cannotTake: result.cannotTake }) };
  return { outcome: "failed", detail: result.detail };
}

/** How a hand-off that threw ended: a restart under it (lost connection) is a cut, no try counted; else failed. A body the supervisor keeps down is thrown on. */
export function thrownEnd(error: unknown): HandoffEnd {
  if (error instanceof BodyDown) throw error;
  const detail = error instanceof Error ? error.message : String(error);
  return detail.includes("[BODY_RESTARTED]") ? { outcome: "dropped", detail, cut: true } : { outcome: "failed", detail };
}

/** Tells the caller how many of an item the partner took, so a retake gives only what is left. */
export type TakenCredit = (credit: ItemCount) => void;

/** What a get-back leaves of the trade's clock for the walk, the toss and the pick-back that follow (`settleTrade` ends the trade at the pay-back time whatever the give is doing). */
export const GIVE_ALLOWANCE_MS = MINUTE_MS;

/** What bounds the one get-back of an owed item that is short before a give. */
export interface GetBack {
  /** The pay-back time left on the trade's clock: the get-back is cut after this long on the wall clock. */
  readonly getBackMs: number;
  /** Whether the trade is still open (read after the get-back and beside the partner: a trade that ended meanwhile gets nothing tossed). */
  readonly stillDue: () => boolean;
  /** Aborted when the trade ends: every walk of the give and the deposit in the partner's chest stop, the toss does not. */
  readonly closed?: AbortSignal;
}

/** An item of my side the bag cannot give: `count` as agreed, `lacking` more to get (until the bag holds it beside all that other agreed trades owe). */
type Short = ItemCount & { readonly lacking: number };

async function shortOf(context: SkillContext, partner: string, items: readonly ItemCount[]): Promise<Short[]> {
  const { inventory } = await context.runtime.status();
  const owed = context.owed?.() ?? [];
  return items.flatMap(({ item, count }) => {
    const lacking = count + heldTotal(owed, item, partner) - carriedOf(inventory, item);
    return lacking > 0 ? [{ item, count, lacking }] : [];
  });
}

/**
 * What `run` answered, and how the last action it put on the body ended (a memory note aside), heard through
 * `body.onAction`; who listened before hears each action too and gets the listener back.
 */
async function withLastAction<T>(body: Body, run: () => Promise<T>): Promise<{ readonly value: T; readonly last: ActOutcome | null }> {
  let last: ActOutcome | null = null;
  const before = body.onAction;
  const hear: NonNullable<Body["onAction"]> = (tool, input, ms, outcome) => {
    if (!MEMORY_TOOLS.has(tool)) last = outcome;
    before?.(tool, input, ms, outcome);
  };
  body.onAction = hear;
  try {
    const value = await run();
    return { value, last };
  } finally {
    if (body.onAction === hear) body.onAction = before;
  }
}

/**
 * Takes what is short from the bot's own near chests (a spent hold there ends it here: `get_items` is not run), then runs
 * `get_items` once for the rest (crafts or gathers it, as any fetch), both bounded by the pay-back time left on the wall clock;
 * null when nothing was short afterwards, else the failure that says what is still lacking and what the fetch said: the items
 * are gone, or the reflex had the body at the fetch's last action and the give is taken again. Each action that brings items tells the trades (`takingOut`).
 */
async function getBackShort(context: SkillContext, partner: string, short: readonly Short[], back: GetBack, walksOn: boolean): Promise<SkillResult | null> {
  const { getBackMs } = back;
  // The timer is armed for the get-back only: it is cleared when this ends, whatever ended it.
  using timeout = armTimeout(getBackMs);
  const bounded = { ...context, signal: AbortSignal.any([context.signal, timeout.signal]) };
  const asked = (of: readonly Short[]): ItemCount[] => of.map(({ item, lacking }) => ({ item, count: lacking }));
  const { value: fetched, last } = await withLastAction(context.body, async (): Promise<SkillResult | null> => {
    const held = await fetchFromOwnChests(bounded, partner, asked(short), walksOn);
    if (held !== undefined) return { status: "failed", detail: held };
    const rest = await shortOf(context, partner, short);
    if (rest.length === 0) return null;
    return bounded.signal.aborted ? { status: "stopped" } : runStep({ skill: "get_items", items: asked(rest) }, bounded);
  });
  if (fetched === null) return null;
  const still = await shortOf(context, partner, short);
  if (still.length === 0) return null;
  const said = timeout.signal.aborted ? `the trade's clock ran out after ${Math.round(getBackMs / 1000)} s` : fetched.status === "done" ? `what it fetched is ${holdsBack(context.owed?.() ?? [], still.map((s) => s.item), partner)}` : "detail" in fetched ? fetched.detail : fetched.status;
  // The clock's own cut of the fetch is no reflex.
  const cut = !timeout.signal.aborted && last !== null && (bodyTaken(last) || last.code === "HOSTILE_CONTACT");
  return { status: "failed", detail: `I no longer carry ${sideText(still)}; getting it back failed: ${said}`, reason: cut ? "body_taken" : "items_gone" };
}

/** How long a toss no packet showed taken, with nothing picked back, waits for the partner's own record to show it. */
export const UNCONFIRMED_WAIT_MS = 5_000;

/** What a give may ask of a partner that is a character of this brain: its own record of the trade, and a call to come down to me. */
export interface PartnerWitness {
  /** What the partner's record shows received for this trade beyond what I have credited; null when it holds no such trade (the board lost it). */
  readonly unclaimed: () => readonly ItemCount[] | null;
  /** Tells the partner I cannot reach it where it stands. */
  readonly cannotReach: () => void;
  /** Why the partner can take no goods now ("is sheltering until day"), else null: asked beside it, right before each toss. */
  readonly blocked?: () => string | null;
  /** Its own chest, for my side while it is out of sight. */
  readonly chest?: ChestOfPartner;
  /** Told when its record cannot be read (the partner is read as a player then). */
  readonly log?: (line: string) => void;
  /** The clock the wait for its record runs on (monotonic unless a test moves it). */
  readonly clock: Clock;
  /** For a partner words carry to: my give walks to where it waits. Absent (the chat mod), a partner out of sight is not walked to. */
  readonly walk?: WalkToWaiter;
}

/** The count of an item the partner's record shows beyond my credit (0 when it holds no such trade). */
const shownOf = (witness: PartnerWitness | undefined, item: string): number => witness?.unclaimed()?.find((r) => r.item === item)?.count ?? 0;

/** No toss gets to the partner where it stands (its height, a wall between): a partner of this brain is told once, and walks to me in its wait. */
export function tellUnreachable(result: SkillResult, witness: PartnerWitness | undefined): void {
  if (result.status === "failed" && result.reason === "recipient_unreachable") witness?.cannotReach();
}

/** `items` less what `covered` answers for each (asked once an item), the covered ones left out. */
const less = (items: readonly ItemCount[], covered: (entry: ItemCount) => number): ItemCount[] =>
  items.flatMap((entry) => {
    const rest = entry.count - covered(entry);
    return rest > 0 ? [{ item: entry.item, count: rest }] : [];
  });

/** Credits what the partner's record already shows received (an earlier toss it took after the wait) and returns what is still to give. */
function claimShown(items: readonly ItemCount[], witness: PartnerWitness | undefined, credit: TakenCredit | undefined): ItemCount[] {
  return less(items, ({ item, count }) => {
    const shown = Math.min(count, shownOf(witness, item));
    if (shown > 0) credit?.({ item, count: shown });
    return shown;
  });
}

/** The toss of `unseen` more than the `seen` items a packet showed taken, of which the partner's record showed `before` already. */
interface Unseen { readonly item: string; readonly seen: number; readonly unseen: number; readonly before: number }

/**
 * How many of the unseen items the partner's own record shows received, looked at once a second for `UNCONFIRMED_WAIT_MS` on the
 * clock (its credit comes from its poll tick, 0.4 s after a toss at the best, a throttled 2 s while it only watches). Null when
 * the partner holds no record to ask (a player, or the board lost it): the caller keeps today's credit.
 */
async function partnerShows(context: SkillContext, witness: PartnerWitness | undefined, back: GetBack | undefined, o: Unseen): Promise<number | null> {
  if (witness === undefined) return null;
  const { clock } = witness;
  const deadline = clock.now() + UNCONFIRMED_WAIT_MS;
  for (;;) {
    const record = witness.unclaimed();
    if (record === null) return null;
    const shown = Math.min(o.unseen, Math.max(0, (record.find((r) => r.item === o.item)?.count ?? 0) - o.before - o.seen));
    if (shown >= o.unseen || clock.now() >= deadline || context.signal.aborted || back?.stillDue() === false) return shown;
    await clock.sleep(AWAIT_POLL_MS, context.signal);
  }
}

/** What cuts a hand-off's drop: any stop of `signal` but a situation's, and `finishing` (shutdown). */
function dropCut(signal: AbortSignal, finishing: AbortSignal): AbortSignal {
  const cut = new AbortController();
  const stop = (): void => { if (signal.reason !== SITUATION_STOP) cut.abort(signal.reason); };
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return AbortSignal.any([cut.signal, finishing]);
}

/**
 * How a give ends once its way to the partner missed (`missed`) and the partner's chest was tried: a chest that took
 * nothing only adds its reason, so what counts a try stays what the way itself counted.
 */
function orChest(missed: Extract<HandoffResult, { readonly detail: string }>, chest: ChestResult | "in_view" | null): HandoffResult {
  if (chest === null || chest === "in_view") return missed;
  return "tookNothing" in chest ? { ...missed, detail: `${missed.detail}; ${chest.detail}` } : chest;
}

/** Puts my side into the partner's chest ({@link leaveInChest}); `known`: the chest it named before, for when it names none now. */
type ByChest = (known?: Position | null) => Promise<ChestResult | "in_view" | null>;

const unlessInView = (chest: ChestResult | "in_view" | null): ChestResult | null => (chest === "in_view" ? null : chest);

/**
 * How a give to a partner out of sight ends before any toss: the closer of the spot it told and its chest is tried first
 * (as close: the spot), and the other when that one misses. When both miss it ends as the walk did. Null: toss, also when
 * the partner came into view on either way.
 */
async function walkOrChest(context: SkillContext, partner: string, witness: PartnerWitness | undefined, byChest: ByChest, closed: AbortSignal | undefined): Promise<HandoffResult | null> {
  const here = await context.runtime.status();
  const spot = witness?.walk?.spot() ?? null;
  if (witness?.walk === undefined || spot === null) return unlessInView(await byChest());
  const chest = findPlayer(here, partner)?.position != null ? null : await witness.chest?.find(here) ?? null;
  const chestFirst = chest !== null && distanceBetween(here.position, chest) < distanceBetween(here.position, spot);
  const missed = chestFirst ? await byChest(chest) : null;
  if (missed === "in_view") return null;
  if (missed !== null && !("tookNothing" in missed)) return missed;
  const walked = await walkToWaiter(context, partner, witness.walk, closed);
  if (walked === null) return missed === null ? unlessInView(await byChest(chest)) : null;
  if (walked.status !== "not_there" && !("walk" in walked)) return walked;
  const left = missed ?? await byChest(chest);
  return left === "in_view" ? null : orChest(walked, left);
}

/** A give that did not go through: the stop that came while it finished is honoured now that the credit is written (no try counted). */
const unlessStopped = (context: SkillContext, result: HandoffResult): HandoffResult => (context.signal.aborted ? { status: "stopped" } : result);

/**
 * What is still to give before a retake fetches or tosses, or how the give ends with nothing more to do: first what a
 * deposit the server never answered did (until that is known nothing is given, or it could be given twice), then what the
 * partner's record shows received since the last give ended.
 */
async function dueNow(context: SkillContext, partner: string, items: readonly ItemCount[], witness: PartnerWitness | undefined, credit: TakenCredit | undefined): Promise<ItemCount[] | HandoffResult> {
  const earlier = witness?.chest === undefined ? [] : await countUnanswered(context, partner, witness.chest, credit);
  if ("status" in earlier) return earlier;
  const due = less(items, ({ item }) => earlier.find((entry) => entry.item === item)?.count ?? 0);
  if (due.length === 0) return { status: "done", detail: `left ${sideText(items)} in ${partner}'s chest (the server confirms it now)` };
  const left = claimShown(due, witness, credit);
  return left.length === 0 ? { status: "done", detail: `gave ${sideText(items)} to ${partner} (their record shows it received)` } : left;
}

/** What an end before the entry `at` of my side says of what was handed. */
const nothingGiven = (at: number): string => `nothing ${at === 0 ? "" : "more "}given`;

/** How a give ends when the trade ended before the entry `at` of my side was handed over. */
const tradeOver = (at: number): HandoffResult => ({ status: "failed", detail: `the trade is over: ${nothingGiven(at)}` });

/** How a give ends before the entry `at` when the partner says it can take no goods; null while it can, and for a player. */
function shutEnd(witness: PartnerWitness | undefined, partner: string, at: number): ShutResult | null {
  const why = witness?.blocked?.() ?? null;
  return why === null ? null : { status: "failed", detail: `${partner} ${why}: ${nothingGiven(at)}`, reason: "recipient_busy", cannotTake: why };
}

/** A drop of the entry `at` of my side still due (`left`) that did not go through, with what `giveTo` answered. */
interface MissedDrop {
  readonly context: SkillContext;
  /** What the pick-back of a cut toss runs under: a stop of `context` waits for it. */
  readonly toss: SkillContext;
  readonly partner: string;
  readonly left: readonly ItemCount[];
  readonly at: number;
  readonly result: SkillResult;
  readonly droppedAt: Position | null;
  readonly witness: PartnerWitness | undefined;
  readonly back: GetBack | undefined;
  /** Puts what is still due into the partner's chest. */
  readonly byChest: (due: readonly ItemCount[]) => Promise<ChestResult | "in_view" | null>;
}

/** How my give ends after a drop that did not go through: a cut toss is looked for, else the partner's chest is tried. */
async function endMissedDrop({ context, toss, partner, left, at, result, droppedAt, witness, back, byChest }: MissedDrop): Promise<HandoffResult> {
  const { item, count } = left[at]!;
  // Read first: a partner that shut itself in is told nothing and no try counts. A cut toss was made, so it keeps the cut end.
  const shut = droppedAt === null ? shutEnd(witness, partner, at) : null;
  if (shut !== null) return unlessStopped(context, shut);
  tellUnreachable(result, witness);
  if (droppedAt !== null) {
    // A cut toss that left the bag short is looked for once. Whatever that finds, the give ends cut, and nothing is
    // credited from the bag (the reflex builds with trade blocks): their record says what they got.
    await pickBackCount(toss, partner, item, count, droppedAt);
    return unlessStopped(context, result);
  }
  if (back?.stillDue() === false) return unlessStopped(context, tradeOver(at));
  // The partner may have walked out of sight while I came: nothing of this item was tossed. A body the reflex holds goes nowhere.
  return result.status === "failed" && result.reason !== "body_taken" ? unlessLeftView(context, partner, witness, orChest(result, await byChest(left.slice(at)))) : result;
}

/**
 * A give still failed after the chest, to a partner out of view by now whose spot the give can walk to: ended as a cut one,
 * so no try counts and it is taken again by that walk. A busy end counts no try as it is; a look that fails leaves the failed try.
 */
async function unlessLeftView(context: SkillContext, partner: string, witness: PartnerWitness | undefined, ended: HandoffResult): Promise<HandoffResult> {
  if (ended.status !== "failed" || ended.reason === "recipient_busy" || (witness?.walk?.spot() ?? null) === null) return ended;
  const now = await context.runtime.status().catch(() => null);
  if (now === null || findPlayer(now, partner)?.position != null) return ended;
  return { status: "failed", detail: `${ended.detail}; ${partner} went out of view`, reason: "body_taken" };
}

async function giveMySide(context: SkillContext, partner: string, items: readonly ItemCount[], finishing: AbortSignal, credit?: TakenCredit, back?: GetBack, witness?: PartnerWitness): Promise<HandoffResult> {
  // From a toss to its credit (the drop under a situation's stop, the pick-back, the wait for their record) a stop waits: nothing is given twice.
  const toss: SkillContext = { ...context, signal: finishing };
  const dropSignal = dropCut(context.signal, finishing);
  const left = await dueNow(context, partner, items, witness, credit);
  if (!Array.isArray(left)) return left;
  const short = await shortOf(context, partner, left);
  if (short.length > 0) {
    // Not before the first look: a give that is not short never fetches. Once only, and only while the trade is open.
    const lacking: SkillResult | null = back === undefined ? { status: "failed", detail: `I no longer carry ${sideText(short)}`, reason: "items_gone" } : await getBackShort(context, partner, short, back, (witness?.walk?.spot() ?? null) !== null);
    if (context.signal.aborted) return { status: "stopped" };
    if (lacking !== null) return lacking;
  }
  // The walks of a hand-off are no skill steps: my small home's closed doorway opens here, as `runStep` would open it.
  if (await openHomeDoorway(context, { skill: "go_to_player", player: partner }) === "stopped") return { status: "stopped" };
  const byChest = async (due: readonly ItemCount[], known: Position | null = null): Promise<ChestResult | "in_view" | null> => witness?.chest === undefined || back?.stillDue() === false ? null : leaveInChest(context, partner, due, witness.chest, { known, ...(credit !== undefined && { credit }), ...(back?.closed !== undefined && { closed: back.closed }), ...(witness.log !== undefined && { log: witness.log }) });
  const before = await walkOrChest(context, partner, witness, (known) => byChest(left, known), back?.closed);
  if (before !== null) return before;
  const unconfirmed: ItemCount[] = [];
  let sure = true;
  for (const [at, { item, count }] of left.entries()) {
    if (context.signal.aborted) return { status: "stopped" };
    // The partner may end the trade while an item is on its way: the next item stays in the bag.
    if (back?.stillDue() === false) return tradeOver(at);
    const before = shownOf(witness, item);
    const { result, taken, settled, droppedAt, others } = await giveTo(context, partner, item, count, { ...back, dropSignal, stillDue: () => back?.stillDue() !== false && shutEnd(witness, partner, at) === null });
    if (result.status !== "done") return endMissedDrop({ context, toss, partner, left, at, result, droppedAt, witness, back, byChest });
    const seen = Math.min(count, taken ?? 0);
    // A runtime that names no recipient says nothing; for a player that stays a credit, for a partner of this brain it is a toss to confirm.
    if (seen >= count || (taken === null && witness === undefined)) {
      credit?.({ item, count });
      continue;
    }
    // The server sends no packet for every pickup (a partial one into a nearly full inventory): the count seen is no proof of what is left, the pick-back is.
    // A pick-back that throws (the body down) keeps what a packet showed taken: it is theirs.
    const pickBack = await pickBackCount(toss, partner, item, count, droppedAt).catch((error: unknown) => { if (seen > 0) credit?.({ item, count: seen }); throw error; });
    // A pick-back that did not look properly says nothing about the unseen rest: only what packets showed taken is credited, the give stays due.
    if (!("back" in pickBack) || finishing.aborted) {
      if (seen > 0) credit?.({ item, count: seen });
      if (finishing.aborted) return { status: "stopped" };
      return unlessStopped(context, "unknown" in pickBack
        ? { status: "failed", detail: `could not pick back the ${item} ${partner} may not have taken (${pickBack.unknown})` }
        : { status: "failed", detail: `the pick-back of the ${item} ${partner} may not have taken was cut`, reason: "body_taken" });
    }
    const { back: pickedBack } = pickBack;
    if (pickedBack > 0) {
      if (count - pickedBack > 0) credit?.({ item, count: count - pickedBack });
      return unlessStopped(context, notTaken(partner, { item, count: pickedBack }));
    }
    // Nothing came back and no packet showed all taken: a partner of this brain says in its own record, a player is believed.
    const shown = await partnerShows(toss, witness, back, { item, seen, unseen: count - seen, before });
    if (shown === null && (others ?? []).length === 0) {
      witness?.log?.(`trade: ${partner}'s record of the trade cannot be read; the toss of ${item} counts as for a player`);
      credit?.({ item, count });
      unconfirmed.push({ item, count });
      sure &&= settled;
      continue;
    }
    // No record to read, but someone else was seen to pick the toss up: what the partner was not seen to take is not theirs.
    const got = seen + (shown ?? 0);
    if (got > 0) credit?.({ item, count: got });
    if (finishing.aborted) return { status: "stopped" };
    if (shown !== null && back !== undefined && !back.stillDue()) return unlessStopped(context, { status: "failed", detail: `the trade is over: ${partner}'s record shows ${shown} of the ${count - seen} ${item} not seen taken` });
    if (got < count) return unlessStopped(context, notSeenTaken(partner, { item, count: count - got }, others));
  }
  const doubt = sure ? "none of it came back" : "the server had not said whether they took it";
  return { status: "done", detail: `gave ${sideText(items)} to ${partner}${unconfirmed.length > 0 ? ` (${sideText(unconfirmed)} not confirmed taken: ${doubt})` : ""}` };
}

type PickBack = { readonly back: number } | { readonly unknown: string } | { readonly interrupted: true };

/**
 * How many of the item the pick-up around the toss spot got back after a toss that was not all seen taken (carried
 * after minus carried before). Nothing seen, or every item seen gone before it got there, means taken (the caller asks the partner's record first when the partner is a character of this brain). Unknown when it
 * could not look (no toss spot, an item it could not reach or had no room for, no evidence); interrupted when the
 * reflex had the body (`bodyTaken`): no give failure.
 */
async function pickBackCount(context: SkillContext, partner: string, item: string, left: number, at: Position | null): Promise<PickBack> {
  if (at === null) return { unknown: "the toss result named no spot" };
  const before = carriedOf((await context.runtime.status()).inventory, item);
  const outcome = await context.body.act("pick_up_items", { item, x: at.x, y: at.y, z: at.z, radius: PICK_BACK_RADIUS }, `Pick up the ${item} ${partner} did not take.`, { signal: context.signal });
  if (context.signal.aborted) return { back: 0 };
  if (outcome.preempted || bodyTaken(outcome)) return { interrupted: true };
  const back = Math.min(left, Math.max(0, carriedOf((await context.runtime.status()).inventory, item) - before));
  if (back > 0 || outcome.status === "succeeded") return { back };
  const fates = sightingOutcomes(outcome.result);
  const why = outcome.error ?? `pick_up_items ${outcome.status}`;
  if (fates === null) return { unknown: why };
  const stuck = fates.find((fate) => fate !== "collected" && fate !== "gone_unconfirmed");
  return stuck === undefined ? { back } : { unknown: `${stuck}: ${why}` };
}

/** What became of each item the pick-up saw (`pickup.sightings[].outcome`); null when the result names no sightings. */
function sightingOutcomes(result: Readonly<Record<string, unknown>> | undefined): string[] | null {
  const sightings = (result?.pickup as { sightings?: unknown } | undefined)?.sightings;
  return Array.isArray(sightings) ? sightings.map((s) => String((s as { outcome?: unknown }).outcome)) : null;
}

const notSeenTaken = (partner: string, left: ItemCount, others: readonly string[] = []): SkillResult =>
  ({ status: "failed", detail: `${partner} has not got ${sideText([left])}: ${others.length > 0 ? `${others.join(" and ")} picked up the toss` : "the toss was not seen taken"}`, reason: "not_taken" });

const notTaken = (partner: string, left: ItemCount): SkillResult =>
  ({ status: "failed", detail: `${partner} did not take ${sideText([left])}`, reason: "not_taken" });

/** The context's skills with what my dug doorway gives back also added to `dug`. */
const noted = (context: SkillContext, dug: ItemCount[]): SkillContext => ({ ...context, dugBack: (items, carried) => { dug.push(...items); context.dugBack?.(items, carried); } });

/**
 * Walks back to where an earlier pick-up was cut. Null: the collect goes on (also after a walk that failed: it picks up
 * from where she stands and says what it finds); else how the collect ends.
 */
async function walkBackToSpot(context: SkillContext, spot: Position): Promise<SkillResult | null> {
  const from = (await context.runtime.status()).position;
  const outcome = await context.body.act("navigate", { ...navigateInput(spot, GO_TO_RANGE), ...holeWalkField(from, context.shelter?.()) }, "Walk back to where the pick-up was cut.", { signal: context.signal });
  if (context.signal.aborted) return { status: "stopped" };
  if (outcome.preempted || bodyTaken(outcome)) return { status: "failed", detail: `the walk back to the pick-up was cut: ${outcome.error ?? `navigate ${outcome.status}`}`, reason: "body_taken" };
  return null;
}

/**
 * Picks up each item of their side around me, after walking back to `spot` when an earlier pick-up was cut there. An item
 * counts picked when the pick-up succeeded or the bag holds more of it than before the call (items walked over while a
 * pick-up reported a failure); the others are named in the failure. What my own dug doorway gives back is none of theirs.
 */
async function collectTheirSide(context: SkillContext, items: readonly ItemCount[], spot: Position | undefined): Promise<SkillResult> {
  const picked: ItemCount[] = [];
  const failures: string[] = [];
  const dug: ItemCount[] = [];
  const atStart = (await context.runtime.status()).inventory;
  if (await openHomeDoorway(noted(context, dug), { skill: "recover_items" }) === "stopped") return { status: "stopped" };
  const walked = spot === undefined ? null : await walkBackToSpot(context, spot);
  if (walked !== null) return walked;
  for (const wanted of items) {
    const { item } = wanted;
    const own = dug.filter((back) => back.item === item).reduce((sum, back) => sum + back.count, 0);
    // With blocks of my own among them, or after a walk back over the drops, the count runs from before: a drop may reach the bag before this pick-up.
    const before = own > 0 || spot !== undefined ? carriedOf(atStart, item) + own : carriedOf((await context.runtime.status()).inventory, item);
    const outcome = await context.body.act("pick_up_items", { item, radius: COLLECT_RADIUS }, `Pick up the ${item} the partner of my trade gave me.`, { signal: context.signal });
    if (context.signal.aborted) return { status: "stopped" };
    const gained = carriedOf((await context.runtime.status()).inventory, item) - before;
    if (gained > 0) picked.push({ item, count: Math.min(wanted.count, gained) });
    // The survival reflex had the body before anything came in: the collect is tried again later, its partner is not at fault.
    else if (outcome.preempted || bodyTaken(outcome)) return { status: "failed", detail: `the pick-up of ${item} was cut: ${outcome.error ?? `pick_up_items ${outcome.status}`}`, reason: "body_taken" };
    else if (outcome.status !== "succeeded") failures.push(`${item}: ${outcome.error ?? `pick_up_items ${outcome.status}`}`);
    else if (own === 0) picked.push(wanted);
    else failures.push(`${item}: no more came in than my own doorway's blocks`);
  }
  if (failures.length === 0) return { status: "done", detail: `picked up ${sideText(picked)} around me` };
  return { status: "failed", detail: `${picked.length > 0 ? `picked up ${sideText(picked)}, but not ` : "picked up nothing: "}${failures.join("; ")}` };
}

export interface AwaitOptions {
  /** Whether the partner's payment is still to come (the trade controller's reading). */
  readonly stillAwaiting: () => boolean;
  /** How the trade ended when the wait is over (`cancelled: Finn cancelled`), null while it stands or once it is paid. */
  readonly endedAs: () => string | null;
  readonly clock: Clock;
  /** The wait ends failed after this long on the clock, whatever else happens. */
  readonly maxMs: number;
  /** Farther than this from the partner at a look, the wait walks up to them (not with `tellSpot`). */
  readonly openingDistance: number;
  /** True once when the giver said it cannot reach me where I stand (a partner of this brain): the wait walks to the giver, once. */
  readonly askedToCome?: () => boolean;
  /** For a partner words carry to: the wait tells it where I stand and stays there, since only the giver walks. */
  readonly tellSpot?: (at: Position) => void;
  /** The ms left of the pay-back time once the giver said it is on its way, else null: the wait then lasts that long. */
  readonly comingMs?: () => number | null;
  /** Why the partner that owes cannot bring its side now (`is sheltering until day`), else null: the wait then ends, told once, and my work goes on. */
  readonly partnerBusy?: () => string | null;
}

const waitText = (ms: number): string => (Number.isInteger(ms / MINUTE_MS) ? `${ms / MINUTE_MS} min` : `${Math.round(ms / 1000)} s`);

/** The spot I told the partner, and when to look again whether I have left it. */
interface ToldSpot {
  readonly at: Position;
  readonly lookAt: number;
}

/**
 * Tells the partner where I wait, once per retake wait: one that started again since has forgotten it. The spot stays the
 * one told until I stand {@link REWALK_MOVED} blocks from it (a mob pushed me, a respawn). A status read that fails (a
 * runtime restarting) is tried at the next look.
 */
async function tellWhereIStand(context: SkillContext, tellSpot: (at: Position) => void, clock: Clock, told: ToldSpot | null): Promise<ToldSpot | null> {
  if (told !== null && clock.now() < told.lookAt) return told;
  const snapshot = await context.runtime.status().catch(() => null);
  if (snapshot === null) return told;
  const at = told === null || manhattan(told.at, snapshot.position) >= REWALK_MOVED ? snapshot.position : told.at;
  tellSpot(at);
  return { at, lookAt: clock.now() + RETAKE_AFTER_MS };
}

/**
 * Waits for a partner who owes their side (they pay first, or I paid first): a look every second until the payment is
 * credited or the bound on the clock. A partner words carry to (`tellSpot`) is told where I stand, and I stay there.
 * Any other partner is walked up to whenever it stands farther than the opening distance at a look, and somewhere new
 * (a failed walk is no end: the partner may come to hand over).
 */
export async function awaitTheirSide(context: SkillContext, partner: string, o: AwaitOptions): Promise<SkillResult> {
  const stopped: SkillResult = { status: "stopped" };
  const started = o.clock.now();
  let deadline = started + o.maxMs;
  let told: ToldSpot | null = null;
  let walkedTo: Position | null | undefined;
  while (o.stillAwaiting()) {
    if (context.signal.aborted) return stopped;
    const busy = o.partnerBusy?.() ?? null;
    if (busy !== null) return { status: "done", detail: `${partner} ${busy}: the trade stays and they hand over their side after; go on with your work` };
    const comingMs = o.comingMs?.() ?? null;
    if (comingMs !== null) deadline = Math.max(deadline, o.clock.now() + comingMs);
    if (o.clock.now() >= deadline) return { status: "failed", detail: `${partner} did not give within ${waitText(deadline - started)}` };
    if (o.tellSpot !== undefined) told = await tellWhereIStand(context, o.tellSpot, o.clock, told);
    if (o.askedToCome?.() === true) {
      await runStep({ skill: "go_to_player", player: partner }, context);
      told = null; // it moved: the new spot is told at the next look
    }
    if (o.tellSpot === undefined) walkedTo = await walkIfFarOrMoved(context, partner, o.openingDistance, walkedTo);
    if (!context.signal.aborted) await o.clock.sleep(AWAIT_POLL_MS, context.signal);
  }
  if (context.signal.aborted) return stopped;
  const over = o.endedAs();
  return over === null ? { status: "done", detail: "they gave" } : { status: "failed", detail: `the trade ended (${over}) before ${partner} gave` };
}

/** Walks to the partner when they are farther than `openingDistance` and stand somewhere other than the spot of the last walk (`undefined`: no walk yet). Returns the spot walked to. */
async function walkIfFarOrMoved(context: SkillContext, partner: string, openingDistance: number, walkedTo: Position | null | undefined): Promise<Position | null | undefined> {
  const snapshot = await context.runtime.status().catch(() => null); // a runtime restarting under a poll: no walk this time, the wait goes on
  if (snapshot === null) return walkedTo;
  const there = findPlayer(snapshot, partner)?.position ?? null;
  if (there !== null && manhattan(snapshot.position, there) <= openingDistance) return walkedTo;
  const sameSpot = walkedTo !== undefined && (there === null ? walkedTo === null : walkedTo !== null && manhattan(walkedTo, there) < REWALK_MOVED);
  if (sameSpot) return walkedTo;
  await runStep({ skill: "go_to_player", player: partner }, context);
  return there;
}

/**
 * Runs one hand-off: a hand-over for each entry of my side (`credit` hears what the partner took), `pick_up_items` around
 * me for each entry of theirs, or a walk to my chest for what they left there. `finishing`: what a toss and its credit run
 * under; a stop of `context` waits for them.
 */
export function runHandoff(context: SkillContext, h: Exclude<Handoff, { kind: "await" }>, credit?: TakenCredit, back?: GetBack, witness?: PartnerWitness, finishing: AbortSignal = context.signal): Promise<HandoffResult> {
  if (h.kind === "fetch") return fetchLeft(context, h);
  return h.kind === "give" ? giveMySide(context, h.partner, h.items, finishing, credit, back, witness) : collectTheirSide(context, h.items, h.spot);
}
