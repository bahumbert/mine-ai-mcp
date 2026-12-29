// One bot's side of the needs (collaboration S2b, spec D4-D7): what it reads to ask for help, why its needs ended and
// whether it still asks a member (its board peer's part; the notes it keeps are in `kept-notes.ts`), and the taker's
// errand: what its steps report of the need, its hand-over to the poster (`errand-hand-over.ts`; no trade payment), and
// how it ends. Also how an own objective ends for its village move, made or newly agreed (`endForMove`), beside the
// errand's own end.
import { sameOwner } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { describeItemList, type Step } from "../actions.ts";
import type { Activity } from "../activities.ts";
import type { AgentOptions } from "../agent.ts";
import type { AgentMemory } from "../agent/agent-memory.ts";
import { isOwnGoal, type Work } from "../agent/work.ts";
import type { Objective, WorkInput } from "../mind.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { carriedOf } from "../relations/items.ts";
import { band } from "../relations/score.ts";
import type { Band } from "../relations/types.ts";
import type { BotRuntime, BotSnapshot, ItemCount } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import type { VillageBoard } from "./board.ts";
import type { VillageController } from "./controller.ts";
import { countHandOver, handOver, told } from "./errand-hand-over.ts";
import { askHelpForm, coveredWork, isPartner, quoted, type HelpHost } from "./help.ts";
import { KeptNotes } from "./kept-notes.ts";
import { villageMembers } from "./land.ts";
import { cameSoFar, cameText, endedUndone, givenOf, HELD_IDLE_MS, helpedText, inChestsText, lyingAtFeet, partGiven, SIDE_AWAY_MS, stillOwed, stillToGive, type ChestGoods, type Need, type NeedEnd } from "./need.ts";
import type { NeedJournalEvent } from "./notes.ts";

const MINUTE_MS = 60_000;
/** The ended needs whose reason is kept: far more than end while an errand on the stack waits for its turn. */
const ENDINGS_KEPT = 64;

/** What choosing who to ask reads of the bot's village (`help.ts`): its members and what each told on its card. */
function villageReaders(board: Pick<VillageBoard, "cardOf">, memory: Pick<AgentMemory, "areas">, self: string): Pick<HelpHost, "members" | "tastesOf"> {
  return { members: () => villageMembers(memory.areas, self), tastesOf: (name) => board.cardOf(self, name)?.tastes };
}

/** What an agent on a board reads to ask its village for help (`help.ts`); none without a board or with relations off. */
export function createHelpHost(
  options: Pick<AgentOptions, "villageBoard" | "persona">,
  memory: Pick<AgentMemory, "areas">,
  relations: Pick<AgentRelations, "rating"> | null,
  facts: HelpHost["facts"],
): HelpHost | undefined {
  const { villageBoard: board, persona } = options;
  if (board === undefined || relations === null) return undefined;
  const self = persona.username;
  const { score, payBackMinutes, helpQuietMinutes } = persona.settings.relations;
  return {
    board, self, facts,
    ...villageReaders(board, memory, self),
    bandOf: (name) => band(Math.round(relations.rating(name)), score.bands),
    bounds: { answerMs: score.requestAnswerMinutes * MINUTE_MS, startMs: payBackMinutes * MINUTE_MS, quietMs: helpQuietMinutes * MINUTE_MS },
  };
}

/** What the need part reads of its bot. */
export interface NeedPartDeps {
  readonly self: string;
  readonly board: Pick<VillageBoard, "isLocal" | "cardOf">;
  readonly memory: Pick<AgentMemory, "areas" | "memorize" | "rememberOwnOutcome">;
  /** Scores a member that fetched items of a need of this bot (its own relation record). */
  readonly helped?: (partner: string, why: string) => void;
  /** What a member fetched for a need of this bot pays its requests to that member. */
  readonly paid?: (partner: string, items: readonly string[]) => void;
}

/** One bot's side of the needs it posted or took, as the board tells its peer (`controller.ts` passes the calls on). */
export class NeedPart {
  /** Why each need this bot posted or took ended, by the need's id (`endedWhy`). */
  private readonly endings = new Map<string, NeedEnd>();
  /** What is kept of them across restarts: the work a member covered (D6), and the haul (D8). */
  readonly notes: KeptNotes;

  constructor(private readonly deps: NeedPartDeps, private readonly bandOf: (name: string) => Band) {
    this.notes = new KeptNotes(deps.memory);
  }

  /** The activities a member covered for this bot and would still be asked for (spec D6). */
  coveredWork(players: readonly { readonly username: string }[]): ReadonlySet<Activity> {
    const { board, memory, self } = this.deps;
    return coveredWork({ board, bandOf: this.bandOf, ...villageReaders(board, memory, self) }, this.notes.covered, players.map((player) => player.username));
  }

  /**
   * A need of this bot ended: the reason is kept by its id; its own, delivered in full or part, scores the taker once
   * (D7), and notes or drops the work it covered (D6).
   */
  ended(need: Need, why: NeedEnd): void {
    this.endings.set(need.id, why);
    if (this.endings.size > ENDINGS_KEPT) this.endings.delete(this.endings.keys().next().value!);
    if (!sameOwner(need.poster, this.deps.self)) return;
    this.notes.noteCovered(need, why);
    if (why === "stalled") this.deps.memory.rememberOwnOutcome(stalledText(need));
    if (why === "poster_left") this.deps.memory.rememberOwnOutcome(posterLeftText(need));
    if (why !== "delivered" && need.unsure !== undefined) this.tellUncounted(need.taker!, need.unsure);
    if (need.taker === null || (why !== "delivered" && !partGiven(need))) return;
    this.deps.helped?.(need.taker, helpedText(need));
    this.deps.paid?.(need.taker, cameSoFar(need).map(({ item }) => item));
  }

  /**
   * A journal line of a need of this bot: a deposit nobody counted, known only after the need ended, is told to it here
   * (one known before is told at the end, {@link ended}).
   */
  journalled({ event, id, by, spot, items }: NeedJournalEvent): void {
    if (event === "need_uncounted" && this.endings.has(id)) this.tellUncounted(by!, [{ at: spot!, items: items! }]);
  }

  private tellUncounted(taker: string, deposits: readonly ChestGoods[]): void {
    const uncounted = deposits.length > 1 ? "those deposits were" : "that deposit was";
    this.deps.memory.rememberOwnOutcome(`${quoted([taker])} may have put ${inChestsText(deposits)}: ${uncounted} not counted, so nobody has seen whether they are there.`);
  }

  /** Why a need of this bot ended, by its id, or null when it has not ended (or no end was told). */
  endedWhy(id: string): NeedEnd | null {
    return this.endings.get(id) ?? null;
  }

  /** Whether this bot still asks `name` for work: a member of its village it does not dislike. */
  stillPartner(name: string): boolean {
    return isPartner(villageMembers(this.deps.memory.areas, this.deps.self), this.bandOf(name), name);
  }
}

/** What an errand's step reads of the bot's step runner. `help` is absent without a village, and then there is no errand. */
export interface ErrandHost {
  readonly help?: HelpHost;
  readonly options: { readonly runtime: Pick<BotRuntime, "status"> };
  readonly relations: Pick<AgentRelations, "gaveOutside"> | null;
}

type Finish = (outcome: "done" | "failed", detail: string) => void;

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** How many of the needed items were given or are carried now, each item capped at its count. */
function reached(need: Need, inventory: BotSnapshot["inventory"]): number {
  return need.items.reduce((sum, { item, count }) => sum + Math.min(count, givenOf(need, item) + carriedOf(inventory, item)), 0);
}

/** Whether `step` hands over an item of the errand to the one who asked: it counts for the need and pays no trade. */
export function isHandOver(objective: Objective, step: Step): boolean {
  const { needErrand: errand } = objective;
  return errand !== undefined && step.skill === "give_item" && same(step.player, errand.poster) && errand.items.some(({ item }) => item === step.item);
}

/**
 * Runs a step of an errand: the board hears what is carried before and after it, and what a hand-over gave. While a give
 * runs, or with all that is owed in the bag, the need is held (its quiet clock waits). A step of no errand, or of a need
 * that is over, just runs.
 */
export async function errandStep(host: ErrandHost, work: Work, step: Step, context: SkillContext, run: () => Promise<SkillResult>): Promise<SkillResult> {
  const { needErrand: errand } = work.objective;
  const { help } = host;
  const need = errand === undefined ? null : help?.board.needOf(errand.needId) ?? null;
  if (help === undefined || need === null || need.taker === null) return run();
  const deal = step.skill === "give_item" && isHandOver(work.objective, step) ? { context, help, need, give: step } : null;
  await report(host, help, need.id, deal?.give.item);
  let result: SkillResult;
  let after: BotSnapshot | null = null;
  try {
    result = deal === null ? await run() : await handOver(deal, run);
    if (deal !== null) countHandOver(host.relations, deal, result);
  } finally {
    after = await report(host, help, need.id);
  }
  return deal === null ? result : told(deal, result, after);
}

/** Tells the board the taker's step: what of the need is carried or given, whether it is held, and the item a give hands over. An unreadable bag is not held. */
async function report(host: ErrandHost, help: HelpHost, id: string, handing?: string): Promise<BotSnapshot | null> {
  const snapshot = await host.options.runtime.status().catch(() => null);
  const need = help.board.needOf(id);
  if (need === null) return snapshot;
  const count = snapshot === null ? 0 : reached(need, snapshot.inventory);
  const owed = stillToGive(need);
  const held = handing !== undefined || (snapshot !== null && owed.length > 0 && owed.every(({ item, count: rest }) => carriedOf(snapshot.inventory, item) >= rest));
  help.board.progressNeed(id, count, held, handing);
  return snapshot;
}

/** How an errand's objective ends once its need is over, by why it ended. */
const ENDED: Readonly<Record<NeedEnd, (poster: string) => string>> = {
  delivered: (poster) => `you gave ${poster} all they asked for`,
  lapsed: (poster) => `the ask of ${poster} is over: nothing new reached it in time, one of you left, or ${poster} no longer asks you`,
  declined: (poster) => `the ask of ${poster} is over`,
  failed: (poster) => `the ask of ${poster} was given up`,
  cancelled: (poster) => `${poster} stopped asking for it`,
  // It claims nothing of what is carried: a helper that died under a player's order carries none of the goods.
  stalled: (poster) => `the ask of ${poster} is over: you took no step of it for ${HELD_IDLE_MS / MINUTE_MS} min; anything you still carry for it is yours`,
  poster_left: (poster) => `the ask of ${poster} is over: they were out of the game for more than ${SIDE_AWAY_MS / MINUTE_MS} min; anything you still carry for it is yours`,
};

/**
 * What the poster reads as the next step of a need that ended with items `missing`. Asking again is named only where the
 * offer of that work is not held back, with the `ask_help` form, which no prompt carries; empty with nothing missing.
 */
function getThem(need: Need, why: NeedEnd, missing: readonly ItemCount[]): string {
  if (missing.length === 0) return "";
  const again = endedUndone(need, why) ? "" : `, or ask again with ${askHelpForm(missing)}`;
  return ` Get them yourself${again}.`;
}

/** What the poster reads of a need whose helper held the goods and never handed them over. */
function stalledText(need: Need): string {
  const missing = stillOwed(need);
  return `${quoted([need.taker!])} took no step for ${HELD_IDLE_MS / MINUTE_MS} min to hand you what they held for you: that ask is over, ${describeItemList(missing)} still missing.${getThem(need, "stalled", missing)}`;
}

/** What the poster reads of a need that ended because it was not in the game: what came of it, then what is missing. */
function posterLeftText(need: Need): string {
  const missing = stillOwed(need);
  const came = cameText(need) || (missing.length === 0 ? "" : `${describeItemList(missing)} still missing`);
  return `You were out of the game for more than ${SIDE_AWAY_MS / MINUTE_MS} min, so ${quoted([need.taker!])} no longer fetches for you${came === "" ? "" : `: ${came}`}.${getThem(need, "poster_left", missing)}`;
}

/** At an errand's turn: when its need is over, ends it with why, before any model call. Whether it did. */
export function errandOver(village: { endedWhy(id: string): NeedEnd | null } | null, help: HelpHost | undefined, work: Work, finish: Finish): boolean {
  const { needErrand: errand } = work.objective;
  if (errand === undefined || work.situation !== null) return false;
  help?.board.needOf(errand.needId); // ends what its clock ends, so the reason is told
  const why = village?.endedWhy(errand.needId) ?? null;
  if (why === null) return false;
  finish(why === "delivered" ? "done" : "failed", ENDED[why](quoted([errand.poster])));
  return true;
}

/** Ends an objective for its village move: made, or agreed since the goal was chosen. */
type MoveFinish = (outcome: "done", detail: string, ended: "move-made" | "move-agreed") => void;

/**
 * At an objective's turn, before any model call: ends it for the village move, and says whether it did. A move an own
 * building objective was picked for, or one pending with its partner online at a turn of its own (`work.move`), is
 * watched until the mover has made it. Any other own goal ends once if the mover agreed to move after it began. A
 * player's order (a requester) is never ended by a move.
 */
export function endForMove(village: Pick<VillageController, "pendingMove" | "moveMade" | "moveAgreed"> | null, work: Work, finish: MoveFinish): boolean {
  if (village === null || work.situation !== null || work.objective.requester !== null) return false;
  if (work.move === undefined && work.objective.purpose === "building") {
    const pending = village.pendingMove();
    if (pending !== null && pending.partnerOnline) work.move = pending.partner;
  }
  if (work.move === undefined) return endGoalChosenBeforeMove(village, work, finish);
  const door = village.moveMade(work.move);
  if (door === null) return false;
  finish("done", `your house for your move with ${quoted([work.move])}, door at ${placeText(door)}, stands with its claim sign: the move you agreed on is made`, "move-made");
  return true;
}

/**
 * Ends an own goal chosen before the mover agreed to move (one whose goal call was then in flight too), so that the goal tier chooses again with the move among
 * its facts; a trading goal keeps its course (live 2026-12-29: a mover went on with its contrary goal for 27 min).
 */
function endGoalChosenBeforeMove(village: Pick<VillageController, "moveAgreed">, work: Work, finish: MoveFinish): boolean {
  const agreed = village.moveAgreed();
  if (agreed === null || (work.chosenAt ?? work.startedAtMonotonic) >= agreed.at || !isOwnGoal(work) || work.objective.purpose === "trading") return false;
  finish("done", `you agreed to move beside ${quoted([agreed.partner])} since this goal was chosen`, "move-agreed");
  return true;
}

/** The need the errand still has open as its taker, or null. */
function openErrand(help: HelpHost | undefined, objective: Objective): Need | null {
  const need = objective.needErrand === undefined ? null : help?.board.needOf(objective.needErrand.needId) ?? null;
  return need !== null && need.taker !== null && help !== undefined && same(need.taker, help.self) ? need : null;
}

/**
 * An errand that ends, or is stopped, with its need still open has failed it: the need ends and the poster is told. With
 * something of it left at the poster's feet the need stays, for the poster to pick up. Any other end is returned as it is.
 */
export function errandClose(help: HelpHost | undefined, objective: Objective, outcome: "done" | "failed", detail: string): { outcome: "done" | "failed"; detail: string } {
  const need = openErrand(help, objective);
  if (need === null) return { outcome, detail };
  if (lyingAtFeet(need).length > 0) {
    help?.board.errandEnded(need.id);
    return { outcome, detail };
  }
  help?.board.endNeed(need.id, "failed");
  return { outcome: "failed", detail };
}

/** What a "done" of the errand's work is answered with, once, while some is still owed (`llm-mind.ts` `finishDone`). */
export function errandInput(help: HelpHost | undefined, objective: Objective): Pick<WorkInput, "errandOwes"> {
  const need = openErrand(help, objective);
  const owed = need === null ? [] : stillToGive(need);
  if (need === null || owed.length === 0) return {};
  return { errandOwes: `you still owe ${quoted([need.poster])} ${describeItemList(owed)}: give_item them, or say "done" again to give this up.` };
}
