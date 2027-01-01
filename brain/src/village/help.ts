// ask_help: a member asks the members of its village that love or like a work to fetch items of it (collaboration S2b,
// spec D4). It posts the need on the village board, then whispers each helper; the answer comes later, through their
// chat: what the helper's chat call is shown of the need, and what its "help" answer does (spec D5).
import { randomUUID } from "node:crypto";
import { sameOwner } from "../../../src/world/plots.ts";
import { ACTIVITIES, describeActivity, type Activity } from "../activities.ts";
import { feelingOf } from "../activity-draw.ts";
import { withoutOrder } from "../answer-reply.ts";
import { describeItemList, type Step } from "../actions.ts";
import type { GameFacts } from "../agent/game-facts.ts";
import type { ChatDecision, ChatInput, Objective } from "../mind.ts";
import type { Preferences } from "../persona.ts";
import type { Band } from "../relations/types.ts";
import type { BotRuntime, ItemCount, Position } from "../runtime-client.ts";
import { onceEach } from "../skills/ask-chest.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import type { VillageBoard } from "./board.ts";
import { progressText, type Need, type NeedBounds } from "./need.ts";
import type { HelpNote } from "./notes.ts";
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

/** Whether `name` is one the bot asks for work (spec D3): a member it does not dislike; `felt`: its own band for them. */
export function isPartner(members: readonly string[], felt: Band, name: string): boolean {
  return members.some((member) => member.toLowerCase() === name.toLowerCase()) && felt !== "dislike" && felt !== "enemy";
}

/** What choosing who to ask reads: the bot's members, how it rates them and what they told. */
export type HelperView = Pick<HelpHost, "members" | "bandOf" | "tastesOf"> & { readonly board: Pick<VillageBoard, "isLocal"> };

/** The `ask_help` step as a text gives it to the model: no prompt carries its form. */
export function askHelpForm(items: readonly ItemCount[]): string {
  return JSON.stringify({ skill: "ask_help", items, say: "<your words>" });
}

/**
 * The members to ask for work of `activity`: on this board, in the game, not in this bot's dislike or enemy band, and
 * loving or liking that work.
 */
export function helpers(host: HelperView, activity: Activity, inGame: readonly string[]): string[] {
  const present = new Set(inGame.map((name) => name.toLowerCase()));
  return host.members().filter((name) => {
    if (!host.board.isLocal(name) || !present.has(name.toLowerCase())) return false;
    if (!isPartner([name], host.bandOf(name), name)) return false;
    const feeling = feelingOf(activity, host.tastesOf(name));
    return feeling === "loves" || feeling === "likes";
  });
}

/**
 * The activities of the "help" note whose taker the bot would still ask for them now (spec D6): a member that covered a
 * work by fetching all of a need. The draw of what it feels like doing leaves them out.
 */
export function coveredWork(host: HelperView, covered: HelpNote["covered"], inGame: readonly string[]): ReadonlySet<Activity> {
  return new Set(ACTIVITIES.filter((activity) => {
    const taker = covered[activity];
    return taker !== undefined && helpers(host, activity, inGame).some((name) => sameOwner(name, taker));
  }));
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
  if (open !== null) {
    const came = progressText(open);
    return failed(`you already asked for ${describeActivity(activity)} (${describeItemList(open.items)}${came === "" ? "" : `; ${came}`}): do something else, or stop asking with {"skill":"ask_help","cancel":true}.`);
  }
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
      context.tellCard?.(name);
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
  return { status: "done", detail: `asked ${quoted(open.to)} for ${what}: no yes yet. The ask for these is made; your other work is open to go on with, or say "done" for now. With no yes in ${minutes} ${minutes === 1 ? "minute" : "minutes"} the ask is over.` };
}

/** The need a chat call is shown: its id, which alone a "help" answer applies to, and what its line says. */
export interface ShownNeed {
  readonly id: string;
  readonly facts: NonNullable<ChatInput["need"]>;
}

/** Whether `speaker` asked this bot for a need nobody took yet: its whisper is heard though it names nobody. */
export function asksMe(host: HelpHost | undefined, speaker: string): boolean {
  return host !== undefined && host.board.needFor(host.self, speaker) !== null;
}

/** The newest untaken need `speaker` asked of this bot, as its chat call shows it; `mine`: this bot's own preferences. */
export function shownNeed(host: HelpHost | undefined, speaker: string, mine: Preferences | undefined): ShownNeed | undefined {
  const need = host?.board.needFor(host.self, speaker) ?? null;
  if (host === undefined || need === null) return undefined;
  const { id, poster, items, activity } = need;
  return { id, facts: { from: poster, list: items, work: activity, theirs: feelingOf(activity, host.tastesOf(poster)), mine: feelingOf(activity, mine), held: host.board.heldBy(host.self) } };
}

/**
 * Applies a "help" answer to the need the call was shown. A yes that takes it returns the errand to put on the stack; a
 * no declines it; no answer leaves it open. Null when there is no errand to take on.
 */
export function answerNeed(host: HelpHost | undefined, answer: ChatDecision["help"], shown: ShownNeed | undefined, log: (line: string) => void): Objective | null {
  if (host === undefined || answer === undefined || shown === undefined) return null;
  const { id, facts: { from, list, work } } = shown;
  if (answer === "no") {
    host.board.declineNeed(id, host.self);
    return null;
  }
  if (!host.board.takeNeed(id, host.self)) {
    log(`village: the need of ${from} (${describeItemList(list)}) is over or taken: the yes is not applied`);
    return null;
  }
  return { text: errandText(from, list, host.board.cardOf(host.self, from)?.door ?? null), requester: null, purpose: work, needErrand: { needId: id, poster: from, items: list } };
}

/**
 * The errand's objective as the model reads it; `home` is the door of the poster's card, null when it told none. It says
 * that give_item walks to a player it sees (`give-item.ts`): told only the home, the model went there first (bench,
 * 25 Dec). Out of sight, the failed result carries the next step.
 */
export function errandText(poster: string, items: readonly ItemCount[], home: Position | null): string {
  const to = quoted([poster]);
  const place = home === null ? "" : ` (their home: ${home.x} ${home.y} ${home.z})`;
  return `${to} asked you for ${describeItemList(items)} and you said yes: get them, then give_item them to ${to}${place}. give_item walks to ${to} by itself, so call it without a go_to first; when it cannot reach them, its result says what to do.`;
}

/**
 * A reply with "help" is an answer, not an order: its `act` or `later` route, its request, its trade and what it asks of
 * others (`asksOf`) are dropped (logged), and a yes drops a stop too, which would end the errand it just took.
 */
export function helpOnly(decision: ChatDecision, speaker: string, log: (line: string) => void): ChatDecision {
  const order = decision.route === "act" || decision.route === "later" || (decision.route === "stop" && decision.help === "yes");
  const answer = decision.help === undefined ? null : withoutOrder(decision, order);
  if (answer === null) return decision;
  log(`the line answers ${speaker}'s need (help ${decision.help}): its request and trade are not taken${decision.request === "" ? "" : ` (${JSON.stringify(decision.request)})`}`);
  return answer;
}

/** What the bot asks its village for now: its own open needs. */
export function myOpenNeeds({ board, self }: Pick<HelpHost, "board" | "self">): readonly Need[] {
  return ACTIVITIES.flatMap((activity) => board.openNeed(self, activity) ?? []);
}

/** Ends every open need of the bot, or says there is none. */
function cancelNeeds(host: HelpHost): SkillResult {
  const open = myOpenNeeds(host);
  if (open.length === 0) return { status: "done", detail: "you have no open ask: there is nothing to stop, so go on with your goal.", told: true };
  for (const need of open) host.board.endNeed(need.id, "cancelled");
  return { status: "done", detail: `you stopped asking for ${open.map((need) => describeItemList(need.items)).join(" and ")}: get them yourself, or go on with something else.` };
}
