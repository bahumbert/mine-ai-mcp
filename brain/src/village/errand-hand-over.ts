// An errand's hand-over to the one who asked (collaboration S2b, spec D5; village run PL1, 28 Dec): the give, what goes
// of it when the asker keeps walking or is out of sight (into their own chest, else the give is tried again), what the
// board is told of it, and what the helper reads of it.
import { sameDimension } from "../bot-data-sql.ts";
import { describeItemList, type Step } from "../actions.ts";
import { seenByMe } from "../gathering/lent-takes.ts";
import { bareDimension } from "../land/plots.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { carriedOf, spareFor } from "../relations/items.ts";
import { leaveInChest, type ChestOfPartner, type UnansweredDeposit } from "../relations/partner-chest.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { BESIDE_RANGE } from "../skills/give-item.ts";
import { findPlayer } from "../skills/positions.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { quoted, type HelpHost } from "./help.ts";
import { bagGivenOf, countOf, lyingAtFeet, stillToGive, type Need } from "./need.ts";

export type GiveStep = Extract<Step, { skill: "give_item" }>;

/** How long one give of an errand starts another try at an asker who keeps walking: each try waits for them to stop. */
const TRY_FOR_MS = 60_000;
/** A busy answer that came sooner than this waited for nothing (a crowded asker): the next would too, so none is sent. */
const WAITED_MS = 5_000;

/** The errand's hand-over as it runs: its bot, its board, the need as the step found it and the give itself. */
export interface HandOver {
  readonly context: SkillContext;
  readonly help: HelpHost;
  readonly need: Need;
  readonly give: GiveStep;
}

/**
 * Runs the give. One that found the asker moving, crowded or out of sight puts the items in the asker's own chest near me;
 * with no such chest, a moving or crowded asker is tried again while the step is not stopped, for {@link TRY_FOR_MS}.
 */
export async function handOver(deal: HandOver, run: () => Promise<SkillResult>): Promise<SkillResult> {
  const { context, help } = deal;
  const started = help.board.time();
  let result = await run();
  let took = help.board.time() - started;
  const chest = await intoTheirChest(deal, result);
  if (chest !== null) return chest;
  let tried = false;
  while (busy(result) && took >= WAITED_MS && help.board.time() - started < TRY_FOR_MS) {
    if (context.signal.aborted) return { status: "stopped" };
    const at = help.board.time();
    result = await run();
    took = help.board.time() - at;
    tried = true;
  }
  if (!tried || !busy(result)) return result;
  const seconds = Math.round((help.board.time() - started) / 1_000);
  return { ...result, detail: `${result.detail} I tried for ${seconds} s and still carry them: give_item again, which follows them; wait only keeps you still.` };
}

const busy = (result: SkillResult): result is Extract<SkillResult, { status: "failed" }> => result.status === "failed" && result.reason === "recipient_busy";

/**
 * The items of a give that did not reach the asker, put in the asker's own chest: the result when any went in (or a stop
 * came), null when there is nothing to do there (they can still be handed over, or the asker has no chest near).
 */
async function intoTheirChest({ context, help, need, give }: HandOver, result: SkillResult): Promise<SkillResult | null> {
  if (result.status !== "failed" || result.reason === "body_taken" || context.self === undefined) return null;
  const snapshot = await context.runtime.status();
  const gone = findPlayer(snapshot, need.poster)?.position === null;
  if (!busy(result) && !gone) return null;
  const count = chestCount(context, need, give, snapshot);
  if (count <= 0) return null;
  const put = { at: null as Position | null, count: 0, unanswered: undefined as UnansweredDeposit | undefined };
  const chest: ChestOfPartner = {
    find: (from) => help.board.chestOf(need.poster, from),
    left: (at, items) => { put.at = at; put.count += items.reduce((sum, entry) => sum + entry.count, 0); },
    unanswered: { get: () => put.unanswered, set: (deposit) => { put.unanswered = deposit; } },
  };
  const why = `Leave ${need.poster} what they asked for in their chest.`;
  const went = await leaveInChest(context, need.poster, [{ item: give.item, count }], chest, { known: null, partnerInView: true, ownCountOnly: true, why });
  if (went === null || went === "in_view") return null;
  // The server never counted the deposit: another toss could give the same items twice, so the board asks no more of them.
  const unknown = put.unanswered?.at;
  if (unknown !== undefined && went.status === "failed") {
    // Nothing of this deposit was counted: an uncounted one books no part (`countUnanswered`).
    help.board.unsureNeed(need, { ...unknown, dimension: snapshot.dimension }, give.item, count);
    return { status: "failed", reason: "deposit_uncounted", detail: `${went.detail}; they may be in ${quoted([need.poster])}'s chest at ${unknown.x} ${unknown.y} ${unknown.z}: give no more of those` };
  }
  // Cut by a stop, a reflex or a death: no toss follows at once.
  if (put.at === null || put.count === 0) return went.status === "stopped" || (went.status === "failed" && "reason" in went && went.reason === "body_taken") ? went : null;
  // The chest first: this deposit may end the need, and the asker's next step then looks for the goods.
  await tellChest(context, need.poster, put.at, snapshot.dimension);
  help.board.storedNeed(need, { ...put.at, dimension: snapshot.dimension }, give.item, put.count);
  const whyNot = gone ? "is out of sight" : "kept moving";
  return { status: "done", taken: put.count, inChest: true, detail: `${quoted([need.poster])} ${whyNot}, so I left ${put.count} ${give.item} in their chest at ${put.at.x} ${put.at.y} ${put.at.z}` };
}

/** How many of the give go into the asker's chest: what is carried and not owed to another, up to what the need still asks. */
function chestCount(context: SkillContext, need: Need, give: GiveStep, snapshot: BotSnapshot): number {
  const owed = countOf(stillToGive(need), give.item);
  const spare = spareFor(carriedOf(snapshot.inventory, give.item), context.owed?.() ?? [], give.item, need.poster);
  return Math.min(give.count, owed, spare);
}

/** Hands the chest's owner what this bot saw in it, so its own data holds the goods (`ChestBoard.report`, as after a put). */
async function tellChest({ chestBoard, runtime, self }: SkillContext, owner: string, at: Position, dimension: string): Promise<void> {
  if (chestBoard === undefined || self === undefined) return;
  const seen = await seenByMe(runtime, self, at, dimension);
  if (seen !== null) chestBoard.report(owner, { by: self, position: at, ...seen });
}

/**
 * What the poster took of a hand-over counts for the need, up to what was owed when it began; more than that is a give like
 * any other. What lies at the poster's feet is told to the board, which counts it once the poster's bag shows it.
 * `need` is as the step found it: the poster may report the same items while the give runs.
 */
export function countHandOver(relations: Pick<AgentRelations, "gaveOutside"> | null, { help, need, give }: Omit<HandOver, "context">, result: SkillResult): void {
  // What went into the poster's chest is counted by `storedNeed`, and was never more than the need still asked.
  if (result.status !== "done" || result.taken === undefined || result.inChest) return;
  const had = bagGivenOf(need, give.item);
  const lying = countOf(lyingAtFeet(need), give.item);
  const owed = countOf(stillToGive(need), give.item);
  const counted = Math.min(result.taken, owed);
  if (counted > 0) help.board.givenNeed(need.id, "taker", give.item, had + counted);
  if (result.taken > counted) relations?.gaveOutside(give.player, give.item, result.taken - counted);
  const left = Math.min(result.atFeet?.count ?? 0, owed - counted);
  const toss = left > 0 && result.atFeet !== undefined ? { ...result.atFeet, count: left } : undefined;
  // What is due once all that lies is picked up: a take after a toss left there raises it too.
  if (toss !== undefined || (lying > 0 && counted > 0)) help.board.leftNeed(need, give.item, had + lying + counted + left, toss);
}

/** The hand-over's result, with where the poster is when it did not reach them, or what is still owed after a part. */
export function told({ help, need, give }: Omit<HandOver, "context">, result: SkillResult, after: BotSnapshot | null): SkillResult {
  if (result.status === "failed" && result.reason === "deposit_uncounted") {
    // A need that ended meanwhile owes nothing.
    const open = help.board.needOf(need.id);
    return { ...result, detail: `${result.detail}${(open !== null && owedNext(open)) || `, and say "done".`}` };
  }
  if (result.status === "failed" && result.reason !== "recipient_busy") {
    const where = after === null ? null : whereIs(help, need.poster, after, result.reason === "recipient_unreachable");
    return where === null ? result : { ...result, detail: `${result.detail}; ${where}` };
  }
  const open = help.board.needOf(need.id);
  if (result.status !== "done" || open === null) return result;
  const lying = result.atFeet !== undefined && lyingAtFeet(open).length > 0;
  if (!lying && (result.taken ?? 0) === 0) return result;
  const waits = lying ? `; it counts when ${quoted([open.poster])} picks it up: give no more of those ${countOf(lyingAtFeet(open), give.item)}` : "";
  const more = owedNext(open) || (lying ? `, and say "done".` : "");
  return { ...result, detail: `${result.detail}${waits}${more}` };
}

/** What the taker still has to give of the need, as a result's next step; empty when nothing is owed. */
function owedNext(need: Need): string {
  const owed = stillToGive(need);
  return owed.length === 0 ? "" : `; you still owe ${quoted([need.poster])} ${describeItemList(owed)}: give_item them too.`;
}

/**
 * Where the poster's own peer says it stands, when that is elsewhere than beside the taker; null when it does not say.
 * For a poster my status does not list, that place is only where it last stood: what to do without it instead.
 */
function whereIs(help: HelpHost, poster: string, me: BotSnapshot, unreachable: boolean): string | null {
  const name = quoted([poster]);
  if (findPlayer(me, poster) === undefined) return `no give can reach ${name} now: say "done", and "done" again if you are told what you still owe, to give this up and keep what you carry.`;
  const at = help.board.positionOf(poster);
  if (at === null) return null;
  if (at.dimension !== undefined && !sameDimension(at.dimension, me.dimension)) return `${name} is in ${bareDimension(at.dimension)}, not in your dimension: go there, then give_item again.`;
  const far = Math.hypot(at.x - me.position.x, at.y - me.position.y, at.z - me.position.z) > BESIDE_RANGE;
  if (!far && !unreachable) return null;
  return `${name} is at ${Math.floor(at.x)} ${Math.floor(at.y)} ${Math.floor(at.z)}: go_to it, then give_item again.`;
}
