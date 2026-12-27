// One bot's care give (collaboration S3 D8): a give_item of its own goal to a member offered the item's family takes the
// care hold before it runs. What an open or held trade wants of it goes to the trade; the rest is a care: the offer hidden
// (`care.ts` `given`), a `cared` journal line. A give that brought no care frees the hold it took.
import type { Step } from "../actions.ts";
import type { AgentOptions } from "../agent.ts";
import type { Work } from "../agent/work.ts";
import { isHomeKind, type MemberNeed } from "../caring-finders.ts";
import { same } from "../conversation/state.ts";
import { isFoodStack } from "../gathering/food-source.ts";
import type { AgentRelations } from "../relations/agent-relations.ts";
import { carriedOf } from "../relations/items.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { isHandOver } from "./errand.ts";

/** What a care give reads of the bot's step runner. `village` and the village board are absent without a village. */
export interface CareGiveHost {
  readonly options: Pick<AgentOptions, "villageBoard" | "persona" | "journal">;
  readonly village?: { memberNeeds?(): readonly MemberNeed[] } | null;
  readonly relations: Pick<AgentRelations, "trades"> | null;
}

/** What of a give's items were a care: `given`, the member took them; `free`, they left the bag as one (taken or not yet). */
export interface CareCount {
  readonly given: number;
  readonly free: number;
}

const NO_CARE: CareCount = { given: 0, free: 0 };

type GiveStep = Extract<Step, { skill: "give_item" }>;

/** The member's family this give answers, or null: an order, a hand-off or an errand's hand-over is no care of the bot's own. */
function offeredFamily(host: CareGiveHost, work: Work, step: GiveStep, snapshot: BotSnapshot): MemberNeed | null {
  const { requester, handoff } = work.objective;
  if (requester !== null || handoff !== undefined || isHandOver(work.objective, step)) return null;
  const stack = snapshot.inventory.find((held) => held.name === step.item);
  if (stack === undefined) return null;
  return host.village?.memberNeeds?.().find((need) => same(need.member, step.player) && !isHomeKind(need.kind)
    && (need.kind === "food" ? isFoodStack(stack) : stack.families?.includes(need.family) === true)) ?? null;
}

/** How many of `tossed` the member's trades want: they take those first, only the rest is a care. */
function tradePart(host: CareGiveHost, step: GiveStep, tossed: number): number {
  return host.relations?.trades.wantedByTrades(step.player, step.item, tossed) ?? 0;
}

/**
 * The count of a give of `tossed` items that ran: what trades want of it first, the rest a care. Nothing for a give that did
 * not end done (refused, cut or stopped). A runtime that names no recipient count: the whole give was taken.
 */
function careCount(host: CareGiveHost, step: GiveStep, tossed: number, result: SkillResult | undefined): CareCount {
  if (result?.status !== "done") return NO_CARE;
  const wanted = tradePart(host, step, tossed);
  return { given: Math.max(0, (result.taken ?? tossed) - wanted), free: Math.max(0, tossed - wanted) };
}

/** Runs a step; a give that is a care is held, counted and recorded around it. Any other step just runs. */
export async function careStep(host: CareGiveHost, work: Work, step: Step, snapshot: BotSnapshot, run: () => Promise<SkillResult>): Promise<{ readonly result: SkillResult; readonly care: CareCount }> {
  const book = host.options.villageBoard?.care;
  const need = book === undefined || step.skill !== "give_item" ? null : offeredFamily(host, work, step, snapshot);
  if (book === undefined || need === null || step.skill !== "give_item") return { result: await run(), care: NO_CARE };
  const { username: self } = host.options.persona;
  const { member, family } = need;
  // Offered just now, so no other carer holds it: the take cannot be refused.
  book.hold(member, family, self);
  // A drop tosses no more than is carried; the member may take them before the give answers, so the trade part is off from the start.
  const tossed = Math.min(step.count, carriedOf(snapshot.inventory, step.item));
  const settle = book.sending(self, member, step.item, tossed - tradePart(host, step, tossed));
  let result: SkillResult | undefined;
  let care = NO_CARE;
  try {
    result = await run();
  } finally {
    care = careCount(host, step, tossed, result);
    settle(care.free);
    if (care.given > 0) {
      book.given(self, member, family);
      host.options.journal?.({ kind: "village", event: "cared", member, family, detail: `${care.given} ${step.item} to ${member}` });
    } else book.release(member, family, self);
  }
  return { result, care };
}
