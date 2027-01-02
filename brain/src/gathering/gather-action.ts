// Runs one body action for a gathering and reads what its result reports (a tool that broke, blocks broken).
import { z } from "zod";
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import { HELD_BY_THREAT_WORDS, STALLED_CODE } from "../../../src/survival/state/request-stall.ts";
import type { ActOutcome } from "../body.ts";
import { MAX_STEP_TOOL_LOSSES, MAX_TOOL_LOSSES } from "../building/tool-loss.ts";
import { consumedBy, FULL_INVENTORY } from "../inventory-room.ts";
import { NO_KEEP, walkKeepInput, walkRelaxing, type WalkKeep } from "../walk-keep.ts";
import { bringing, type BringingTool } from "./action-yields.ts";
import type { GatherContext, GatherResult } from "./gather-materials.ts";
import { errorCode } from "../runtime-client.ts";
import type { Knowledge } from "./how-to-get.ts";
import { carried } from "./stacks.ts";

/** Tool loss evidence from collect and navigation; older runtimes omitted what remains (2026-11-27) and why it was lost. */
const toolLostSchema = z.object({
  item: z.string(), class: z.string(), remaining: z.string().nullable().default(null), cause: z.string().default(""),
});
const collectedLossSchema = z.object({ collected: z.object({ toolLost: toolLostSchema }) });
const navigationLossSchema = z.object({ navigation: z.object({ toolsLost: z.array(toolLostSchema) }) });

/** Every tool tier lost during an action, from the runtime's structured collect and navigation evidence. */
export function lostTools(result: unknown): readonly { item: string; class: string; remaining: string | null; cause: string }[] {
  const collected = collectedLossSchema.safeParse(result).data?.collected.toolLost;
  const navigation = navigationLossSchema.safeParse(result).data?.navigation.toolsLost ?? [];
  return [...(collected === undefined ? [] : [collected]), ...navigation];
}

/** The words a walking skill adds for one tool loss: why it was lost when known, and what was carried when the action settled. */
export function lostToolDetail(loss: ReturnType<typeof lostTools>[number]): string {
  const cause = loss.cause ? ` (${loss.cause})` : "";
  return `${loss.item} was lost on the way${cause}; ${loss.remaining === null ? `no ${loss.class}` : loss.remaining} remains`;
}

/** A fight or a broken tool tier is survival as usual: a setback, not why a source or a station is refused. */
export const SURVIVAL_SETBACKS: readonly string[] = ["HOSTILE_CONTACT", "TOOL_TIER_LOST"];

/**
 * Whether a failed step's text says its request stalled (`[HOSTILE_STALLED]`, src/survival/state/request-stall.ts): the
 * fights and evades went on with no progress, so the same order sent again meets them again. A hide that ran out with
 * the threat still near (`HELD_BY_THREAT_WORDS`) is the same: the next hold is spent on the same cell.
 */
export function stalledRequest(detail: string | undefined): boolean {
  return detail?.includes(STALLED_CODE) === true || detail?.includes(HELD_BY_THREAT_WORDS) === true;
}

/**
 * Stops a gathering once a tool class has been lost too often, including between a walk and its craft: `MAX_STEP_TOOL_LOSSES`
 * in the step, or `MAX_TOOL_LOSSES` with no gain since the last of them (`countLosses`).
 */
export function wornOutTool(knowledge: Knowledge | undefined, remakes?: ReadonlyMap<string, number>): string | null {
  const worn = [...(knowledge?.losses ?? [])].find(([toolClass, count]) => count >= MAX_STEP_TOOL_LOSSES || (knowledge?.dryLosses.get(toolClass) ?? 0) >= MAX_TOOL_LOSSES);
  return worn === undefined ? null : `the ${worn[0]} was lost ${worn[1]} times in this step${remakes === undefined ? "" : ` (remade ${remakes.get(worn[0]) ?? 0} times)`}`;
}

/**
 * Counts the tool losses of one action into `knowledge`: per class in the step (`losses`, `lost` for the objective) and since
 * the last gain (`dryLosses`). A collect names the block its loss came on (`lostOn`); a gain on such a block restarts that
 * class's dry count, the loss of the same action counted after it. A navigation loss names no block, so it counts dry.
 */
function countLosses(knowledge: Knowledge, tool: string, input: Record<string, unknown>, result: ActOutcome["result"]): void {
  const losses = lostTools(result);
  const block = tool === "collect_block" ? String(input.block_name) : null;
  if (block !== null) for (const loss of losses) knowledge.lostOn.set(loss.class, new Set([...(knowledge.lostOn.get(loss.class) ?? []), block]));
  if (block !== null && blocksBroken(result) > 0) {
    for (const [toolClass, blocks] of knowledge.lostOn) if (blocks.has(block)) knowledge.dryLosses.delete(toolClass);
  }
  for (const loss of losses) {
    knowledge.lost.add(loss.class);
    knowledge.lostItems.set(loss.class, loss.item);
    knowledge.losses.set(loss.class, (knowledge.losses.get(loss.class) ?? 0) + 1);
    knowledge.dryLosses.set(loss.class, (knowledge.dryLosses.get(loss.class) ?? 0) + 1);
  }
}

/** Learn only schema-valid seals, keeping a reflex interruption from spending the tool-backed retry. */
function recordSeal(knowledge: Knowledge | undefined, block: string, outcome: ActOutcome, retrying: boolean): string | undefined {
  if (knowledge === undefined || errorCode(outcome.error ?? "") === "HOSTILE_CONTACT") return undefined;
  const prior = knowledge.sealedBy.get(block);
  if (prior !== undefined && retrying) prior.retried = true;
  const seal = collectBlockResultSchema.safeParse(outcome.result).data?.sealed;
  if (seal == null) return undefined;
  if (seal.toolClass !== null && seal.tools.length > 0) {
    knowledge.sealedBy.set(block, { toolClass: seal.toolClass, tools: seal.tools, retried: prior?.retried ?? false });
  } else knowledge.sealedBy.delete(block);
  return block;
}

/**
 * What a failed collect carries when the receipt says it was refused for want of a carried tool: the flag, and the tools
 * that would open the seal. Nothing for a reflex interruption (as `recordSeal`).
 */
function toolRefusal(outcome: ActOutcome): { readonly toolRefused?: true; readonly sealTools?: readonly string[] } {
  if (errorCode(outcome.error ?? "") === "HOSTILE_CONTACT") return {};
  const seal = collectBlockResultSchema.safeParse(outcome.result).data?.sealed;
  if (seal?.toolRefused !== true) return {};
  return { toolRefused: true, ...(seal.tools.length > 0 && { sealTools: seal.tools }) };
}

/**
 * Runs `walk` with where it goes told to the no-gain watch, and cleared after: a walk gains no item, getting nearer is its
 * progress (spec p5-orders D4). An input with no x and z says nothing.
 */
export async function headingFor<T>(context: Pick<GatherContext, "heading">, { x, z }: { readonly x?: unknown; readonly z?: unknown }, walk: () => Promise<T>): Promise<T> {
  if (typeof x !== "number" || typeof z !== "number") return walk();
  context.heading?.({ x, z });
  try {
    return await walk();
  } finally {
    context.heading?.(null);
  }
}

/**
 * Runs one action; null when it succeeded. A tool the runtime says broke during it (`toolLost`, succeeded or not) is
 * added to `wear.lost` and counted in `wear.losses`; `observe` sees each outcome. `makes`: the item a smelt or a filled bucket gives.
 */
export async function act(context: Pick<GatherContext, "runtime" | "body" | "signal" | "wear" | "toolRemakes" | "makeRoom" | "onCollectEvidence" | "takingOut" | "heading">, tool:BringingTool | "navigate", input: Record<string, unknown>, rationale: string, wear?: Knowledge, observe?: (outcome: ActOutcome) => void, makes?: string): Promise<GatherResult | null> {
  if (context.signal.aborted) return { status: "stopped" };
  const knowledge = wear ?? context.wear;
  const worn = wornOutTool(knowledge, context.toolRemakes);
  if (worn !== null) return { status: "failed", detail: `${worn}: stopping here` };
  const seal = tool === "collect_block" ? knowledge?.sealedBy.get(String(input.block_name)) : undefined;
  const inventory = seal === undefined ? [] : (await context.runtime.status()).inventory;
  const retrying = seal !== undefined && seal.tools.some((item) => carried(inventory, item) > 0);
  const once = () => context.body.act(tool, input, rationale, { signal: context.signal });
  const run = tool === "navigate" ? () => headingFor(context, input, once) : () => bringing(context, { tool, input, ...(makes !== undefined && { makes }) }, once);
  let outcome = await run();
  if (tool === "collect_block") context.onCollectEvidence?.(outcome.result);
  if (knowledge !== undefined) countLosses(knowledge, tool, input, outcome.result);
  // A succeeded action answers even when a stop came with it: its goal is met, the stop is read by the round (plan 2026-12-20-goal-met-reads-done Task 6b).
  if (context.signal.aborted && outcome.status !== "succeeded") return { status: "stopped" };
  const sealedBlock = tool === "collect_block" ? recordSeal(knowledge, String(input.block_name), outcome, retrying) : undefined;
  // A craft or a smelt with no room for its result or its workstation: room is made once, then it runs again (run 12).
  if (outcome.status !== "succeeded" && (tool === "craft_item" || tool === "smelt_item") && FULL_INVENTORY.test(outcome.error ?? "") && context.makeRoom !== undefined && (await context.makeRoom(await consumedBy(context.runtime, tool, input)))) {
    outcome = await run();
    if (context.signal.aborted && outcome.status !== "succeeded") return { status: "stopped" };
  }
  // Once stopped the observer stays silent, except for a succeeded action: its breaks and gains are counted, and it answers below.
  if (!context.signal.aborted || outcome.status === "succeeded") observe?.(outcome);
  if (outcome.status === "succeeded") return null;
  return { status: "failed", detail: outcome.error ?? `${tool} ${outcome.status}`, ...(sealedBlock !== undefined && { sealedBlock }), ...(tool === "collect_block" && toolRefusal(outcome)) };
}

/**
 * A gathering's walk (to a seen block, to dry ground, home, to a station) with `input`: it carries `walkKeep` (`gatherMaterials`
 * adds the fetched items by name) as `keep_items` and `reserve_items`, and on no path is walked once more by the one retry rule
 * ({@link walkRelaxing}, `walkCounts`: the bag when the fetch began). Null when it arrived, else the failure or stop.
 */
export async function keptWalk(context: Parameters<typeof act>[0] & Pick<GatherContext, "walkKeep" | "walkCounts">, input: Record<string, unknown>, rationale: string): Promise<GatherResult | null> {
  const walk = (keep: WalkKeep) => act(context, "navigate", { ...input, ...walkKeepInput(keep) }, rationale);
  return walkRelaxing(context, context.walkKeep ?? NO_KEEP, context.walkCounts ?? [], walk, (result) => result?.status === "failed" && result.detail.startsWith("[NAVIGATION_STOPPED]"));
}

/** What a `collect_block` result reports (src/actions/collect-block/contract.ts `collected`), on success and on failure. */
const collectedSchema = z.object({ collected: z.object({ blocksBroken: z.number() }) });

/** The matching blocks a `collect_block` result reports broken; 0 when it reports none. */
export function blocksBroken(result: ActOutcome["result"]): number {
  return collectedSchema.safeParse(result).data?.collected.blocksBroken ?? 0;
}
