// The offer before a fetch of disliked work (collaboration S2b, spec D3): a get_items or collect_block step of an own goal
// whose materials are work the bot dislikes or hates, while a member who likes it is in the game, is answered once with the
// ask_help form and not run; while a need of that work is open, every such step is answered with it.
import { ACTIVITIES, type Activity } from "../activities.ts";
import { feelingOf } from "../activity-draw.ts";
import { describeItemList, type Step } from "../actions.ts";
import type { AgentOptions } from "../agent.ts";
import { isOwnGoal, type Work } from "../agent/work.ts";
import { takeableStock, chestKey, grantKey, loanGrantsLeft, loansIn, nextChestStop, type HeldStock } from "../gathering/chest-stock.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { FOOD } from "../gathering/food-source.ts";
import { CHEST_FETCH_RANGE, MAX_CHEST_STOPS } from "../gathering/limits.ts";
import { bareDimension } from "../land/plots.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { ChestLoan } from "../relations/chest-board.ts";
import type { BotRuntime, BotSnapshot, ItemCount } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import { answersCarried } from "../skills/get-items-carried.ts";
import { helpers, quoted, type HelpHost } from "./help.ts";
import { lyingAtFeet, progressText, stillToGive, type Need } from "./need.ts";
import { workOf, type WorkLeaf } from "./work-of.ts";

/** What the offer reads of the bot's step runner. `help` is absent without a village. */
export interface NoticeHost {
  readonly help?: HelpHost;
  readonly options: Pick<AgentOptions, "runtime" | "persona" | "chestBoard" | "log">;
}

/** A disliked work of the step: how the bot feels about it, and what of it is still to get, the most first. */
interface DislikedWork {
  readonly activity: Activity;
  readonly feeling: "dislikes" | "hates";
  readonly wanted: readonly ItemCount[];
}

/** What the offer says: the work, the members to ask with what each feels for it, and what is to get, the most first. */
export interface Offer {
  readonly activity: Activity;
  readonly feeling: "dislikes" | "hates";
  readonly helpers: readonly { readonly name: string; readonly feeling: "loves" | "likes" }[];
  readonly wanted: readonly ItemCount[];
}

/** The most one `ask_help` entry asks for, and its most entries (the step's schema). */
const ASKED_COUNT = 64;
const ASKED_ITEMS = 2;
const MINUTE_MS = 60_000;

/**
 * The answer that replaces the step (a `told` result: nothing runs), or null to run it. The offer is made once per work and
 * objective (`help:<activity>` in `work.sentBackSteps`); an open need is answered every time. A get_items of items already
 * carried is left to that answer (`get-items-carried.ts`). A read that throws runs the step and is logged; a stopped step
 * (`context.signal`) is answered nothing and uses no offer.
 */
export async function helpNotice(host: NoticeHost, work: Work, step: Step, snapshot: BotSnapshot, context: Pick<SkillContext, "signal" | "toldItems">): Promise<string | null> {
  const { help } = host;
  const { signal, toldItems } = context;
  if (help === undefined || !isOwnGoal(work) || (step.skill !== "get_items" && step.skill !== "collect_block")) return null;
  if (step.skill === "get_items" && answersCarried(toldItems, snapshot.inventory, step.items)) return null;
  // With no member to ask, or no work the bot would hand on, the step's recipes and chests are not read.
  const { preferences } = host.options.persona;
  if (help.members().length === 0 || (preferences?.dislikes.length ?? 0) + (preferences?.hates.length ?? 0) === 0) return null;
  try {
    const disliked = dislikedWork(await leavesToGet(host, help, await fetched(host.options.runtime, step), snapshot), host.options.persona.preferences);
    if (signal.aborted) return null;
    for (const { activity } of disliked) {
      const need = help.board.openNeed(help.self, activity);
      if (need !== null) return openNeedText(need, monotonicNow(), snapshot.dimension);
    }
    return offerOf(host, help, work, disliked, snapshot);
  } catch (error) {
    host.options.log(`help offer not checked, the step runs: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** What the step would fetch: `get_items`' entries but the any-food one, or `count` of what the block of `collect_block` drops. */
async function fetched(runtime: BotRuntime, step: Extract<Step, { skill: "get_items" | "collect_block" }>): Promise<readonly ItemCount[]> {
  if (step.skill === "get_items") return step.items.filter(({ item }) => item !== FOOD);
  const drops = (await runtime.blockDrops([step.block]))[step.block] ?? [];
  const drop = drops.includes(step.block) ? step.block : drops[0];
  return drop === undefined ? [] : [{ item: drop, count: step.count }];
}

/**
 * What is still to get from the world for `wanted`: its leaves (`workOf`), less what the bot's usable chests hold, of the
 * items asked for first (a get_items takes them from there) and then of the leaves.
 */
async function leavesToGet(host: NoticeHost, help: HelpHost, wanted: readonly ItemCount[], snapshot: BotSnapshot): Promise<readonly WorkLeaf[]> {
  const { runtime, chestBoard } = host.options;
  const leaves = await leavesOf(runtime, help, wanted);
  if (leaves.length === 0) return leaves;
  const names = [...new Set([...wanted, ...leaves].map(({ item }) => item))];
  const loans = chestBoard === undefined ? new Map<string, ChestLoan>() : loansIn(chestBoard, help.self, snapshot.dimension);
  const stock = await takeableStock(runtime, help.self, loans, names, snapshot.position, snapshot.dimension);
  if (stock.length === 0) return leaves;
  const grants = await loanGrantsLeft(runtime, help.self, loans);
  const asked = takenFromChests(wanted, stock, grants, MAX_CHEST_STOPS);
  const rest = asked.made === 0 ? leaves : await leavesOf(runtime, help, asked.short);
  return takenFromChests(rest, asked.stock, asked.grants, MAX_CHEST_STOPS - asked.made).short;
}

/** The leaves of every entry of `wanted`, an item of several entries summed. */
async function leavesOf(runtime: BotRuntime, help: HelpHost, wanted: readonly ItemCount[]): Promise<WorkLeaf[]> {
  const leaves = new Map<string, WorkLeaf>();
  for (const { item, count } of wanted) {
    for (const leaf of await workOf(runtime, help.facts, item, count)) {
      leaves.set(leaf.item, { ...leaf, count: leaf.count + (leaves.get(leaf.item)?.count ?? 0) });
    }
  }
  return [...leaves.values()];
}

/**
 * What `needs` are still short of after the chest stops a fetch would make (`nextChestStop`, one after another, within
 * get_items' range, at most `stops` of them), how many were made, and the stock and grants they leave.
 */
function takenFromChests<T extends ItemCount>(needs: readonly T[], stock: readonly HeldStock[], grants: ReadonlyMap<string, number>, stops: number): { readonly short: T[]; readonly made: number; readonly stock: readonly HeldStock[]; readonly grants: ReadonlyMap<string, number> } {
  const short = new Map(needs.map((need) => [need.item, need]));
  const allowed = new Map(grants);
  const visited = new Set<string>();
  let left = stock;
  while (visited.size < stops) {
    const stop = nextChestStop([...short.values()], left.filter((row) => !visited.has(chestKey(row))), CHEST_FETCH_RANGE, allowed);
    if (stop === undefined) break;
    visited.add(chestKey(stop));
    for (const { item, count } of stop.takes) {
      short.set(item, { ...short.get(item)!, count: short.get(item)!.count - count });
      left = left.map((row) => row.item === item && chestKey(row) === chestKey(stop) ? { ...row, count: row.count - count } : row);
      if (stop.owner !== undefined) allowed.set(grantKey(stop.owner, item), (allowed.get(grantKey(stop.owner, item)) ?? 0) - count);
    }
  }
  return { short: [...short.values()].filter(({ count }) => count > 0), made: visited.size, stock: left, grants: allowed };
}

/** The works of `leaves` the bot dislikes or hates, each with its items, the work with the most items first. */
function dislikedWork(leaves: readonly WorkLeaf[], preferences: AgentOptions["persona"]["preferences"]): readonly DislikedWork[] {
  const total = (items: readonly ItemCount[]) => items.reduce((sum, { count }) => sum + count, 0);
  return ACTIVITIES.flatMap((activity): DislikedWork[] => {
    const feeling = feelingOf(activity, preferences);
    const wanted = leaves.filter((leaf) => leaf.activity === activity).map(({ item, count }) => ({ item, count })).sort((a, b) => b.count - a.count);
    return (feeling === "dislikes" || feeling === "hates") && wanted.length > 0 ? [{ activity, feeling, wanted }] : [];
  }).sort((a, b) => total(b.wanted) - total(a.wanted));
}

/**
 * The offer of the largest disliked work that has a member to ask and no ask ended undelivered within
 * `offersForgetMinutes`, noted on the objective; null when there is none or it was already made.
 */
function offerOf(host: NoticeHost, help: HelpHost, work: Work, disliked: readonly DislikedWork[], snapshot: BotSnapshot): string | null {
  const forgetMs = host.options.persona.settings.relations.offersForgetMinutes * MINUTE_MS;
  const inGame = snapshot.players.map((player) => player.username);
  for (const { activity, feeling, wanted } of disliked) {
    if (help.board.endedLately(help.self, activity, forgetMs)) continue;
    const to = helpers(help, activity, inGame);
    if (to.length === 0) continue;
    const key = `help:${activity}`;
    if (work.sentBackSteps.has(key)) return null;
    work.sentBackSteps.add(key);
    const named = to.map((name) => ({ name, feeling: feelingOf(activity, help.tastesOf(name)) === "loves" ? "loves" as const : "likes" as const }));
    return offerText({ activity, feeling, helpers: named, wanted });
  }
  return null;
}

/** The offer as the model reads it: the fact, the `ask_help` form with at most two entries of 64, and how to go on alone. */
export function offerText({ activity, feeling, helpers: to, wanted }: Offer): string {
  const felt = [...new Set(to.map((helper) => helper.feeling))];
  const verb = felt.length > 1 ? "love or like" : felt[0] === "loves" ? (to.length > 1 ? "love" : "loves") : (to.length > 1 ? "like" : "likes");
  const asked = wanted.slice(0, ASKED_ITEMS);
  const items = asked.map(({ item, count }) => ({ item, count: Math.min(count, ASKED_COUNT) }));
  const capped = asked.filter(({ count }) => count > ASKED_COUNT).map(({ item, count }) => `${ASKED_COUNT} of the ${count} ${asked.length > 1 ? `${item} ` : ""}you need`);
  const form = JSON.stringify({ skill: "ask_help", items, say: "<your words>" });
  return `not started: ${activity} is work you ${feeling === "hates" ? "hate" : "dislike"}, and ${quoted(to.map(({ name }) => name))} of your village ${verb} it. To ask them, send ${form}${capped.length === 0 ? "" : ` (${capped.join(", ")})`}. To do it yourself, send your step again.`;
}

/**
 * What the one who said yes is at: fetching, or done with what it left on the ground for the asker to walk over. The
 * spot's dimension is named only when it is not the asker's `here`.
 */
function takerDoes(need: Need, taker: string, here: string): string {
  const lying = lyingAtFeet(need);
  const at = need.atFeetAt;
  const name = JSON.stringify(taker);
  const { unsure } = need;
  if (lying.length === 0 && unsure !== undefined && stillToGive(need).length === 0) return `${name} may have put ${describeItemList(unsure.items)} in your chest at ${unsure.at.x} ${unsure.at.y} ${unsure.at.z}: the deposit was not counted`;
  if (lying.length === 0 || at === undefined) return `${name} said yes and is fetching it`;
  const place = `${at.x} ${at.y} ${at.z}`;
  const left = `${name} left ${describeItemList(lying)} for you on the ground at ${place}`;
  if (sameDimension(at.dimension, here)) return `${left}: go_to ${place} picks up what still lies there`;
  return `${left} in ${bareDimension(at.dimension)}, not in your dimension: go there, then go_to ${place} picks up what still lies there`;
}

/** The answer while a need is open: who was asked or said yes, what, how long ago, and how to stop asking. `here`: the asker's dimension. */
export function openNeedText(need: Need, now: number, here: string): string {
  const minutes = Math.floor((now - (need.postedAt ?? now)) / MINUTE_MS);
  const asked = need.taker === null ? need.to : [need.taker];
  const answer = need.taker === null ? "no answer yet" : takerDoes(need, need.taker, here);
  const came = progressText(need);
  return `not started: you asked ${quoted(asked)} for ${describeItemList(need.items)} ${minutes} min ago; ${came === "" ? "" : `${came}; `}${answer}. Do something else, or stop asking with {"skill":"ask_help","cancel":true}.`;
}
