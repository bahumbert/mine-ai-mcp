// One tend of a farm's plot (`tend_crops`): what the step answers, the farm remembered as it stands, what the ground
// taught, and the step that tends a farm named from elsewhere.
import { z } from "zod";
import { carried } from "../gathering/stacks.ts";
import { ownerWords } from "../land/farm-land.ts";
import type { FarmState, KnownFarm } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { answered } from "../skills/step-outcome.ts";
import { cropStage, describeStage } from "./growth.ts";
import { firstRipeIn, isWatered } from "./growth-rule.ts";
import type { FarmPlot } from "./plot.ts";
import type { TillFacts } from "./site.ts";

/** The step that tends the farm whose middle is `water`: a farm step naming its place, with no side (plan 2026-12-22-one-farm-per-order Task 1). */
export function tendHow(water: Position): string {
  return `farm with "beside":"${water.x} ${water.y} ${water.z}" and no "side"`;
}

/** A cell a tend names (the runtime's `cellSchema`, src/actions/tend-crops/contract.ts). */
const tendedCellSchema = z.object({ x: z.number(), z: z.number() });

/** What `tend_crops` reports of the plot afterwards (src/actions/tend-crops/contract.ts). */
const tendedSchema = z.object({
  tended: z.object({
    // Each of these but `crops` and `emptyFarmland` is optional: an older runtime reports none of them.
    after: z.object({
      crops: z.record(z.string(), z.number()),
      emptyFarmland: z.number(),
      dryFarmland: z.number().optional(),
      water: z.number().optional(),
      /** Farmland one row under the water's row (a2 D2); an older runtime reports none. */
      lower: z.number().optional(),
      /** The age at which each crop block standing is ripe. */
      ripeAge: z.record(z.string(), z.number()).optional(),
    }),
    /** The plot as the tend found it (kept across a reflex's resumed attempts); an older runtime reports none. */
    before: z.object({ untilled: z.number().optional() }).optional(),
    harvested: z.number().optional(),
    /** Items the inventory gained during the tend, less what was planted (the contract's `gained`). */
    gained: z.record(z.string(), z.number()).optional(),
    /** Harvest drops still on the ground, by item name (the contract's `dropsLeft`). */
    dropsLeft: z.array(z.string()).optional(),
    planted: z.number().optional(),
    skipped: z.record(z.string(), z.array(tendedCellSchema)).optional(),
    tilledSoil: z.record(z.string(), z.number()).optional(),
    untillable: z.record(z.string(), z.array(z.unknown())).optional(),
  }),
});

/**
 * Cells `tend_crops` left as they were, counted by reason ("6 not tillable (cobblestone)"); null when none. Live
 * 2026-10-03: told only "11 cells could not be farmed; see skipped" (a list the model never sees), she guessed she
 * needed a hoe, fetched one, dropped both she carried and fetched them again.
 */
function skippedCells(skipped: Readonly<Record<string, readonly unknown[]>> | undefined): string | null {
  const reasons = Object.entries(skipped ?? {}).filter(([, cells]) => cells.length > 0);
  if (reasons.length === 0) return null;
  const total = reasons.reduce((sum, [, cells]) => sum + cells.length, 0);
  return `${total} cell${total === 1 ? "" : "s"} left as they were: ${reasons.map(([reason, cells]) => `${cells.length} ${reason}`).join(", ")}`;
}

/**
 * What a known farm's tend harvested, as its answer leads with it (plan 2026-12-20-ranching-r1-fixes Task R5): the
 * count, what the harvest gave (most first), what it left on the ground. Empty for a new farm or a runtime that reports
 * no harvest: the answer then reads as it did. A part-done tend that harvested nothing says so: "nothing was ripe" would
 * claim the whole plot was checked (plan 2026-12-21-level6-c-review-fixes-part2 Task 19). On another member's farm
 * (`member`, its owner) it says whose the harvest is: it goes into the tender's bag (runs 13, 14, 17).
 */
function harvestedText(tended: z.infer<typeof tendedSchema>["tended"] | undefined, known: boolean, partial: boolean, member: string | undefined): string {
  if (!known || tended?.harvested === undefined) return "";
  if (tended.harvested === 0) return partial ? "nothing harvested; now " : "nothing was ripe; now ";
  const got = Object.entries(tended.gained ?? {})
    .filter(([, count]) => count > 0)
    .sort(([nameA, countA], [nameB, countB]) => countB - countA || nameA.localeCompare(nameB))
    .map(([item, count]) => `${count} ${item}`);
  const left = [...new Set(tended.dropsLeft ?? [])];
  const parts = [
    ...(got.length > 0 ? [`got ${got.join(", ")}`] : []),
    ...(left.length > 0 ? [`left on the ground: ${left.join(", ")}`] : []),
  ];
  const count = tended.harvested === 1 ? "1 ripe crop" : `${tended.harvested} ripe crops`;
  const what = parts.length > 0 ? ` (${parts.join("; ")})` : "";
  if (member === undefined) return `harvested ${count}${what}; now `;
  return `harvested ${count} from ${ownerWords(member)} farm${what}: that harvest is ${ownerWords(member)}; now `;
}

/** The skipped cells of a tend by reason, without the `growing` and `water` ones: the cells a tend left and could have tilled. */
function leftCells(skipped: Readonly<Record<string, readonly { x: number; z: number }[]>> | undefined): [string, readonly { x: number; z: number }[]][] {
  return Object.entries(skipped ?? {}).filter(([reason]) => reason !== "growing" && reason !== "water");
}

/**
 * A tend the runtime answered incomplete (`[TEND_INCOMPLETE]`) whose every cell left as it was, other than a growing
 * or watered one, is at the plot's middle: the middle's water is gone, and the rest of the farm was tended.
 */
function onlyMiddleLeft(error: string | null | undefined, skipped: Readonly<Record<string, readonly { x: number; z: number }[]>> | undefined, middle: Position): boolean {
  if (!error?.startsWith("[TEND_INCOMPLETE]")) return false;
  const left = leftCells(skipped).flatMap(([, cells]) => cells);
  return left.length > 0 && left.every((cell) => cell.x === middle.x && cell.z === middle.z);
}

/**
 * What a tend says of the ground (SF2): each block name a hoe was used on without the block changing (`untillable`)
 * counts once against it, at this plot (all its cells of one call are one place), then each soil a till worked on
 * clears its name, so one call with both leaves the name usable. Skip reasons teach nothing: a hoe that broke or a use
 * that timed out says nothing of the block (run 14b). The facts refuse a name only on failures at different places
 * and for a while (see {@link TillFacts}).
 */
function learnSoil(soil: TillFacts | undefined, plot: FarmPlot, tended: { readonly untillable?: Readonly<Record<string, readonly unknown[]>> | undefined; readonly tilledSoil?: Readonly<Record<string, number>> | undefined } | undefined): void {
  if (soil === undefined) return;
  for (const [block, cells] of Object.entries(tended?.untillable ?? {})) {
    if (cells.length > 0) soil.failed(block, plot.water);
  }
  for (const block of Object.keys(tended?.tilledSoil ?? {})) soil.tilled(block);
}

/**
 * The block a farm's crop item is planted as (`wheat_seeds` -> `wheat`), from the runtime's drop data; null when the
 * item has no planted source or the lookup fails (the tend goes on without a stage).
 */
async function plantedBlock(runtime: SkillContext["runtime"], crop: string): Promise<string | null> {
  try {
    return ((await runtime.blockSources([crop]))[crop] ?? []).find((source) => source.planted)?.block ?? null;
  } catch {
    return null;
  }
}

/** What a tend of the plot says: its step result, whether it grew the ring, and the farm as it stands (null when the runtime gave no farm). */
export interface TendOutcome {
  readonly result: SkillResult;
  readonly grown: boolean;
  readonly state: FarmState | null;
}

/** What a tend is asked to remember: the farm's made time and last state, and whether a partial tend remembers it (`"if-grown"`: only a grown ring). */
export interface TendMade {
  readonly madeAt: string;
  readonly previous?: KnownFarm;
  readonly lost?: number;
  /** A farm that stood before this step, with no note: its harvest is told, as a known farm's is. */
  readonly standing?: boolean;
  readonly remember?: "always" | "if-grown";
  /** The farm is another member's (its owner): no step that waters it is named, and its harvest is said to be theirs. */
  readonly member?: string | undefined;
}

/**
 * A partial tend grew its ring when it left out only seeds: every skipped reason but `growing` and `water` says
 * `no <crop> left` (spec D2). A tend that left a cell it could not till did not. A stalled tend (`[TEND_STALLED]`) with
 * no skipped reason left is not grown: the caller checks that the tend answered incomplete.
 */
export function leftOnlySeeds(skipped: Readonly<Record<string, readonly { x: number; z: number }[]>> | undefined, crop: string): boolean {
  return leftCells(skipped).every(([reason]) => reason === `no ${crop} left`);
}

/** One `tend_crops` over the plot: the step result, whether the ring grew, and the farm remembered as it stands. */
export async function tendPlot(context: SkillContext, plot: FarmPlot, crop: string, plant: string | null, made: TendMade, doneDetail: string): Promise<TendOutcome> {
  const input = { x1: plot.min.x, z1: plot.min.z, x2: plot.max.x, z2: plot.max.z, y: plot.water.y, water: { x: plot.water.x, z: plot.water.z }, ...(plant !== null && { plant }) };
  // Resolved before the tend: the farm's own crop block is what its stage is the mean age of.
  const cropBlock = await plantedBlock(context.runtime, crop);
  const outcome = await context.body.act("tend_crops", input, `Farm my ${crop} plot.`, { signal: context.signal });
  // A tend that answered (done or part done) is the step's result even when a stop came after it (plan 2026-12-20-goal-met-reads-done Task 6c).
  if ((context.signal.aborted || outcome.status === "cancelled") && !answered(outcome)) {
    if (made.previous !== undefined) context.rememberFarm?.({ ...made.previous, paceFresh: false });
    return { result: { status: "stopped" }, grown: false, state: null };
  }
  const tended = tendedSchema.safeParse(outcome.result).data?.tended;
  learnSoil(context.soil, plot, tended);
  // Farmland lost since the last tend: only a known farm has one (a new farm's first tend has none); a grown ring's note takes its first tend's.
  const lost = made.lost ?? (made.previous === undefined ? undefined : tended?.before?.untilled);
  const after = tended?.after;
  const crops = Object.entries(after?.crops ?? {});
  const growth = after === undefined || cropBlock === null ? null : cropStage(after.crops, after.ripeAge?.[cropBlock], cropBlock);
  const state: FarmState = {
    planted: crops.reduce((sum, [, count]) => sum + count, 0),
    ripe: crops.filter(([key]) => key.endsWith(" ripe")).reduce((sum, [, count]) => sum + count, 0),
    empty: after?.emptyFarmland ?? 0,
    ...(growth !== null && growth),
    // Farmland a tend that saw water finds is hydrated by it, not dry (a runtime that sends no water keeps its count).
    ...(after?.dryFarmland !== undefined && { dry: after.water !== undefined && isWatered(after) ? 0 : after.dryFarmland }),
    ...(after?.lower !== undefined && { lower: after.lower }),
    ...(lost !== undefined && { lost }),
  };
  const snapshot = await context.runtime.status();
  // Grown: the tend planted the whole ring, or an incomplete tend (not a stall) left out only seeds (spec D2). A partial tend that did not grow it is not remembered under "if-grown".
  const grown = outcome.status === "succeeded" || (outcome.status === "partial" && outcome.error?.startsWith("[TEND_INCOMPLETE]") === true && leftOnlySeeds(tended?.skipped, crop));
  if (after !== undefined && (made.remember !== "if-grown" || grown)) {
    const ripe = growth === null ? undefined : firstRipeIn(plot.size, isWatered(after), growth.stage, growth.ripeAge);
    context.rememberFarm?.({ crop, size: plot.size, centre: plot.water, madeAt: made.madeAt, tendedAt: new Date().toISOString(), state, dimension: snapshot.dimension, firstRipeIn: ripe, paceFresh: true });
  }
  // Why farmland stays empty, as the step that fixes it (live 2026-10-03: told only "4 farmland empty", the model
  // tended the farm three more times).
  const seeds = carried(snapshot.inventory, crop);
  // The farm is only part planted: the same step plants the rest once the seeds are carried.
  const more = state.empty > 0 && seeds === 0;
  const empty = more
    ? `${state.empty} farmland empty because you carry no ${crop}: get_items ${crop} ${state.empty}, then ${tendHow(plot.water)} to plant them`
    : `${state.empty} farmland empty`;
  const growing = describeStage(state);
  const summary = `${state.planted} planted, ${state.ripe} ripe, ${empty}${growing === "" ? "" : `, ${growing}`}`;
  const known = made.previous !== undefined || made.standing === true;
  const told = stepResult({ outcome, tended, plot, crop, doneDetail, summary, known, member: made.member });
  // Nothing of the tend is left only when the farm, read after it, is planted in every cell (spec 2026-12-26-l7-goal-end D1).
  const left = more ? { goesOn: `empty ${state.empty}` } : outcome.status === "succeeded" && after !== undefined && state.empty === 0 ? { whole: true as const } : {};
  const result = told.status === "done" ? { ...told, ...left } : told;
  return { result, grown, state: after === undefined ? null : state };
}

/** What the step result of a tend that answered is made of. */
interface StepResultInput {
  readonly outcome: { status: string; error?: string | null };
  readonly tended: z.infer<typeof tendedSchema>["tended"] | undefined;
  readonly plot: FarmPlot;
  readonly crop: string;
  readonly doneDetail: string;
  readonly summary: string;
  readonly known: boolean;
  readonly member: string | undefined;
}

/** The step result of a tend that answered: done, part done with its fix named, or failed with its cause. */
function stepResult({ outcome, tended, plot, crop, doneDetail, summary, known, member }: StepResultInput): SkillResult {
  const left = skippedCells(tended?.skipped);
  const harvest = harvestedText(tended, known, outcome.status !== "succeeded", member);
  if (outcome.status === "succeeded") return { status: "done", detail: `${doneDetail}: ${harvest}${summary}` };
  if (outcome.status === "partial") return { status: "done", partly: true, detail: `${doneDetail}, partly: ${harvest}${summary}; ${left ?? outcome.error ?? ""}` };
  // The rest of the farm was tended and only its middle is dry: part done, the fix named (plan 2026-12-20-farm-by-home-a2 T4).
  if (onlyMiddleLeft(outcome.error, tended?.skipped, plot.water)) {
    const fix = member !== undefined ? "it is another member's, not yours to water" : `${tendHow(plot.water)} carrying a water_bucket to pour it back`;
    return { status: "done", partly: true, detail: `${doneDetail}, partly: ${harvest}${summary}; its middle at ${plot.water.x} ${plot.water.y} ${plot.water.z} has no water (it is gone): ${fix}` };
  }
  // Ground of air: the plot hangs in a cave or over a pit (live 2026-10-09: Ayla, in a cave at y 10, farmed "near my
  // current position" 20 times, each "25 not tillable (air)").
  const noGround = (tended?.skipped?.["not tillable (air)"]?.length ?? 0) >= plot.size * plot.size
    ? `; there is no ground at y ${plot.water.y} here (a cave or a pit): farm on grass or dirt under the open sky, at its height`
    : "";
  return { status: "failed", detail: `farming the ${crop} plot around ${plot.water.x} ${plot.water.y} ${plot.water.z} stopped: ${left === null ? (outcome.error ?? outcome.status) : `${summary}; ${left}`}${noGround}` };
}
