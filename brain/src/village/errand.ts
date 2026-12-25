// One bot's side of the needs (collaboration S2b, spec D4-D7): what it reads to ask for help, why its needs ended and
// whether it still asks a member (its board peer's part), the work a member covered and the haul note it keeps (D6, D8),
// and the taker's errand: what its steps report of the need, its hand-over to the poster (no trade payment), what it is
// told when it cannot reach them or still owes some, and how it ends.
import { sameOwner } from "../../../src/world/plots.ts";
import { describeItemList, type Step } from "../actions.ts";
import type { Activity } from "../activities.ts";
import type { AgentOptions } from "../agent.ts";
import type { AgentMemory } from "../agent/agent-memory.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { Work } from "../agent/work.ts";
import { bareDimension } from "../land/plots.ts";
import type { Objective, WorkInput } from "../mind.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { carriedOf } from "../relations/items.ts";
import { band } from "../relations/score.ts";
import type { Band } from "../relations/types.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";
import { BESIDE_RANGE } from "../skills/give-item.ts";
import type { SkillResult } from "../skills.ts";
import type { Recalled } from "../memory.ts";
import type { VillageBoard } from "./board.ts";
import { coveredWork, isPartner, quoted, type HelpHost } from "./help.ts";
import { villageMembers } from "./land.ts";
import { endedUndone, givenOf, helpedText, partGiven, stillOwed, type Need, type NeedEnd } from "./need.ts";
import type { HaulNote, HelpNote } from "./notes.ts";

const MINUTE_MS = 60_000;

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
  readonly memory: Pick<AgentMemory, "areas" | "memorize">;
  /** Scores a member that fetched items of a need of this bot (its own relation record). */
  readonly helped?: (partner: string, why: string) => void;
}

/**
 * One bot's side of the needs it posted or took, as the board tells its peer (`controller.ts` passes the calls on), and
 * the two notes kept of them: the work a member covered (D6) and the haul (D8).
 */
export class NeedPart {
  /** Why each need this bot posted or took ended, by the need's id (`endedWhy`). */
  private readonly endings = new Map<string, NeedEnd>();
  private covered: HelpNote["covered"] = {};
  private haul: HaulNote | null = null;

  constructor(private readonly deps: NeedPartDeps, private readonly bandOf: (name: string) => Band) {}

  /** The notes recalled at start; none recalled leaves none. */
  load(kept?: Pick<Recalled, "help" | "haul">): void {
    this.covered = kept?.help?.covered ?? {};
    this.haul = kept?.haul ?? null;
  }

  saveHelp(note: HelpNote): void {
    this.covered = note.covered;
    void this.deps.memory.memorize(note);
  }

  saveHaul(note: HaulNote): void {
    this.haul = note;
    void this.deps.memory.memorize(note);
  }

  haulNote(): HaulNote | null {
    return this.haul;
  }

  /** The activities a member covered for this bot and would still be asked for (spec D6). */
  coveredWork(players: readonly { readonly username: string }[]): ReadonlySet<Activity> {
    const { board, memory, self } = this.deps;
    return coveredWork({ board, bandOf: this.bandOf, ...villageReaders(board, memory, self) }, this.covered, players.map((player) => player.username));
  }

  /**
   * A need of this bot ended: the reason is kept by its id; its own, delivered in full or part, scores the taker once
   * (D7), and notes or drops the work it covered (D6).
   */
  ended(need: Need, why: NeedEnd): void {
    this.endings.set(need.id, why);
    if (!sameOwner(need.poster, this.deps.self)) return;
    this.noteCovered(need, why);
    if (need.taker === null || (why !== "delivered" && !partGiven(need))) return;
    this.deps.helped?.(need.taker, helpedText(need));
  }

  /** A need delivered in full covers its work by its taker; one that left the work undone drops the cover (saved on a change). */
  private noteCovered(need: Need, why: NeedEnd): void {
    const was = this.covered[need.activity];
    if (why === "delivered" && need.taker !== null) {
      if (was !== need.taker) this.saveHelp({ kind: "help", covered: { ...this.covered, [need.activity]: need.taker } });
    } else if (was !== undefined && endedUndone(need, why)) {
      const { [need.activity]: _gone, ...rest } = this.covered;
      this.saveHelp({ kind: "help", covered: rest });
    }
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

type GiveStep = Extract<Step, { skill: "give_item" }>;
type Finish = (outcome: "done" | "failed", detail: string) => void;

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** How many of the needed items were given or are carried now, each item capped at its count. */
function reached(need: Need, inventory: BotSnapshot["inventory"]): number {
  return need.items.reduce((sum, { item, count }) => sum + Math.min(count, givenOf(need, item) + carriedOf(inventory, item)), 0);
}

/** Whether `step` hands over an item of the errand to the one who asked: it counts for the need and pays no trade. */
export function isHandOver(objective: Objective, step: Step): boolean {
  const { errand } = objective;
  return errand !== undefined && step.skill === "give_item" && same(step.player, errand.poster) && errand.items.some(({ item }) => item === step.item);
}

/**
 * Runs a step of an errand: the board hears what is carried before and after it, and what a hand-over gave. While a give
 * runs, or with all that is owed in the bag, the need is held (its quiet clock waits). A step of no errand, or of a need
 * that is over, just runs.
 */
export async function errandStep(host: ErrandHost, work: Work, step: Step, run: () => Promise<SkillResult>): Promise<SkillResult> {
  const { errand } = work.objective;
  const { help } = host;
  const need = errand === undefined ? null : help?.board.needOf(errand.needId) ?? null;
  if (help === undefined || need === null || need.taker === null) return run();
  const hand = step.skill === "give_item" && isHandOver(work.objective, step) ? step : null;
  await report(host, help, need.id, hand !== null);
  let result: SkillResult;
  let after: BotSnapshot | null = null;
  try {
    result = await run();
    if (hand !== null) countHandOver(host, help, need, hand, result);
  } finally {
    after = await report(host, help, need.id, false);
  }
  return hand === null ? result : told(help, need, result, after);
}

/** Tells the board the taker's step: what of the need is carried or given, and whether it is held. An unreadable bag is not held. */
async function report(host: ErrandHost, help: HelpHost, id: string, giving: boolean): Promise<BotSnapshot | null> {
  const snapshot = await host.options.runtime.status().catch(() => null);
  const need = help.board.needOf(id);
  if (need === null) return snapshot;
  const count = snapshot === null ? 0 : reached(need, snapshot.inventory);
  const held = giving || (snapshot !== null && need.items.every(({ item, count: wanted }) => givenOf(need, item) + carriedOf(snapshot.inventory, item) >= wanted));
  help.board.progressNeed(id, count, held);
  return snapshot;
}

/**
 * What the poster took of a hand-over counts for the need, up to what was owed when it began; more than that is a give like
 * any other. `before` is the need as the step found it: the poster may report the same items while the give runs.
 */
function countHandOver(host: ErrandHost, help: HelpHost, before: Need, give: GiveStep, result: SkillResult): void {
  if (result.status !== "done" || result.taken === undefined) return;
  const had = givenOf(before, give.item);
  const owed = Math.max(0, (before.items.find(({ item }) => item === give.item)?.count ?? 0) - had);
  const counted = Math.min(result.taken, owed);
  if (counted > 0) help.board.givenNeed(before.id, "taker", give.item, had + counted);
  if (result.taken > counted) host.relations?.gaveOutside(give.player, give.item, result.taken - counted);
}

/** The hand-over's result, with where the poster is when it did not reach them, or what is still owed after a part. */
function told(help: HelpHost, need: Need, result: SkillResult, after: BotSnapshot | null): SkillResult {
  if (result.status === "failed" && result.reason !== "recipient_busy") {
    const where = after === null ? null : whereIs(help, need.poster, after, result.reason === "recipient_unreachable");
    return where === null ? result : { ...result, detail: `${result.detail}; ${where}` };
  }
  const open = help.board.needOf(need.id);
  if (result.status !== "done" || (result.taken ?? 0) === 0 || open === null) return result;
  return { ...result, detail: `${result.detail}; you still owe ${quoted([open.poster])} ${describeItemList(stillOwed(open))}: give_item them too.` };
}

/** Where the poster's own peer says it stands, when that is elsewhere than beside the taker; null when it does not say. */
function whereIs(help: HelpHost, poster: string, me: BotSnapshot, unreachable: boolean): string | null {
  const at = help.board.positionOf(poster);
  if (at === null) return null;
  const name = quoted([poster]);
  if (at.dimension !== undefined && !sameDimension(at.dimension, me.dimension)) return `${name} is in ${bareDimension(at.dimension)}, not in your dimension: go there, then give_item again.`;
  const far = Math.hypot(at.x - me.position.x, at.y - me.position.y, at.z - me.position.z) > BESIDE_RANGE;
  if (!far && !unreachable) return null;
  return `${name} is at ${Math.floor(at.x)} ${Math.floor(at.y)} ${Math.floor(at.z)}: go_to it, then give_item again.`;
}

/** How an errand's objective ends once its need is over, by why it ended. */
const ENDED: Readonly<Record<NeedEnd, (poster: string) => string>> = {
  delivered: (poster) => `you gave ${poster} all they asked for`,
  lapsed: (poster) => `the ask of ${poster} is over: nothing new reached it in time, or one of you left`,
  declined: (poster) => `the ask of ${poster} is over`,
  failed: (poster) => `the ask of ${poster} was given up`,
  cancelled: (poster) => `${poster} stopped asking for it`,
};

/** At an errand's turn: when its need is over, ends it with why, before any model call. Whether it did. */
export function errandOver(village: { endedWhy(id: string): NeedEnd | null } | null, help: HelpHost | undefined, work: Work, finish: Finish): boolean {
  const { errand } = work.objective;
  if (errand === undefined || work.situation !== null) return false;
  help?.board.needOf(errand.needId); // ends what its clock ends, so the reason is told
  const why = village?.endedWhy(errand.needId) ?? null;
  if (why === null) return false;
  finish(why === "delivered" ? "done" : "failed", ENDED[why](quoted([errand.poster])));
  return true;
}

/** The need the errand still has open as its taker, or null. */
function openErrand(help: HelpHost | undefined, objective: Objective): Need | null {
  const need = objective.errand === undefined ? null : help?.board.needOf(objective.errand.needId) ?? null;
  return need !== null && need.taker !== null && help !== undefined && same(need.taker, help.self) ? need : null;
}

/**
 * An errand that ends, or is stopped, with its need still open has failed it: the need ends and the poster is told. Any
 * other end is returned as it is.
 */
export function errandClose(help: HelpHost | undefined, objective: Objective, outcome: "done" | "failed", detail: string): { outcome: "done" | "failed"; detail: string } {
  const need = openErrand(help, objective);
  if (need === null) return { outcome, detail };
  help?.board.endNeed(need.id, "failed");
  return { outcome: "failed", detail };
}

/** What a "done" of the errand's work is answered with, once, while some is still owed (`llm-mind.ts` `finishDone`). */
export function errandInput(help: HelpHost | undefined, objective: Objective): Pick<WorkInput, "errandOwes"> {
  const need = openErrand(help, objective);
  if (need === null) return {};
  return { errandOwes: `you still owe ${quoted([need.poster])} ${describeItemList(stillOwed(need))}: give_item them, or say "done" again to give this up.` };
}
