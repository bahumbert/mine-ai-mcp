// ask_help: a member asks the members of its village that love or like a work to fetch items of it (collaboration S2b,
// spec D4). It posts the need on the village board, then whispers each helper; the answer comes later, through their chat.
import { randomUUID } from "node:crypto";
import { ACTIVITIES, describeActivity, type Activity } from "../activities.ts";
import { feelingOf } from "../activity-draw.ts";
import { describeItemList, type Step } from "../actions.ts";
import type { GameFacts } from "../agent/game-facts.ts";
import type { Preferences } from "../persona.ts";
import type { Band } from "../relations/types.ts";
import type { BotRuntime, ItemCount } from "../runtime-client.ts";
import { onceEach } from "../skills/ask-chest.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import type { VillageBoard } from "./board.ts";
import type { NeedBounds } from "./need.ts";
import { workOf, type WorkLeaf } from "./work-of.ts";

/** What asking for help reads of the bot it belongs to; it reads no other bot's store or memory (ADR-035 point 6). */
export interface HelpHost {
  readonly board: VillageBoard;
  readonly self: string;
  /** The members of its village, by name. */
  members(): readonly string[];
  /** How this bot rates a member now (its own record). */
  bandOf(name: string): Band;
  /** The preference lists a member told on its card; absent when it told none. */
  tastesOf(name: string): Preferences | undefined;
  readonly facts: Pick<GameFacts, "withActivities">;
  readonly bounds: NeedBounds;
}

type AskHelpStep = Extract<Step, { skill: "ask_help" }>;

const MINUTE_MS = 60_000;
const NOT_OWN_GOAL = "ask_help is only for a goal of your own: go on without it.";

const failed = (detail: string): SkillResult => ({ status: "failed", detail });
/** Names as a result reads them: each quoted, joined with "and". */
export const quoted = (names: readonly string[]): string => names.map((name) => JSON.stringify(name)).join(" and ");

/**
 * The members to ask for work of `activity`: on this board, in the game, not in this bot's dislike or enemy band, and
 * loving or liking that work.
 */
export function helpers(host: HelpHost, activity: Activity, inGame: readonly string[]): string[] {
  const present = new Set(inGame.map((name) => name.toLowerCase()));
  return host.members().filter((name) => {
    if (!host.board.isLocal(name) || !present.has(name.toLowerCase())) return false;
    const band = host.bandOf(name);
    if (band === "dislike" || band === "enemy") return false;
    const feeling = feelingOf(activity, host.tastesOf(name));
    return feeling === "loves" || feeling === "likes";
  });
}

/** Posts a need for the step's items and whispers each helper, or ends the open needs (`cancel`); refused outside an own goal. */
export async function askHelp(context: SkillContext, step: AskHelpStep): Promise<SkillResult> {
  const host = context.help;
  if (host === undefined) return failed("there is nobody of a village to ask: get it yourself.");
  if (context.requester !== undefined || context.ownObjective !== true) return failed(NOT_OWN_GOAL);
  // The schema gives no items and no words only with "cancel".
  if (step.items === undefined || step.say === undefined) return cancelNeeds(host);
  const items = onceEach(step.items);
  const work = await activityOfItems(context.runtime, host, items);
  if ("refused" in work) return failed(work.refused);
  const { activity } = work;
  const open = host.board.openNeed(host.self, activity);
  if (open !== null) return failed(`you already asked for ${describeActivity(activity)} (${describeItemList(open.items)}): do something else, or stop asking with {"skill":"ask_help","cancel":true}.`);
  const snapshot = await context.runtime.status();
  context.signal.throwIfAborted();
  const to = helpers(host, activity, snapshot.players.map((player) => player.username));
  if (to.length === 0) return failed(`nobody here likes ${describeActivity(activity)}: get it yourself.`);
  // Posted before the first whisper: a helper may read its line and answer before the send returns.
  const id = randomUUID();
  host.board.postNeed({ id, poster: host.self, items, activity, to, bounds: host.bounds });
  await whisperEach(context, host, { id, activity, to }, step.say);
  return askedResult(host, { id, activity, items });
}

/** The one activity that gets all the items, or why they cannot be asked for together. */
async function activityOfItems(runtime: BotRuntime, host: HelpHost, items: readonly ItemCount[]): Promise<{ activity: Activity } | { refused: string }> {
  const leaves: WorkLeaf[] = [];
  for (const { item, count } of items) {
    const found = await workOf(runtime, host.facts, item, count);
    // Nothing to fetch is also the answer for "food", which is no single item (`workOf`).
    if (found.length === 0) return { refused: `"${item}" cannot be asked for: it is no single item with a known way to get it, or what you carry already makes it: get it yourself.` };
    leaves.push(...found);
  }
  const activities = new Set(leaves.map((leaf) => leaf.activity));
  const [activity] = activities;
  if (activity !== undefined && activities.size === 1) return { activity };
  const each = [...new Set(leaves.map((leaf) => `${leaf.item} (${describeActivity(leaf.activity)})`))];
  return { refused: `these need different work: ${each.join(", ")}: ask for one kind of work at a time.` };
}

/**
 * Whispers `say` to each helper until one takes the need or it is over. The need's clock starts at the end, for those
 * whose whisper was not refused, whatever stops the loop: a need never whispered would never lapse.
 */
async function whisperEach(context: SkillContext, host: HelpHost, need: { id: string; activity: Activity; to: readonly string[] }, say: string): Promise<void> {
  const sent: string[] = [];
  try {
    for (const name of need.to) {
      context.signal.throwIfAborted();
      const open = host.board.openNeed(host.self, need.activity);
      if (open?.id !== need.id || open.taker !== null) return;
      const said = await context.runtime.say(say, name);
      if (said.status !== "succeeded") continue;
      sent.push(name);
      context.recordOwnWhisper?.(say, name);
    }
  } finally {
    host.board.whispered(need.id, sent);
  }
}

/** What the whispers left: the need over, taken, or waiting for a yes. */
function askedResult(host: HelpHost, asked: { id: string; activity: Activity; items: readonly ItemCount[] }): SkillResult {
  const open = host.board.openNeed(host.self, asked.activity);
  const what = describeItemList(asked.items);
  if (open?.id !== asked.id) return failed(`nobody will fetch ${what} for you: get it yourself.`);
  const goOn = `go on with something else, or say "done" for now.`;
  if (open.taker !== null) return { status: "done", detail: `${JSON.stringify(open.taker)} already said yes to fetching ${what}: ${goOn}` };
  const minutes = host.bounds.answerMs / MINUTE_MS;
  return { status: "done", detail: `asked ${quoted(open.to)} for ${what}: ${goOn} With no yes in ${minutes} ${minutes === 1 ? "minute" : "minutes"}, get it yourself.` };
}

/** Ends every open need of the bot, or says there is none. */
function cancelNeeds(host: HelpHost): SkillResult {
  const open = ACTIVITIES.flatMap((activity) => host.board.openNeed(host.self, activity) ?? []);
  if (open.length === 0) return { status: "done", detail: "you have no open ask: there is nothing to stop, so go on with your goal.", told: true };
  for (const need of open) host.board.endNeed(need.id, "cancelled");
  return { status: "done", detail: `you stopped asking for ${open.map((need) => describeItemList(need.items)).join(" and ")}: get them yourself, or go on with something else.` };
}
