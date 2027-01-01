// The work tier's decision for the next step of one objective, and what an unusable reply costs the objective.
import { ModelUnavailable } from "../chat-model.ts";
import type { ObjectiveEnd, WorkDecision, WorkInput } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { withoutMinedHad } from "../relations/chat-trade.ts";
import type { ChestAsks } from "../relations/chest-asks.ts";
import { carriedOf } from "../relations/items.ts";
import { swapMeant } from "../relations/order-refusal.ts";
import type { BotSnapshot, SignClaimFact } from "../runtime-client.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import { freeHouseRoom, warehouseRoom } from "../village/village-site.ts";
import { freeSignLine } from "../village/free-signs.ts";
import { readClaimFacts } from "../village/claim-facts.ts";
import { villageMoveLines } from "../village/move-lines.ts";
import type { VillageMoveState } from "../village/move.ts";
import { claimNeedsVote, claimOffered } from "../village/offer.ts";
import { readUsableNoChest, storeInput, type NoChest } from "../village/warehouse.ts";
import type { AgentOptions } from "./agent-options.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { FailedSteps } from "./failed-steps.ts";
import { keptBehind } from "../skills/unfinished-note.ts";
import { canUseChestOffer, canUsePutOffer, chestAskableFor, chestFactsFor, chestLeftFor, chestOfferFor } from "./goal-input.ts";
import { oldHouseToEmpty } from "./house-opportunities.ts";
import { madeSoFar } from "./made-so-far.ts";
import { askOrderCheck, orderCheckDue, partLeft } from "./order-end.ts";
import type { WorkCall } from "./work-call.ts";
import { stageWorkValidation, type Work } from "./work.ts";

/** Unusable model replies in a row before an objective is dropped. */
const MAX_BAD_REPLIES = 2;
/** Decisions in a row that a content check kept sending back (not a format failure: those are bad replies). */
const MAX_SENT_BACKS = 4;

/** What the decision reads from the agent it belongs to. `runSignal` is a getter: `Agent.run` replaces the signal at start. */
export interface DecideStepHost {
  readonly options: AgentOptions;
  readonly stack: readonly Work[];
  readonly memory: AgentMemory;
  readonly relations: AgentRelations | null;
  readonly failedSteps: FailedSteps;
  /** Its village agreement, whose pending move the work prompt names (`village/move.ts`); null or absent: none. */
  readonly villageMove?: VillageMoveState | null;
  /** Its side of the chest board, whose lines the work prompt shows (`relations/chest-lines.ts`); null or absent: none. */
  readonly chests?: ChestAsks | null;
  settled(): Promise<void>;
  /** A night or bedtime question is open: its answer decides first, so no call is made. */
  questionOpen(): boolean;
  laterInput(work: Work, snapshot: BotSnapshot): Promise<WorkInput["situation"]>;
  /** What the work prompt reads of the land, the animals and the farms; it also starts the site judges. Read before the situation's question. */
  workExtras(work: Work, snapshot: BotSnapshot): Promise<Partial<WorkInput>>;
  /** The error to hand the work loop when the body was stopped, lost or restarted while the model thought; null otherwise. */
  bodyAwayError(error: unknown): unknown;
  /** Starts the work-tier call a night or bedtime question can stop. */
  beginCall(): WorkCall;
  runSignal(): AbortSignal;
  resetModelFailures(): void;
  finish(work: Work, outcome: "done" | "failed", detail: string, ended: ObjectiveEnd): void;
}

/**
 * The work input's village: the places for the house while a move is to be made, for the warehouse and for a free house
 * while building each is offered, the warehouse it may store in, and whether the old house's land is left to empty; no
 * field with nothing to show.
 */
export function villageInput(host: DecideStepHost, snapshot: BotSnapshot, claims: readonly SignClaimFact[], noChest: NoChest | null = null): Pick<WorkInput, "villageMove" | "villageWarehouse" | "villageFree" | "sharedWarehouse" | "oldHouseDoor"> {
  const { memory, options } = host;
  const self = options.persona.username;
  const villageMove = villageMoveLines(host.villageMove ?? undefined, {
    areas: memory.areas, claims, self, dimension: snapshot.dimension,
    position: snapshot.position, houses: ownHousesOf(memory.places, memory.home), unfinished: memory.building.unfinished,
  });
  const offered = host.villageMove?.warehouse?.offered() === true;
  const room = { areas: memory.areas, self, dimension: snapshot.dimension, position: snapshot.position, home: memory.home };
  const villageWarehouse = offered ? { room: warehouseRoom(room) } : undefined;
  // One free house of its own at a time: the unfinished one is finished first.
  const freeOffered = (host.villageMove?.freeHouses?.offered() ?? null) !== null && memory.building.unfinished?.as !== "free" && keptBehind(memory.building.unfinished, "free") === null;
  const villageFree = freeOffered ? { room: freeHouseRoom(room) } : undefined;
  const sharedWarehouse = storeInput(host.villageMove?.warehouse, { areas: memory.areas, dimension: snapshot.dimension, inventory: snapshot.inventory, noChest });
  const oldHouseDoor = oldHouseToEmpty(memory, self, snapshot.dimension, host.villageMove?.haulNote?.());
  return { ...(villageMove !== undefined && { villageMove }), ...(villageWarehouse !== undefined && { villageWarehouse }), ...(villageFree !== undefined && { villageFree }), ...(sharedWarehouse !== undefined && { sharedWarehouse }), ...(oldHouseDoor !== undefined && { oldHouseDoor }) };
}

/** Whether the warehouse the bot may use holds no chest (`readUsableNoChest`), with the step for its bag. */
function warehouseNoChest(host: DecideStepHost, snapshot: BotSnapshot): Promise<NoChest | null> {
  const { memory, options: { runtime } } = host;
  const { dimension, inventory, chestItem } = snapshot;
  return readUsableNoChest(runtime, host.villageMove?.warehouse, { areas: memory.areas, dimension, inventory, chestItem, owed: host.relations?.trades.owed() ?? [] });
}

/**
 * The work input's doors `claim_house` is offered for (`claimOffered`), whether one waits on a vote, the free signs' line
 * and the result of a claim vote not told yet; no field with nothing.
 */
export async function claimInput(host: DecideStepHost, snapshot: BotSnapshot): Promise<Pick<WorkInput, "claimHouse" | "claimVote" | "claimNews" | "freeSign">> {
  const { memory, options: { persona, runtime, log } } = host;
  const votes = host.villageMove?.claimVotes;
  const facts = await readClaimFacts({
    memory, self: persona.username, dimension: snapshot.dimension,
    pendingMover: (host.villageMove?.pendingMove() ?? null) !== null,
    query: (sql) => runtime.queryBotData(sql), world: runtime, log, ...(votes !== undefined && { votes: votes.facts() }),
  });
  const doors = claimOffered(facts);
  const freeSign = freeSignLine(facts.freeSigns ?? []);
  const claimNews = votes?.news();
  return { ...(doors.length > 0 && { claimHouse: doors }), ...(claimNeedsVote(facts, doors) && { claimVote: true }), ...(claimNews !== undefined && { claimNews }), ...(freeSign !== undefined && { freeSign }) };
}

/**
 * What the offer of this work call is made of: what the running work's steps named and none carried, and, until the
 * objective's first done step, what its goal offer named (a failed ask can so be tried again), while no more of it is
 * carried than when the work began (the offer also names an item partly carried); a mined block is had by its drop.
 */
function offerLacks(work: Work, running: readonly string[], inventory: BotSnapshot["inventory"]): string[] {
  const kept = work.doneSteps === 0 ? (work.objective.offerLacked ?? []).filter((item) => carriedOf(inventory, item) <= (work.start?.carried.get(item) ?? 0)) : [];
  return withoutMinedHad(new Set([...running, ...kept]), work.mined, inventory);
}

/**
 * The work input's chest lines: the offer for what the work lacks, that of room after a store that found none, what is lent,
 * how the asks stand and what can be asked back. An order with no offer of goods says whom it can ask.
 */
async function chestInput(host: DecideStepHost, work: Work, snapshot: BotSnapshot): Promise<Pick<WorkInput, "chestLines">> {
  const { chests } = host;
  if (!chests) return {};
  const { persona, runtime } = host.options;
  const source = { chests, runtime, self: persona.username, memory: host.memory };
  const borrows = canUseChestOffer(persona);
  const lacked = borrows ? offerLacks(work, chests.lacked(snapshot.inventory), snapshot.inventory) : [];
  const facts = chestFactsFor(source, snapshot);
  const offer = await chestOfferFor(source, snapshot, lacked, "take", facts);
  const putOffer = work.noRoom === true && canUsePutOffer(persona) ? await chestOfferFor(source, snapshot, [], "put", facts) : undefined;
  const left = borrows ? await chestLeftFor(source, snapshot, facts) : undefined;
  const lines = await chests.lines(offer, putOffer);
  // "ask Ayla for it" lacks nothing a fetch failed on: the step is in reach from an order's first call (live 2026-12-28).
  const askable = borrows && lines.offer === undefined && work.objective.requester !== null ? await chestAskableFor(source, snapshot, facts) : undefined;
  return { chestLines: { ...lines, ...(askable !== undefined && { askable }), ...(left !== undefined && { left }) } };
}

/**
 * The model's decision for the next step of `work`. Null when the call gave none: an unusable reply is counted
 * against the objective (two in a row, or too many send-backs, end it), or the agent is stopping, a night or bedtime
 * question is open (no call made), or one stopped the call (nothing counted). After an order's finished step, or an own goal's
 * whole step, the turn holds the check (`order-end.ts`) instead of the work call: its "finished" is a `done` decision, its "goes on" is null and
 * the loop turns to the work call on a fresh status (plan 2026-12-10-order-completion-a8 T37). A give step that wants
 * something back is no step: it ends the objective, its reason saying what to trade (`swapMeant`).
 */
export async function decideStep(host: DecideStepHost, work: Work, snapshot: BotSnapshot): Promise<WorkDecision | null> {
  const { persona, mind, log } = host.options;
  const { stack, memory } = host;
  if (host.questionOpen()) return null; // its answer decides first: the loop waits at `settled()` and asks again
  const validation = stageWorkValidation(work);
  const call = host.beginCall();
  try {
    const signal = AbortSignal.any([host.runSignal(), call.signal]);
    // After an order's finished step, or an own goal's whole step, the check asks first: a turn holds the check or the work call, never both. "Goes on"
    // turns the loop, and the work call then decides on a fresh status (`agent.ts` `advance`); a night question or a stop
    // ends the check as it ends a work call (the catch below), and `advance` ends the order on its `done` as on the model's own.
    if (orderCheckDue(host, work)) return await askOrderCheck(host, work, signal);
    const paused = stack.slice(0, -1).map((below) => below.objective);
    const claims = await memory.refreshClaims(snapshot);
    const extras = await host.workExtras(work, snapshot);
    const tradeHint = work.hint === null ? undefined : { names: work.hint.names, next: work.hint.next };
    const input = { persona, objective: work.objective, tradeHint, snapshot, stay: memory.stay.view(), made: madeSoFar(work, monotonicNow()), ...extras, ...villageInput(host, snapshot, claims, await warehouseNoChest(host, snapshot)), ...await claimInput(host, snapshot), ...await chestInput(host, work, snapshot), combatStance: snapshot.combatStance, places: memory.knownPlaces(), areas: [...await memory.areasToShow(snapshot)], claims, steps: [...work.steps], paused, earlierFailures: host.failedSteps.earlier(snapshot), ownsTemporaryHouse: memory.houseToImprove() !== null, hasHome: memory.home !== null, refused: validation.refused, sentBackSteps: validation.sentBackSteps, partLeft: partLeft(work), situation: await host.laterInput(work, snapshot) };
    const decision = await mind.next(input, signal);
    await host.settled();
    if (host.runSignal().aborted || stack.at(-1) !== work) return null;
    validation.commit();
    // Only the very next answer after a step hint may read a walk as its trade.
    if (work.hint !== null) work.hint.next = false;
    // Told once: a situation event leaves it out of the call, and it waits for the next one without.
    if (input.claimNews !== undefined && input.situation === undefined) host.villageMove?.claimVotes?.told(input.claimNews);
    work.badReplies = 0;
    work.sentBacks = 0;
    host.resetModelFailures();
    const swap = decision.kind === "step" ? swapMeant(host.relations, work.objective, decision.step) : null;
    return swap === null ? decision : { kind: "give_up", reason: swap };
  } catch (error) {
    // Stopped while it thought (an order stopped or the agent shutting down): nothing it did is counted or told.
    await host.settled();
    if (host.runSignal().aborted || stack.at(-1) !== work) return null;
    // A night or bedtime question stopped this call: no bad reply, no send-back, nothing told; the work asks again.
    if (call.signal.aborted) return null;
    validation.commit();
    // The model server is away: no reply was given, so none is bad. The work loop waits and asks again.
    if (error instanceof ModelUnavailable) throw error;
    // The body was stopped, lost or restarted while it thought (a call threw it): no reply was given, so none is bad; the work loop asks again after its wait.
    const away = host.bodyAwayError(error);
    if (away !== null) throw away;
    const sentBack = String(error).includes("[LLM_SENT_BACK]");
    if (sentBack) work.sentBacks += 1;
    else work.badReplies += 1;
    log(`work tier failed on ${JSON.stringify(work.objective.text)}: ${String(error)}`);
    if (work.badReplies >= MAX_BAD_REPLIES || work.sentBacks >= MAX_SENT_BACKS) {
      // What the last step ran into is the cause the players hear; without it the narration made one up (live
      // 2026-10-03: "how do I build a house exactly around you without stepping on your feet?" when the logs she
      // needed were all inside her own protected houses).
      const last = work.steps.at(-1);
      host.finish(work, "failed", last === undefined || (last.outcome === "done" && last.goesOn === undefined)
        ? "could not work out what to do next"
        : `could not work out what to do next after this: ${last.step} ${last.outcome}: ${last.detail}`, "bad-replies");
    }
    return null;
  } finally { call.end(); }
}
