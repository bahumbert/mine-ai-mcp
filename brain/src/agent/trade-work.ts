// The own-goal work that talks and trades: a hand-off of a trade, a chat with a partner, a trade routine, and what the goal draw knows of trading.
import { activityChances, availableActivities, drawTwo, withAgreed, type ActivityChance } from "../activity-draw.ts";
import type { Activity } from "../activities.ts";
import type { Body } from "../body.ts";
import { BodyDown } from "../body-down.ts";
import { pickPartner, socialise, type SocialiseDeps } from "../conversation/socialise.ts";
import type { ConversationController } from "../conversation/controller.ts";
import type { TradeBoard } from "../relations/board.ts";
import { withMaterialsKept } from "../gathering/materials-kept.ts";
import { elapsedSince, monotonicNow } from "../monotonic-clock.ts";
import type { OpportunityFacts } from "../opportunities.ts";
import { personaSkills } from "../persona.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { houseBillItems } from "../building/house-facts.ts";
import { describeHandoff, handoffKey, type Handoff } from "../relations/handoff.ts";
import { carriedOf, heldKinds, type OwedItem } from "../relations/items.ts";
import { NO_STOCK, ownChestWith, withStored, type OwnStock } from "../relations/own-chests.ts";
import type { OwnWork } from "../relations/own-work.ts";
import { acquaintance } from "../relations/record.ts";
import { AGREED_STATES } from "../relations/trade.ts";
import { acquaintancesOnline, tradeHint, type AskedBot, type TradeHint } from "../relations/trade-hint.ts";
import { agreedDetail, anyoneWant, carriedNames, heardNeeds, houseTradePlan, partnersInReach, TradeAsks, OPENING_WAIT_MS, tradeNeedsFacts, tradeRoutine, tradingShare, withTrading, withoutRefusedTrading, type HouseNeed, type TradeWant, type TradingShare, type TurnedDown } from "../relations/trading.ts";
import { askAnyone, ASK_OPEN_MS, closeAsked, type AskAnyoneDeps } from "../relations/ask-all.ts";
import { namesWord } from "../llm-mind.ts";
import type { HeldStock } from "../gathering/chest-stock.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import { myOpenNeeds, type HelpHost } from "../village/help.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { lastOfPlay, minutesByActivity, minutesForDraw } from "../time-spent.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { AgentOptions } from "../agent.ts";
import type { TradePlaces } from "./talk-setup.ts";
import { shelterNightOf, type SituationKind } from "./situations.ts";
import { underSituation } from "./stack.ts";
import { errandStep } from "./trade-errand.ts";
import { keepOwedFood } from "./owed-food-keeper.ts";
import { SET_ASIDE, type Work } from "./work.ts";
import type { Step } from "../actions.ts";

/** A player heard this recently (ms) can be gone and chat with. */
const PARTNER_HEARD_MS = 10 * 60_000;
/** A step shorter than this is not worth a memory note (it still counts until the brain stops). */
const MIN_RECORDED_MS = 5_000;

/** What the talking and trading work reads from the agent it belongs to. `runSignal` is a getter: `Agent.run` replaces the signal at start. */
export interface TradeWorkHost {
  readonly options: AgentOptions;
  readonly body: Body;
  readonly memory: AgentMemory;
  readonly stack: Work[];
  readonly talks: ConversationController | null;
  readonly relations: AgentRelations | null;
  /** Its part in the village, for the work a member covers (the draw leaves it out); null without one. */
  readonly village: { coveredWork(snapshot: BotSnapshot): ReadonlySet<Activity>; agreedWork(snapshot: BotSnapshot): Activity | null; playerInView(snapshot: BotSnapshot): string | null } | null;
  /** What it asks its village for is read from here; absent without a village. */
  readonly help?: Pick<HelpHost, "board" | "self">;
  readonly own: OwnWork;
  readonly asks: TradeAsks;
  readonly tradePlaces: TradePlaces;
  /** When this agent started (wall clock): the window of trading's share of the time begins here, so a restart starts it again. */
  startedAt(): number;
  /** When each player (lower case) last said anything. */
  readonly lastHeard: ReadonlyMap<string, number>;
  readonly state: { readonly onlineNames: readonly string[] };
  /** Its last own objective, when it failed. */
  lastFailed(): { readonly objective: string; readonly reason: string } | null;
  activity(): string;
  runSignal(): AbortSignal;
  journalState(step: string | null): void;
  finish(work: Work, outcome: "done" | "failed", detail: string): void;
}

/** Who it could go and chat with: the other agents and the players heard in the last {@link PARTNER_HEARD_MS}, not itself. */
export function partners(host: TradeWorkHost): string[] {
  if (host.talks === null) return [];
  const self = host.options.persona.username.toLowerCase();
  const heard = [...host.lastHeard].filter(([, at]) => elapsedSince(at) <= PARTNER_HEARD_MS).map(([name]) => host.state.onlineNames.find((online) => online.toLowerCase() === name) ?? name);
  const seen = new Set<string>([self]);
  return [...host.options.otherAgents.names(), ...heard].filter((name) => {
    if (seen.has(name.toLowerCase())) return false;
    seen.add(name.toLowerCase());
    return true;
  });
}

/** Who a socialising objective may go to: the partners, and the player it could invite to its land who is in view. */
function socialPartners(host: TradeWorkHost, snapshot: BotSnapshot): string[] {
  const known = partners(host);
  const player = host.village?.playerInView(snapshot) ?? null;
  return player === null || known.some((name) => name.toLowerCase() === player.toLowerCase()) ? known : [...known, player];
}

/**
 * Who it can ask for a trade now: a bot reached at any distance (task 3b's rule) when it is in view or an acquaintance online;
 * anyone else within `relations.seekReach`, never beyond what a line carries (the talk range) so the routine can call them.
 */
function askable(host: TradeWorkHost, snapshot: BotSnapshot): string[] {
  const { persona, localizedChat } = host.options;
  const reach = Math.min(persona.settings.relations.seekReach, localizedChat?.range ?? persona.settings.conversation.stayingDistance);
  return partnersInReach(partners(host), snapshot, reach, {
    anyDistance: (name) => host.relations?.reachesAnyDistance(name) === true,
    knows: (name) => acquaintance(host.relations?.book.get(name) ?? null),
    told: (name) => (host.relations?.toldPlaceOf(name) ?? null) !== null,
  });
}

/** What the goal draw is given: the chances, the two drawn, and what the opportunities know of trading. */
export interface GoalDraw {
  readonly chances: readonly ActivityChance[];
  readonly drawn: readonly Activity[];
  readonly trading: Pick<OpportunityFacts, "tradeNeeds" | "tradeHint" | "heardNeeds">;
  readonly time: ReturnType<typeof minutesByActivity>;
}

/** The goal draw's side of trading: what is known before the draw, and the draw itself. */
export interface GoalTrade {
  readonly partners: readonly string[];
  /** An acquaintance can be named: the house's materials worth a trade are worth working out. */
  readonly asksHouse: boolean;
  /** `answering`: the items that answer an open need no trade goes beside (`trade-held-back.ts`); null with none open. */
  draw(caringNeeds: number, house: readonly HouseNeed[], answering: ReadonlySet<string> | null): Promise<GoalDraw>;
}

export function goalTrade(host: TradeWorkHost, snapshot: BotSnapshot): GoalTrade {
  return {
    partners: partners(host),
    asksHouse: acquaintancesOnline(host.relations?.book.records() ?? [], snapshot, isBot(host)).length > 0,
    draw: (caringNeeds, house, answering) => drawGoal(host, snapshot, caringNeeds, house, answering),
  };
}

/** A bot of this brain that words carry to (`AgentRelations.reachesAnyDistance`): never a player, never with the chat mod. */
const isBot = (host: TradeWorkHost) => (name: string): boolean => host.relations?.reachesAnyDistance(name) === true;

/** What agreed or held trades keep back now: no offer or hint counts it. */
const owedNow = (host: TradeWorkHost): readonly OwedItem[] => host.relations?.trades.owed() ?? [];

/** The trade hint for `wants` from its own records and sight. */
function acquaintanceHint(host: TradeWorkHost, snapshot: BotSnapshot, wants: readonly TradeWant[]): TradeHint | undefined {
  const { relations, asks } = host;
  if (relations === null) return undefined;
  return tradeHint({
    records: relations.book.records(), snapshot, asks, isBot: isBot(host), bill: offerBill(host), owed: owedNow(host), wants,
    now: monotonicNow(), wallNow: Date.now(), scoring: relations.book.scoring,
    forgetMinutes: host.options.persona.settings.relations.offersForgetMinutes,
  });
}

/** The acquaintances a hint would name for `want` now, or undefined while trading is closed or there is nobody to ask. */
export function acquaintancesFor(host: TradeWorkHost, snapshot: BotSnapshot, want: TradeWant): readonly AskedBot[] | undefined {
  return tradingOpen(host, snapshot) ? acquaintanceHint(host, snapshot, [want])?.ask : undefined;
}

/**
 * The activities open to the draw: trading is left out while every partner it can ask (`inReach`) refused lately, its
 * objectives keep failing, or it has had its `share` of the time.
 */
function openActivities(host: TradeWorkHost, snapshot: BotSnapshot, caringNeeds: number, inReach: readonly string[], share: TradingShare): Activity[] {
  const { persona } = host.options;
  const others = partners(host);
  const company = socialPartners(host, snapshot); // chatting also counts the player in view it could invite
  return withoutRefusedTrading(availableActivities(personaSkills(persona, host.memory.farmOffered()), snapshot, others, caringNeeds, company), others, host.asks, monotonicNow(), share, inReach);
}

/** Whether trading can be taken on now, by the draw's own test: what its near chests held at the last read is there to trade with too. */
function tradingOpen(host: TradeWorkHost, snapshot: BotSnapshot): boolean {
  if (host.talks === null || host.relations === null) return false;
  const share = tradingShare(lastOfPlay(host.memory.times), Date.now(), host.startedAt());
  const tradable = withStored(snapshot.inventory, host.relations.trades.holdings.noted().near);
  return openActivities(host, { ...snapshot, inventory: tradable }, 0, askable(host, snapshot), share).includes("trading");
}

/** The activities the goal tier is shown and the two drawn by their chances (spec 2026-10-09-activity-draw), with trading drawn only when a partner can be asked. */
async function drawGoal(host: TradeWorkHost, snapshot: BotSnapshot, caringNeeds: number, house: readonly HouseNeed[], answering: ReadonlySet<string> | null): Promise<GoalDraw> {
  const { persona } = host.options;
  const stock = await host.relations?.ownStock(snapshot) ?? NO_STOCK;
  const hour = lastOfPlay(host.memory.times);
  const time = minutesByActivity(hour);
  // What it feels like doing now (spec 2026-10-09-activity-draw): two activities drawn by their chances, which count
  // the hour's time spent *for* each, not the kind of work the body did.
  const spent = new Map(minutesForDraw(hour).map(({ activity, minutes }) => [activity, minutes]));
  // Trading is not drawn while every partner refused lately: it would only fail "no one to trade with".
  // Nor while it has taken its share of the time since the agent started (relations/trading.ts `MAX_SHARE`).
  const share = tradingShare(hour, Date.now(), host.startedAt());
  // Nor while there is nobody it can ask.
  const inReach = askable(host, snapshot);
  // Something to trade with lies in the bag or in her own near chests; what any of her chests holds is no need.
  const tradable = withStored(snapshot.inventory, stock.near);
  const own = ownInventory(snapshot, stock);
  const available = openActivities(host, { ...snapshot, inventory: tradable }, caringNeeds, inReach, share);
  const chances = activityChances(available, persona.preferences, persona.settings.feelingMultipliers, (activity) => spent.get(activity) ?? 0);
  // Getting an item failed lately: trading takes the second place while someone has not refused it yet.
  host.asks.dropRefused(partners(host), monotonicNow());
  host.asks.needs.setHouse(house);
  const asked = askedOfVillage(host);
  const needs = host.asks.needs.current(monotonicNow(), own).filter((item) => !asked.has(item));
  // With a need no trade goes beside, a bot is asked only for what answers it. With the chat mod nothing changes.
  const held = host.options.localizedChat === undefined ? answering : null;
  const wants = host.asks.needs.wanted(monotonicNow(), own).filter(({ item }) => !asked.has(item) && (held === null || held.has(item)));
  const hint = available.includes("trading") ? acquaintanceHint(host, { ...snapshot, inventory: tradable }, wants) : undefined;
  // A partner in reach said it needs something she has near: a trade to offer, trading takes the second place for it too.
  // What the house under construction keeps is no offer.
  const bill = offerBill(host);
  const heard = heardNeeds(host.relations?.book.records() ?? [], tradable, { now: monotonicNow(), wallNow: Date.now() }, persona.settings.relations.offersForgetMinutes, { asks: host.asks, partners: inReach, owed: owedNow(host) }).filter((need) => !bill.includes(need.item));
  // Bots are named by the hint, as acquaintances only; the "could not get" line is for players (with the chat mod, everyone).
  const players = inReach.filter((name) => !isBot(host)(name));
  // A need takes trading's second place for a line it has: under the weapon rule, a player's line or what the hint asks.
  const forcing = [...(held !== null && players.length === 0 ? [] : needs), ...(hint?.wants.map((want) => want.item) ?? [])];
  const drawn = withTrading(withAgreed(drawTwo(chances, host.options.random ?? Math.random, host.village?.coveredWork(snapshot)), chances, host.village?.agreedWork(snapshot) ?? null), available, forcing, share, heard.length);
  // It says "you could not get": an item only a step hint named was not tried.
  const notGot = needs.filter((item) => host.asks.needs.hintOf(item) === undefined);
  const tradeNeeds = notGot.length > 0 && drawn.includes("trading") ? tradeNeedsFacts(notGot, players, host.asks, tradable, monotonicNow(), bill, owedNow(host)) : undefined;
  return { chances, drawn, time, trading: drawn.includes("trading") ? { ...(tradeNeeds !== undefined && { tradeNeeds }), ...(hint !== undefined && { tradeHint: withAskAnyone(host, hint) }), ...(heard.length > 0 && { heardNeeds: heard }) } : {} };
}

/** The bag and what all its own chests hold: what it has already, so no need and nothing to ask for. */
const ownInventory = (snapshot: BotSnapshot, stock: OwnStock): BotSnapshot["inventory"] => withStored(snapshot.inventory, [...stock.near, ...stock.far]);

/** "already carry X", or where its own chest holds what the bag does not. */
function alreadyHas(items: readonly string[], snapshot: BotSnapshot, stock: OwnStock): string {
  const inChest = items.flatMap((item) => {
    const where = carriedOf(snapshot.inventory, item) === 0 ? ownChestWith(stock, item) : null;
    return where === null ? [] : [`${item} (${where}: get_items takes it)`];
  });
  return inChest.length > 0 ? `already have ${inChest.join(", ")}` : `already carry ${items.join(", ")}`;
}

/** The hint, naming what is left to ask anyone for once others of its wants were asked in vain: there is a board to ask on. */
function withAskAnyone(host: TradeWorkHost, hint: TradeHint): TradeHint & { readonly askAnyone?: readonly string[] } {
  const items = hint.wants.map((want) => want.item);
  const left = host.options.tradeBoard === undefined ? [] : host.asks.toAnyone.unasked(items, monotonicNow());
  return left.length > 0 && left.length < items.length ? { ...hint, askAnyone: left } : hint;
}

/** What a situation that is no night has the bot busy with, as a trade partner is told it. */
const BUSY_WITH: Record<Exclude<SituationKind, "night" | "bedtime">, string> = { hit: "was hit and is dealing with it", low_health: "is badly hurt and looking after that", hungry: "is getting food", respawn: "died and is getting back on its feet" };

/** What a partner is told of each way of being shut in; when several hold, the first listed: the last claims no shelter. */
const SHUT_IN = { untilDay: "is sheltering until day", forMinutes: "is hiding for a few minutes", goingHome: "is going home to sleep" } as const;

/** What a shelter or sleep `step` of `work` has a trade partner told; null for any other step, and while a hide's day or night is unread: a pause keeps the words it began with. */
function shutInWords(work: Work, step: Step | undefined): string | null {
  if (step?.skill === "sleep") return step.home === true ? SHUT_IN.goingHome : SHUT_IN.untilDay;
  if (step?.skill !== "dig_shelter") return null;
  if (step.minutes === undefined) return SHUT_IN.untilDay;
  // By day as the running step itself read it; one not begun yet, as it will read the status its work was last given.
  const byDay = work.running?.shelterBegunByDay ?? (work.lastSnapshot === null ? null : !shelterNightOf(work.lastSnapshot));
  return byDay === null ? null : byDay ? SHUT_IN.forMinutes : SHUT_IN.untilDay;
}

/**
 * What a trade partner is told while the bot is shut in and can take no goods (a shelter or a sleep, running or planned, a
 * situation's or a plain step), null while it can. A running one counts under a choice pushed over it; a planned one on top
 * only. A `sleep` at home starts with the walk there, by day too: its words claim no shelter. Low health alone says nothing of reach (vg4: the toss was taken at 2.8).
 */
export function cannotTakeWords(stack: readonly Work[]): string | null {
  const top = stack.at(-1);
  const said = stack.map((work) => shutInWords(work, work.running?.step));
  if (top !== undefined) said.push(shutInWords(top, top.running?.step ?? top.planned?.step));
  return Object.values(SHUT_IN).find((words) => said.includes(words)) ?? null;
}

/** Whether the work on top is a player's order (no situation, no hand-off, asked by no character of this brain): the bot may be away a long while. */
export function isAwayOnPlayerOrder(work: Work | undefined, board: TradeBoard | undefined): boolean {
  if (work === undefined || work.situation !== null || work.objective.handoff !== undefined) return false;
  const { requester } = work.objective;
  return requester !== null && board?.isLocal(requester) !== true;
}

/** What the situation on top of the stack has the bot busy with ("Theo <this>"), which pauses the pay-back clocks of its paid trades; null with none. */
function busyWithSituation(stack: readonly Work[]): string | null {
  const situation = stack.at(-1)?.situation;
  if (situation == null) return null;
  const { kind } = situation.info;
  if (kind !== "night" && kind !== "bedtime") return BUSY_WITH[kind];
  return cannotTakeWords(stack) ?? "is busy with the night";
}

/** The relations' look at the bag: what the steps and hand-offs explain is told, a tick that counted one moved the window. The places of trades that are over go. */
export function tickRelations(host: TradeWorkHost, signal: AbortSignal): void {
  // The board's reader: a move or a need ends by its clock with no step and no chat.
  host.options.villageBoard?.lapse();
  host.tradePlaces.places.prune(host.tradePlaces.live, monotonicNow());
  host.relations?.trades.busyWith(busyWithSituation(host.stack));
  host.relations?.trades.cannotTakeNow(cannotTakeWords(host.stack));
  host.relations?.trades.awayOnOrder(isAwayOnPlayerOrder(host.stack.at(-1), host.options.tradeBoard));
  if (host.relations !== null) void keepOwedFood(host.relations.trades, host.options.runtime, host.options.log);
  host.own.advance(host.relations?.countedTicks() ?? 0);
  const handoffs = new Set(host.stack.flatMap((work) => work.objective.handoff === undefined ? [] : [handoffKey(work.objective.handoff)]));
  const answer = host.relations?.look(host.own.yields(), handoffs, signal, host.own.active());
  void host.relations?.answerAsks(signal, (snapshot) => tradingOpen(host, snapshot));
  // An idle controller counts no gain; a tick that counted one moved the window (advance above), so a tick that failed does not use it up.
  if (answer === "idle") host.own.idle();
  else if (answer === "ticked") host.own.handedOver();
}

/** The context of a trade's or a talk's walks: with her home records, `runStep` opens her small home's closed doorway first. */
const walkContext = (host: TradeWorkHost, signal: AbortSignal): SkillContext => ({
  runtime: host.options.runtime, body: host.body, signal, self: host.options.persona.username,
  ownHouses: () => ownHousesOf(host.memory.places, host.memory.home), home: () => host.memory.home,
  ...host.relations?.ledgerFacts(),
});

/** What a situation finds a hand-off doing, for how it stops it: a give's walk to its partner, else standing. Its words are the hand-off's own. */
const handoffStandIn = (h: Handoff): Step => (h.kind === "give" ? { skill: "go_to_player", player: h.partner } : WAITING_FOR_ANYONE);

/**
 * The step of a hand-off objective: the routine in relations/handoff.ts, run as a running step, so a night or a hit stops
 * it as any step. Set aside below a situation it is taken up again after it; dropped otherwise, the trade stays due.
 */
export async function handoffStep(host: TradeWorkHost, work: Work, h: Handoff): Promise<void> {
  const { runtime } = host.options;
  const controller = new AbortController();
  work.step = controller;
  work.running = { step: handoffStandIn(h), controller, words: describeHandoff(h) };
  host.own.startOwnWork();
  host.journalState(describeHandoff(h));
  let end = { outcome: "dropped", detail: "" };
  try {
    // The walk to the partner places no scaffold block a trade owes all of, the handed-over kind included.
    // Nor what the give must first fetch (from its chest, or made): all of it is owed once it is in the bag.
    const { inventory } = await runtime.status();
    const short = h.kind === "give" ? h.items.filter(({ item, count }) => carriedOf(inventory, item) < count).map(({ item }) => item) : [];
    const held = [...new Set([...heldKinds(host.relations!.trades.owed(), inventory), ...short])];
    const context = walkContext(host, AbortSignal.any([controller.signal, host.runSignal()]));
    end = await withMaterialsKept(runtime, held, () => host.relations!.runHandoff(h, context, { finishing: host.runSignal(), keptBelow: () => underSituation(host.stack, work) }));
  } finally {
    work.step = null;
    work.running = null;
    host.journalState(null);
    host.own.endOwnWork();
  }
  if (end.outcome !== "dropped") host.finish(work, end.outcome === "done" ? "done" : "failed", end.detail);
  // A wait that a give or a collect set aside stays below it and resumes, as a hand-off under a situation does; any other dropped one leaves the stack.
  else if (host.stack.includes(work) && !underSituation(host.stack, work) && !(h.kind === "await" && host.stack.at(-1) !== work)) host.stack.splice(host.stack.indexOf(work), 1);
}

/**
 * The step of a `socialising` objective of its own: the code routine in conversation/socialise.ts (like the night
 * shelter, no work-tier call). Its opening waits for the model as a trade's does. An order that takes the body aborts it,
 * and the objective ends.
 */
export async function socialiseStep(host: TradeWorkHost, work: Work): Promise<void> {
  if (host.talks === null) return host.finish(work, "failed", "conversations are off");
  const snapshot = await host.options.runtime.status();
  if (overtaken(host, work)) return;
  const partner = pickPartner(work.objective.text, socialPartners(host, snapshot), snapshot);
  if (partner === null) return host.finish(work, "failed", "nobody to talk to");
  const openFacts = { activity: host.activity(), lately: [...host.memory.lately], lastFailed: host.lastFailed() };
  return routineStep(host, work, { activity: "socialising", label: `chat with ${partner}`, input: { skill: "socialise", partner }, running: null }, (base) => socialise({ ...base, partner, openFacts, openWaitMs: OPENING_WAIT_MS }));
}

/** What a trade's offer leaves out for a house under construction: its bill, and only for a bot without the chat mod (`localizedChat`). */
export const offerBill = (host: TradeWorkHost): readonly string[] => (host.options.localizedChat === undefined ? houseBillItems(host.memory.building.unfinished) : []);

/** The trade with `partner` agreed since `since`, as the result of the ask it met, else null: another bot's deal is none of that ask's. */
function dealWith(host: TradeWorkHost, partner: string, since: number): Extract<SkillResult, { readonly status: "done" }> | null {
  const last = host.relations!.trades.tradeOfAskWith(partner, since);
  if (last === null || !AGREED_STATES.has(last.state)) return null;
  host.asks.resume();
  return { status: "done", detail: agreedDetail(last.partner, last) };
}

/** Ends a trading objective as met when the trade with `partner` since it began is agreed. True when it ended it. */
function metByAgreedTrade(host: TradeWorkHost, work: Work, partner: string): boolean {
  const deal = dealWith(host, partner, work.startedAt);
  if (deal === null) return false;
  host.finish(work, "done", deal.detail);
  return true;
}

/**
 * Ends a trading objective whose items are carried: done when a trade since it began brought some (another bot's too), saying
 * which; else it failed before any ask, with nothing said of a trade.
 */
function endCarried(host: TradeWorkHost, work: Work, items: readonly string[], has: string): void {
  const brought = host.relations!.book.trades().flatMap((trade) => {
    const came = trade.received.filter((side) => items.includes(side.item)).map((side) => side.item);
    return came.length > 0 && (trade.receivedAt ?? 0) >= work.startedAt ? [`${came.join(", ")} came in a trade with ${trade.partner}`] : [];
  });
  if (brought.length > 0) host.asks.resume();
  else host.asks.failedFast(monotonicNow());
  host.finish(work, brought.length > 0 ? "done" : "failed", [has, ...brought].join("; "));
}

/** What an open need of its own asks its village for: no want of a trade, so one lack is asked once. */
const askedOfVillage = (host: TradeWorkHost): ReadonlySet<string> => new Set((host.help === undefined ? [] : myOpenNeeds(host.help)).flatMap((need) => need.items.map(({ item }) => item)));

/** Whether something came while the step read the status (an order, a night, a stop): it found no step to end, so the routine runs later. */
const overtaken = (host: TradeWorkHost, work: Work): boolean => host.stack.at(-1) !== work || host.runSignal().aborted;

/** The step of a `trading` objective of its own: relations/trading.ts asks a partner for the items it lacks; an order's errand has its own terms. */
export async function tradeStep(host: TradeWorkHost, work: Work): Promise<void> {
  if (work.objective.errand !== undefined) return errandStep(host, work, work.objective.errand);
  if (host.talks === null || host.relations === null) return host.finish(work, "failed", "trading is off");
  // Its partner's deal since the objective began (the talk's hand-off interrupted this step) met it: no second talk.
  if (work.askedPartner !== null && metByAgreedTrade(host, work, work.askedPartner)) return;
  const snapshot = await host.options.runtime.status();
  const stock = await host.relations.ownStock(snapshot);
  if (overtaken(host, work)) return;
  const own = ownInventory(snapshot, stock);
  const byVillage = askedOfVillage(host);
  const needs = host.asks.needs.current(monotonicNow(), own).filter((item) => !byVillage.has(item));
  // What an earlier ask of this objective went out for: the need may be forgotten since, the objective still wants it.
  const asked = [...work.wanted.keys()];
  const unmet = [...work.wanted].filter(([item, count]) => carriedOf(own, item) < count).map(([item]) => item);
  if (asked.length > 0 && unmet.length === 0 && !asked.some((item) => needs.includes(item))) return endCarried(host, work, asked, alreadyHas(asked, snapshot, stock));
  const others = partners(host);
  const inReach = askable(host, snapshot);
  const heard = heardNeeds(host.relations.book.records(), withStored(snapshot.inventory, stock.near), { now: monotonicNow(), wallNow: Date.now() }, host.options.persona.settings.relations.offersForgetMinutes, { asks: host.asks, partners: inReach, owed: owedNow(host) });
  const open = [...new Set([...needs, ...unmet])];
  // The house's materials too, as the goal's hint named them: asked of bots only.
  const short = host.asks.needs.wanted(monotonicNow(), own).filter(({ item }) => !byVillage.has(item));
  const wanted = [...new Set([...short.map((want) => want.item), ...unmet])];
  // What an asked item's need is full at: fewer of its own is not yet what was asked for.
  const full = new Map(short.map(({ item, count }) => [item, carriedOf(own, item) + count]));
  const plan = houseTradePlan(work.objective.text, open, others, host.asks, snapshot, monotonicNow(), { inReach, heard, stock, bill: offerBill(host), owed: owedNow(host), wanted, isBot: isBot(host), turnedDown: [...work.turnedDownBy] });
  const forAnyone = anyoneAsk(host, work.objective.text, { ...snapshot, inventory: own }, plan, wanted);
  if (forAnyone !== null) {
    wantAsked(work, forAnyone, full);
    return askAnyoneStep(host, work, forAnyone, wanted);
  }
  if ("failed" in plan) {
    const carried = carriedNames(work.objective.text, open, snapshot.inventory);
    if (carried.length > 0) return endCarried(host, work, carried, `already carry ${carried.join(", ")}`);
    // It failed before any ask: after two in a row trading is not drawn for a while. A vote over a partner's answer is no such failure.
    if (!inReach.some((name) => host.asks.heldBy(name) !== null)) host.asks.failedFast(monotonicNow());
    return host.finish(work, "failed", plan.failed);
  }
  const { want, partner, offer } = plan;
  // The partner may have opened and agreed before the ask: that deal is this objective's.
  if (metByAgreedTrade(host, work, partner)) return;
  work.askedPartner = partner;
  wantAsked(work, want, full);
  const run = tradeAsk(host, partner, want, [...offerBill(host), ...(isBot(host)(partner) ? wanted : open)], secondAskOf(work), offer);
  // A night or a hit stops the ask as it stops a step: the walk to the partner stands for it.
  return routineStep(host, work, { activity: "trading", label: `trade with ${partner}`, input: { skill: "trade", partner }, running: { skill: "go_to_player", player: partner } }, run);
}

/** What an objective asks for is wanted (the chat calls' lacks names the uncarried ones): up to its need's `full` count, else one. */
function wantAsked(work: Work, want: readonly string[], full: ReadonlyMap<string, number>): void {
  for (const item of want) work.wanted.set(item, Math.max(full.get(item) ?? 1, work.wanted.get(item) ?? 0));
}

/**
 * What a trading objective asks anyone for, or null for a pick of one partner as before: it names nobody, an acquaintance
 * is online (none with the chat mod), it has something to ask for, and that set was not left unanswered lately. An offer of
 * what a partner said it needs stays a pick.
 */
function anyoneAsk(host: TradeWorkHost, objective: string, snapshot: BotSnapshot, plan: ReturnType<typeof houseTradePlan>, wanted: readonly string[]): string[] | null {
  if (host.options.tradeBoard === undefined || (!("failed" in plan) && plan.offer !== undefined)) return null;
  const self = host.options.persona.username.toLowerCase();
  const names = [...partners(host), ...snapshot.players.map((player) => player.username)];
  if (names.some((name) => name.toLowerCase() !== self && namesWord(objective, name))) return null;
  if (acquaintancesOnline(host.relations?.book.records() ?? [], snapshot, isBot(host)).length === 0) return null;
  const want = anyoneWant(objective, wanted, snapshot.inventory);
  return want.length === 0 || host.asks.toAnyone.has(want, monotonicNow()) ? null : want;
}

/** What an ask to anyone is called where the objective shows it. */
const ASKING_ANYONE = "ask anyone to trade";
/** What a night or a hit finds running during it: it stands and waits. Its words are its own, `wait`'s would name a player to move. */
const WAITING_FOR_ANYONE: Step = { skill: "wait", seconds: ASK_OPEN_MS / 1_000, for: "anyone" };

/** What an ask to anyone runs on; `picked` hears whose yes is taken: that bot's deal is the asker's. */
function anyoneDeps(host: TradeWorkHost, base: Parameters<RoutineRun>[0], want: readonly string[], bill: readonly string[], picked: (partner: string) => void): AskAnyoneDeps {
  const { persona, mind, log, tradeBoard } = host.options;
  const { book, trades } = host.relations!;
  const told = (name: string, place: Position): void => host.tradePlaces.places.told(name, place);
  const stored = async (snapshot: BotSnapshot): Promise<readonly HeldStock[]> => (await host.relations!.ownStock(snapshot)).near;
  return { runtime: base.runtime, signal: base.signal, persona, board: tradeBoard!, asks: host.asks, want, bill, say: host.tradePlaces.sayToAll, log, mind, book, trades, stored, told, picked };
}

/** The ask to anyone as the step of a trading objective: a night or a hit stops its wait, an order takes it off the board. */
function askAnyoneStep(host: TradeWorkHost, work: Work, want: readonly string[], wanted: readonly string[]): Promise<void> {
  const bill = [...offerBill(host), ...wanted];
  // The picked bot's deal is this objective's, also when its hand-off interrupts this step.
  const run: RoutineRun = (base) => askAnyone(anyoneDeps(host, base, want, bill, (partner) => { work.askedPartner = partner; }));
  return routineStep(host, work, { activity: "trading", label: ASKING_ANYONE, input: { skill: "trade", want: want.join(", ") }, running: WAITING_FOR_ANYONE, words: ASKING_ANYONE }, run);
}

/** What an ask by name leaves to its caller when it goes on to ask anyone. */
export interface SecondAsk {
  /** Whose yes is taken: that bot's deal is this ask's. */
  readonly picked: (partner: string) => void;
  /** Hears the named bot's no, before anything more is asked. */
  readonly turnedDown?: (no: TurnedDown) => void;
  /** The ask to anyone begins. */
  readonly began?: () => void;
  /** What its failure ends with, when the caller says what to do next itself ("" then). */
  readonly next?: string;
}

/** A trading objective's second ask: the picked bot's deal meets it, and what runs is shown as asking anyone. */
function secondAskOf(work: Work): SecondAsk {
  return {
    picked: (partner) => { work.askedPartner = partner; }, turnedDown: () => { if (work.askedPartner !== null) work.turnedDownBy.add(work.askedPartner); },
    began: () => { if (work.step !== null) work.running = { step: WAITING_FOR_ANYONE, controller: work.step, words: ASKING_ANYONE }; },
  };
}

/** What the trade routine of one ask runs on. */
export type RoutineRun = (base: Omit<SocialiseDeps, "partner" | "openFacts"> & { readonly sinceMonotonic: number }) => Promise<SkillResult>;

/** The trade routine asking `partner` for `want`, and the others once after its no; the offer leaves out `bill`. */
export function tradeAsk(host: TradeWorkHost, partner: string, want: readonly string[], bill: readonly string[], second: SecondAsk, offer?: readonly string[]): RoutineRun {
  const openFacts = { activity: host.activity(), lately: [...host.memory.lately], lastFailed: host.lastFailed() };
  return (base) => tradeRoutine({ ...base, partner, want, ...(offer !== undefined && { offer }), bill, asks: host.asks, trades: host.relations!.trades, openFacts, afterNo: (no) => afterNo(host, base, { partner, want, bill, second }, no) });
}

/** The ask by name that ended in a no. */
interface NamedAsk {
  readonly partner: string;
  readonly want: readonly string[];
  readonly bill: readonly string[];
  readonly second: SecondAsk;
}

/** Whether an acquaintance but `partner` is left to ask for `want`: only after a bot of this brain, with a board, trading open and the items not asked anyone for in vain lately. */
function othersToAsk(host: TradeWorkHost, snapshot: BotSnapshot, partner: string, want: readonly string[]): boolean {
  if (host.options.tradeBoard === undefined || want.length === 0 || !isBot(host)(partner)) return false;
  if (host.asks.toAnyone.has(want, monotonicNow()) || !tradingOpen(host, snapshot)) return false;
  return acquaintancesOnline(host.relations!.book.records(), snapshot, isBot(host))
    .some((record) => record.partner.toLowerCase() !== partner.toLowerCase() && !host.asks.leftOut(record.partner, want, monotonicNow()));
}

/**
 * The second ask of a step: the bot asked by name said no or did not answer, so what stood open with it is closed and all the
 * others are asked once without it. An order or a stop before that ends the step's asking. With nobody else to ask, the
 * partner's no stands.
 */
async function afterNo(host: TradeWorkHost, base: Parameters<RoutineRun>[0], { partner, want, bill, second }: NamedAsk, no: TurnedDown): Promise<SkillResult> {
  second.turnedDown?.(no);
  const snapshot = await base.runtime.status();
  if (base.signal.aborted) return { status: "stopped" };
  // The named bot's yes can still come while this step goes on: that deal is then the step's one deal.
  const dealt = () => dealWith(host, partner, base.since);
  const late = dealt();
  if (late !== null) return late;
  if (!othersToAsk(host, snapshot, partner, want)) return no;
  await closeAsked({ board: host.options.tradeBoard!, trades: host.relations!.trades }, host.options.persona.username, partner, snapshot);
  second.began?.();
  const result = await askAnyone({ ...anyoneDeps(host, base, want, bill, second.picked), except: partner, dealt, ...(second.next !== undefined && { next: second.next }) });
  return result.status === "failed" ? { ...no, detail: `${no.detail}; ${result.detail}` } : result;
}

/** A conversation routine run for `work`: how it is journaled and timed, and what a situation finds running (null: nothing). */
export interface Routine {
  readonly activity: "socialising" | "trading";
  readonly label: string;
  readonly input: Record<string, string>;
  readonly thought: string;
  readonly running: Step | null;
  /** What a situation is told runs, where `running`'s own words would not say it. */
  readonly words?: string;
  /** Its start, wall and monotonic: a talk ended before it is not the one it came for. */
  readonly since: number;
  readonly sinceMonotonic: number;
}

/** What a routine's run left, in the words its record keeps. */
export interface RoutineEnd {
  readonly outcome: "done" | "failed" | "interrupted";
  readonly detail: string;
}

/**
 * The run part of a conversation routine as a step of `work`: its controller stops it, its time counts for the activity,
 * one journal entry says what `worded` makes of its result. It ends no objective.
 */
export async function runRoutine(host: TradeWorkHost, work: Work, routine: Routine, run: RoutineRun, worded: (result: SkillResult) => RoutineEnd): Promise<RoutineEnd> {
  const { persona, runtime, log } = host.options;
  const { activity, label, input, thought, running, words, since, sinceMonotonic } = routine;
  const controller = new AbortController();
  work.step = controller;
  if (running !== null) work.running = { step: running, controller, ...(words !== undefined && { words }) };
  log(`${activity}: ${label}`);
  host.journalState(label);
  const started = monotonicNow();
  const signal = AbortSignal.any([controller.signal, host.runSignal()]);
  const talkRange = host.options.localizedChat?.range ?? persona.settings.conversation.stayingDistance;
  let result: SkillResult;
  try {
    result = await run({
      runtime,
      signal,
      talks: host.talks!,
      log,
      since, sinceMonotonic,
      context: walkContext(host, signal),
      limits: { openingDistance: persona.settings.conversation.openingDistance, talkRange, maxMinutes: persona.settings.conversation.maxMinutes },
    });
  } catch (error) {
    // A body the supervisor keeps down is no failed conversation: the work loop waits for it.
    if (error instanceof BodyDown) throw error;
    result = { status: "failed", detail: error instanceof Error ? error.message : String(error) };
  } finally {
    work.step = null;
    if (work.running?.controller === controller) work.running = null;
  }
  const ms = elapsedSince(started);
  const end = worded(result);
  host.memory.spent({ activity, purpose: activity, ended: new Date().toISOString(), minutes: ms / 60_000 }, ms >= MIN_RECORDED_MS);
  host.options.journal?.({ kind: "step", objective: work.objective.text, requester: work.objective.requester, step: label, input, thought, ...end, ms, activity, purpose: activity });
  host.journalState(null);
  log(`  -> ${label}: ${end.outcome}: ${end.detail}`);
  return end;
}

const plainEnd = (result: SkillResult): RoutineEnd => (result.status === "stopped" ? { outcome: "interrupted", detail: SET_ASIDE } : { outcome: result.status, detail: result.detail });

/** Runs a conversation routine as the objective's own work, and ends the objective with its result. */
export async function routineStep(host: TradeWorkHost, work: Work, own: Pick<Routine, "activity" | "label" | "input" | "running" | "words">, run: RoutineRun): Promise<void> {
  const routine = { ...own, thought: "", since: work.startedAt, sinceMonotonic: work.startedAtMonotonic };
  const end = await runRoutine(host, work, routine, run, plainEnd);
  // Set aside (a member's favour, a night) it stays on the stack and runs again; stopped and removed, it ends here.
  if (end.outcome === "interrupted" && host.stack.includes(work) && !host.runSignal().aborted) return;
  host.finish(work, end.outcome === "done" ? "done" : "failed", end.detail);
}
