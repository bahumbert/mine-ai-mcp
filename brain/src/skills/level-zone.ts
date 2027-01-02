// Making a zone flat at a walking level: the protection of its margin, the plan, the tools and fill, the batches.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import { askerWay } from "../asker-words.ts";
import type { ActOutcome } from "../body.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { sameDimension as areaIn } from "../land/plots.ts";
import { SUPPORT_REACH, levelBox, levelPlan, partPlanFor, type LevelOptions, type TerrainCell, type Zone } from "../building/terrain.ts";
import { lostToolClass, remadeClause, ToolLosses, toolToMake } from "../building/tool-loss.ts";
import { headMaterials } from "../building/tool-materials.ts";
import type { Stacks } from "../gathering/stacks.ts";
import { carriedRows, carriesFamily, INVENTORY_SLOTS } from "../inventory-room.ts";
import { withoutOwnPlots } from "../../../src/world/protected-regions.ts";
import { sameOwner } from "../../../src/world/plots.ts";
import { DEFAULT_STACK, stackSizeOf } from "../relations/item-ids.ts";
import { heldCounts, spareCounter } from "../relations/items.ts";
import { UNLOADED_CELL } from "../runtime-blocks.ts";
import { areaKey, errorCode, type BlockArea, type BotRuntime, type CarriedStack, type ItemCount, type SignClaimFact } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { getItems } from "./get-items.ts";
import { afterGoalOf } from "./step-outcome.ts";
import { releaseArea } from "./protect-area.ts";
import { describeOverlaps, LEVELING_LABEL, noteArea, overlapsOf } from "./protected-areas.ts";
import { claimsOver, describeClaimBlocker, everyArea, ignoreClaimsClause, ownLevelingOver } from "../protected-areas.ts";
import { auditSuffix, cellsShort, onlyRefused } from "./structure-audit.ts";
import { UnconfirmedLayers } from "./unconfirmed-layers.ts";

/** Tools a leveling job replaces when they wear out before it gives up (in all, and of one class). */
const LEVEL_TOOL_LOSSES = { perClass: 6, total: 6 };
/** Blocks around a leveling zone where she never digs her fill, and how deep under its level. */
const FILL_MARGIN = 4;
export const FILL_MARGIN_BELOW = 8;

/**
 * What a leveling that ended `done` changed: the blocks it moved, and the cells it left because it may not dig them.
 * When it leveled only a `part` of the zone, `rest` is about the blocks the zone's plan still moves outside it.
 */
export interface LevelCounts {
  readonly moved: number;
  readonly left: number;
  readonly rest?: number;
  readonly part?: Zone;
}

/**
 * How a zone is leveled: `fillWith` the block asked for the holes; `claims` others' sign claims the zone keeps off
 * (spec 2026-11-25-sign-claims D6: only a `level_area` step without `ignore_claims` passes them; a house or a farm
 * checked its own site already, and their `ignore_claims` must not be undone here); `report` hears the counts of a
 * `done` (a tile that moved nothing is level: plan 2026-11-29-build-scale); `part`: over the `budget`, level a part of
 * the zone that fits it instead of refusing (plan 2026-11-29-build-scale-a1; only `level_area` asks).
 */
type LevelZoneOptions = LevelOptions & { readonly fillWith?: string; readonly claims?: readonly SignClaimFact[]; readonly report?: (counts: LevelCounts) => void; readonly part?: boolean; readonly onGroundRefused?: () => void; readonly progressName?: string; readonly ownWay?: () => Promise<string> };

/**
 * How a zone is levelled; `onGroundRefused` is told when the failure is the ground's own, not a tool or a block not got. `progressName` is the
 * zone's name in the progress lines (the bot's own voice, which may be told to a player) when it differs from the one the answers use.
 * One type with {@link LevelZoneOptions}: a land's level and a `level_area` step go through the same `levelZone`.
 */
export type ZoneOptions = LevelZoneOptions;

/**
 * Makes `zone` flat with its walking level at `level` (feet height), the way a player would: carries the right tool
 * for every kind of block to dig (owner, 2026-10-02: "ALWAYS use tools, the corresponding best one available"), fills
 * the liquid above the level, digs from the top down, then fills the holes from the bottom up with what the dig
 * brought, fetching only what is still short (`terrain.ts`).
 */
export async function levelZone(context: SkillContext, zone: Zone, level: number, what: string, options: LevelZoneOptions = {}, reserved: readonly { readonly item: string; readonly count: number }[] = [], ownRegions: readonly number[] = []): Promise<SkillResult> {
  const { min, max } = levelBox(zone, level);
  const blocked = await levelBlockers(context, zone, level, what, options, ownRegions);
  if (blocked !== null) {
    options.onGroundRefused?.();
    return blocked;
  }
  // Her own region while she works, with a margin: fill is dug a safe distance away, never at the zone's edge or
  // under it (owner, 2026-10-02: she dug right below the zone she was leveling). A house site gets it too.
  const margin = await context.runtime.protectRegion({
    min: { x: min.x - FILL_MARGIN, y: level - FILL_MARGIN_BELOW, z: min.z - FILL_MARGIN },
    max: { x: max.x + FILL_MARGIN, y: max.y, z: max.z + FILL_MARGIN },
    label: `${LEVELING_LABEL}${zone.maxX - zone.minX + 1}x${zone.maxZ - zone.minZ + 1}`,
    reason: "Keep my own digging for fill away from the zone I am leveling.",
  });
  if (margin.status === "failed") return { status: "failed", detail: `could not set the zone aside: ${margin.error}` };
  noteArea(context, margin.area);
  try {
    return await levelInside(context, zone, level, what, options, reserved, { min, max });
  } finally {
    await releaseArea(context, margin.area.regionId);
  }
}

/**
 * What keeps `zone` from being leveled: the areas over it (hers, except `ownRegions` and her own plots, and the other
 * bots') and the claims of `options.claims`; the failure that says so, or null. Her stale leveling areas over it are released first,
 * except those in `ownRegions` (a zone held while its tiles are leveled, plan 2026-11-29-build-scale).
 */
export async function levelBlockers(context: SkillContext, zone: Zone, level: number, what: string, options: Pick<LevelZoneOptions, "claims" | "ownWay">, ownRegions: readonly number[] = []): Promise<SkillResult | null> {
  const { min, max } = levelBox(zone, level);
  // Leveling digs inside her own regions too (it runs as a build): never over an area she protects, her other houses
  // included, except the house being prepared (live 2026-10-02: a zone "between the oak_log markers" reached her house).
  // The other bots' areas too (plan 2026-11-25-sign-claims-a3 T14): the runtime refuses leveling inside them.
  // Those of this dimension, and their claims: the same columns of another dimension stand in no way.
  const { dimension } = await context.runtime.status();
  const regions = (await everyArea(context.runtime, { x: Math.floor((min.x + max.x) / 2), y: level, z: Math.floor((min.z + max.z) / 2) })).filter((area) => areaIn(area, dimension));
  // Her own leveling margins an earlier leveling left over the zone (its release in `finally` throws with a body that is down: run 17b) go first.
  const stale = ownLevelingOver(context, regions, { min, max }).filter((area) => !ownRegions.includes(area.regionId));
  for (const area of stale) await releaseArea(context, area.regionId);
  // Her own plots are her land to level (ADR-035): the boxes built on them still refuse.
  const overlapping = withoutOwnPlots(overlapsOf(regions, { min, max }, ownRegions), context.self);
  const claimed = claimsOver((options.claims ?? []).filter((claim) => sameDimension(claim.dimension, dimension)), { min, max });
  if (overlapping.length === 0 && claimed.length === 0) return null;
  const blockers = [...(overlapping.length === 0 ? [] : [describeOverlaps(context, overlapping)]), ...(claimed.length === 0 ? [] : [`overlaps ${claimed.map(describeClaimBlocker).join("; ")}`])].join(" and ");
  const override = overlapping.length === 0 ? ignoreClaimsClause("level it") : "";
  const asker = context.requester ? `, or ${askerWay(context.requester)}` : "";
  // Over her own house the way out is named last: a farm or a pen levels its own ground beside her land (spec D4).
  const self = context.self;
  const isOwn = (area: (typeof overlapping)[number]) => self !== undefined && area.holder === undefined && sameOwner(area.owner, self);
  const ownWords = overlapping.some(isOwn) && options.ownWay !== undefined ? await options.ownWay() : "";
  // Over nothing but her own build, the way out is to level clear of it: a zone over it would be refused again (spec D5).
  const allOwn = options.ownWay !== undefined && claimed.length === 0 && overlapping.every(isOwn);
  if (allOwn) return { status: "failed", detail: `${what} ${blockers}: your own build stays as it is, and any zone over it is refused, a bigger one too; level only ground clear of it${asker}${ownWords}` };
  return { status: "failed", detail: `${what} ${blockers}: choose another zone clear of ${overlapping.length + claimed.length === 1 ? "it" : "them"}${asker}${override}${ownWords}` };
}

/** {@link levelZone}'s work, once the zone and its margin are set aside. */
async function levelInside(context: SkillContext, zone: Zone, level: number, what: string, options: LevelZoneOptions, reserved: Reserved, box: LevelBox): Promise<SkillResult> {
  // The progress wording of the level (the bot's own voice); `what` stays in the answers.
  const progressName = options.progressName ?? what;
  // A refusal that is the ground's own (a platform in the air, a level over its budget) is told as such.
  const groundRefused = (refusal: SkillResult): SkillResult => {
    options.onGroundRefused?.();
    return refusal;
  };
  let inventory = (await context.runtime.status()).inventory;
  const keep = new Set(options.keep);
  const planOf = (target: Zone, area: LevelArea) => planWithFill(target, level, area, { ...options, keep }, spareOf(context, inventory, reserved));
  const whole = await grounded(context, box, await readLevelArea(context.runtime, box.min, box.max, 0), (read) => chooseGo(zone, read, undefined, planOf));
  if (whole.plan.floating) return groundRefused(floatingRefusal(what));
  if (whole.plan.batches.length === 0) {
    options.report?.({ moved: 0, left: 0 });
    return { status: "done", detail: `${what} is already level` };
  }
  // A pit is told whatever the count (run 13: a cellar dug by repeated small levels passed silently under the budget),
  // by the whole zone's plan: the far wall of a part is the zone still to level.
  const pitNote = whole.plan.pit > 0 ? ` (this digs a pit ${whole.plan.pit} deep)` : "";
  const toolLosses = new ToolLosses(LEVEL_TOOL_LOSSES);
  const remadeNotes: LevelRun["remadeNotes"] = [];
  const unconfirmed = new UnconfirmedLayers();
  let area = whole.area;
  let leftInAll = 0;
  // One go, but for a part of which she may not dig a single cell: the next one then, in the same step.
  for (;;) {
    const go = await grounded(context, box, area, (read) => chooseGo(zone, read, options.part ? options.budget : undefined, planOf));
    if (go.plan.floating) return groundRefused(floatingRefusal(what));
    const part = go.part === undefined ? "" : `, part x ${go.part.zone.minX}..${go.part.zone.maxX} z ${go.part.zone.minZ}..${go.part.zone.maxZ}`;
    const named = `${what}${part}`;
    const moves = go.plan.dug + go.plan.filled;
    if (options.budget !== undefined && moves > options.budget) return groundRefused(overBudget(named, go.plan, pitNote, moves, options.budget));
    const levelRun: LevelRun = { context, what: named, progressName: `${progressName}${part}`, plan: go.plan, area: go.area, reserved, namedFill: options.fillWith, onGroundRefused: options.onGroundRefused, toolLosses, unconfirmed, counts: { left: 0, done: 0 }, remadeNotes };
    const ended = await runLevelPlan(levelRun, inventory);
    if (ended !== null) return ended;
    const { left } = levelRun.counts;
    leftInAll += left;
    if (go.part !== undefined && left > 0 && left >= moves) {
      // Nothing of it moved: the next step would choose the same part again, for ever. Its cells are set aside.
      for (const cell of go.plan.batches.flat()) keep.add(areaKey(cell.x, cell.y, cell.z));
      inventory = (await context.runtime.status()).inventory;
      area = go.area;
      continue;
    }
    // A whole pass that moved nothing for want of confirmations is no leveling.
    if (unconfirmed.total > 0 && moves <= left) return groundRefused({ status: "failed", detail: `leveling ${named} moved nothing: ${unconfirmed.nothingMoved(leftInAll)}${remadeClause(remadeNotes)}` });
    options.report?.({ moved: go.plan.dug - left + go.plan.filled, left: leftInAll, ...(go.part !== undefined && { rest: go.part.rest, part: go.part.zone }) });
    return { status: "done", detail: `${leveledDetail(named, go.plan, left, leftInAll, unconfirmed)}${pitNote}${remadeClause(remadeNotes)}` };
  }
}

/** The failure of a leveling the server's unconfirmed digs ended. */
function unconfirmedStop({ counts, plan, remadeNotes }: LevelRun, reason: string): SkillResult {
  return { status: "failed", detail: `leveling stopped at ${counts.done}/${plan.batches.length}: ${reason}${remadeClause(remadeNotes)}` };
}

/** "leveled X: dug N, filled M", with the support column built and the cells left (`leftInAll`; `left` of them in this plan). */
function leveledDetail(what: string, plan: LevelPlan, left: number, leftInAll: number, unconfirmed: UnconfirmedLayers): string {
  const around = leftInAll === 0 ? "" : ` (left ${leftInAll} cell${leftInAll === 1 ? "" : "s"} it may not dig, leveled around${unconfirmed.clause()})`;
  const column = plan.support === 0 ? "" : ` (${plan.support} of them a support column up from the ground)`;
  return `leveled ${what}: dug ${plan.dug - left}, filled ${plan.filled}${column}${around}`;
}

/** What one go of a leveling builds: the whole zone's plan, or a part of it with the blocks the zone's plan moves outside the part. */
interface LevelGo {
  readonly area: LevelArea;
  readonly plan: LevelPlan;
  readonly part?: { readonly zone: Zone; readonly rest: number };
}

/** The whole zone's plan from `area`; over `partBudget` (none: never), the part of it `partPlanFor` gives. */
function chooseGo(zone: Zone, area: LevelArea, partBudget: number | undefined, planOf: (target: Zone, area: LevelArea) => LevelPlan): LevelGo {
  const whole = planOf(zone, area);
  const chosen = partBudget === undefined ? null : partPlanFor(zone, whole, partBudget, (part) => planOf(part, area));
  if (chosen === null) return { area, plan: whole };
  const { minX, maxX, minZ, maxZ } = chosen.part;
  // Counted cell by cell: the part's plan may hold a support column the zone's plan has not.
  const rest = whole.batches.flat().filter(({ x, z }) => x < minX || x > maxX || z < minZ || z > maxZ).length;
  return { area, plan: chosen.plan, part: { zone: chosen.part, rest } };
}

/** `choose` from `area`; when its plan floats, again from a deeper read: the ground its support column stands on is further down. */
async function grounded(context: SkillContext, { min, max }: LevelBox, area: LevelArea, choose: (area: LevelArea) => LevelGo): Promise<LevelGo> {
  const go = choose(area);
  return go.plan.floating ? choose(await readLevelArea(context.runtime, min, max, SUPPORT_REACH)) : go;
}

/** `target` planned with the fill the stacks allow ({@link fillBlockFor}). */
function planWithFill(target: Zone, level: number, area: LevelArea, options: LevelZoneOptions, has: (item: string) => number): LevelPlan {
  // How many liquid cells there are does not depend on the block: counted first with the fill of none, then planned.
  const liquid = cellCount(levelPlan(target, level, area, fillBlockFor(0, has, options.fillWith), options).phases.fillFirst);
  return levelPlan(target, level, area, fillBlockFor(liquid, has, options.fillWith), options);
}

/** The refusal of a fill with nothing to stand on. */
function floatingRefusal(what: string): SkillResult {
  return { status: "failed", detail: `leveling ${what} would build a platform in the air with no solid ground within ${SUPPORT_REACH} blocks under it: choose a nearer height` };
}

/**
 * One plan's work: its tools and first fill fetched, the liquid filled and the dig, then the holes. Null when it all
 * went through. Cells it may not touch (someone's crafting table, a block under water) are left and counted, as a
 * player would level around them (live 2026-10-02: one table on a treetop stopped a whole site).
 */
async function runLevelPlan(levelRun: LevelRun, inventory: Stacks): Promise<SkillResult | null> {
  const { context, progressName, plan, reserved, namedFill } = levelRun;
  const spare = spareOf(context, inventory, reserved);
  const needs = toolsMissing(context, plan, inventory, reserved);
  const first = cellCount(plan.phases.fillFirst);
  const firstFill = plan.phases.fillFirst[0]?.[0]?.block;
  if (firstFill !== undefined && spare(firstFill) < first) needs.push({ item: firstFill, count: first - Math.max(0, spare(firstFill)) });
  if (needs.length > 0) {
    const got = await getItems(context, needs, { purpose: `the tools${firstFill === undefined ? "" : " and fill"} to level ${progressName}`, means: true });
    if (got.status !== "done") return got;
  }
  const run = (batches: Batches) => buildLevelBatches(levelRun, batches);
  context.progress?.(`leveling ${progressName}: ${plan.dug > 0 ? "digging what stands above it" : "filling it"}`);
  const dug = await run([...plan.phases.fillFirst, ...plan.phases.dig]);
  if (dug !== null) return dug;
  const holes = cellCount(plan.phases.fillAfter);
  if (holes === 0) return null;
  return fillHoles(context, progressName, plan.phases.fillAfter, holes, (stacks) => spareOf(context, stacks, reserved), (count, has) => fillBlockFor(count, has, namedFill), run);
}

type LevelPlan = ReturnType<typeof levelPlan>;
type LevelArea = Awaited<ReturnType<typeof readLevelArea>>;
type LevelBox = ReturnType<typeof levelBox>;
type Reserved = readonly { readonly item: string; readonly count: number }[];
type Batches = readonly (readonly TerrainCell[])[];

/** The zone's box read from the runtime, with the game's tags on every kind of block. */
async function readLevelArea(runtime: BotRuntime, min: LevelBox["min"], max: LevelBox["max"], below: number) {
  // One column past the zone on every side: what a layer can be placed against, and the ground around it (a pit's walls).
  const area = await runtime.blocksIn({ x: min.x - 1, y: min.y - below, z: min.z - 1 }, { x: max.x + 1, y: max.y, z: max.z + 1 });
  // A box read names no block tags; the game's tags tell a tree (a pit wall stops at it) from planks or a chest. A lookup that fails leaves them untagged.
  const tagged = await runtime.blockKinds(Object.keys(area.kinds)).catch(() => ({}) as Awaited<ReturnType<BotRuntime["blockKinds"]>>);
  return { ...area, kinds: Object.fromEntries(Object.entries(area.kinds).map(([name, kind]) => [name, { ...kind, tags: tagged[name]?.tags ?? [] }])) };
}

/** How many of an item the stacks hold beyond the blocks reserved for what comes next. */
function spareOf(context: SkillContext, stacks: Stacks, reserved: Reserved): (item: string) => number {
  // What it may spend: never the blocks reserved for what comes next (the house's own stone), nor what an open trade owes.
  return spareCounter(reserved, heldCounts(context.owed?.() ?? [], stacks))(stacks);
}

/** The fill nobody has to name: dirt is quick to dig with a shovel and everywhere, so it is the one that may be fetched. */
const DEFAULT_FILL = "dirt";

/** The block that fills `count` holes: the one the request names, else a stone when enough of it is spare, else dirt. */
function fillBlockFor(count: number, has: (item: string) => number, fillWith: string | undefined): string {
  // A stone (one a stone tool's recipes take) only when more of it than of dirt is spare, enough for every hole:
  // fetching it means mining (live 2026-10-02: a 42-block fill sent her mining for half an hour).
  // A fill the request names (owner, 2026-10-02: "tell her with what materials to fill") is always used.
  const stone = headMaterials("pickaxe").map(({ item }) => item).reduce((best, item) => (has(item) > has(best) ? item : best), DEFAULT_FILL);
  return fillWith ?? (has(stone) >= count ? stone : DEFAULT_FILL);
}

function cellCount(batches: Batches): number {
  return batches.reduce((sum, batch) => sum + batch.length, 0);
}

/** The tool of each class the plan's dig needs and the stacks do not hold: stone when a stone is spare, else wood. */
function toolsMissing(context: SkillContext, plan: LevelPlan, stacks: Stacks, reserved: Reserved): { item: string; count: number }[] {
  const has = spareOf(context, stacks, reserved);
  return plan.tools
    .filter((tool) => !carriesFamily(stacks, tool))
    .map((tool) => ({ item: toolToMake(tool, has), count: 1 }));
}

/** The tool classes (game data: what each block is mined with) of the cells these batches dig clear. */
function toolsDug(area: LevelArea, batches: Batches): Set<string | null | undefined> {
  return new Set(batches.flat().filter((cell) => cell.block === DIG_CLEAR_BLOCK).map((cell) => area.kinds[area.blocks.get(areaKey(cell.x, cell.y, cell.z)) ?? ""]?.tool).filter((tool) => tool !== null && tool !== undefined));
}

/** What the batches of one leveling work from; `counts` runs on across its dig and its fill. */
interface LevelRun {
  readonly context: SkillContext;
  readonly what: string;
  /** The name the progress lines and the fetches' purposes use (the bot's own voice). */
  readonly progressName: string;
  readonly plan: LevelPlan;
  readonly area: LevelArea;
  readonly reserved: Reserved;
  /** The block the request names for the holes; none: the bot's own choice ({@link fillBlockFor}). */
  readonly namedFill: string | undefined;
  readonly onGroundRefused: (() => void) | undefined;
  readonly toolLosses: ToolLosses;
  /** The digs the server did not confirm, over the layers and parts. */
  readonly unconfirmed: UnconfirmedLayers;
  /** The cells left undug because they may not be touched, and the batches sent so far. */
  readonly counts: { left: number; done: number };
  /** The tools made again from carried items (none near to replace them) in this leveling: said at the end of its result (`remadeClause`). */
  readonly remadeNotes: { readonly item: string; readonly note: string }[];
}

/** A tool lost while levelling `what`: made again from what is carried (a means fetch), unless no digging left needs its class (`digging`). */
async function levelingToolLoss(context: SkillContext, toolLosses: ToolLosses, error: string | null | undefined, work: { readonly what: string; readonly reserved: readonly ItemCount[]; readonly digging: ReadonlySet<unknown> }) {
  return toolLosses.handle(error, {
    reserved: work.reserved, ...(context.owed !== undefined && { owed: context.owed }),
    inventory: async () => (await context.runtime.status()).inventory,
    getItems: (items, purpose) => getItems(context, items, { purpose: `${purpose}, leveling ${work.what}`, means: true }),
    onLost: (toolClass) => context.toolsLost?.add(toolClass),
    stillNeeded: (toolClass) => work.digging.has(toolClass),
  });
}

/** A tool worn out after the goal of a layer that succeeded (N7: the loss is in the answer's afterGoal) is made again before the next layer. Null: go on. */
async function afterGoalToolLoss(levelRun: LevelRun, batches: Batches, index: number, result: Parameters<typeof afterGoalOf>[0]): Promise<SkillResult | null> {
  const { context, area, reserved, toolLosses, plan, counts, remadeNotes } = levelRun;
  const after = afterGoalOf(result);
  const toolClass = after === null ? null : lostToolClass(after);
  if (after === null || toolClass === null) return null;
  const digging = toolsDug(area, batches.slice(index + 1));
  if (!digging.has(toolClass)) {
    context.toolsLost?.add(toolClass);
    return null;
  }
  const lost = await levelingToolLoss(context, toolLosses, after, { what: levelRun.progressName, reserved, digging });
  if (lost.status === "stopped" || context.signal.aborted) return { status: "stopped" };
  if (lost.status === "remade") {
    context.toolsLost?.delete(toolClass);
    if (lost.note !== undefined) remadeNotes.push({ item: lost.item, note: lost.note });
    return null;
  }
  if (lost.status === "unneeded" || lost.status === "none") return null;
  return { status: "failed", detail: `leveling stopped at ${counts.done}/${plan.batches.length}: ${after}; ${lost.note}${remadeClause(remadeNotes)}` };
}

/** Sends the batches to the runtime one by one; null when all went through, else the result that ends the leveling. */
async function buildLevelBatches(levelRun: LevelRun, asked: Batches): Promise<SkillResult | null> {
  const { context, what, plan, area, reserved, toolLosses, counts, remadeNotes } = levelRun;
  const sending: Sending = { batches: [...asked], lastShort: new Map(), turned: new Set() };
  const { batches } = sending;
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index]!;
    counts.done += 1;
    const blocks = batch.map(({ x, y, z, block }: TerrainCell) => ({ x, y, z, block_name: block }));
    const outcome = await context.body.act("build_structure", { blocks, remove_wrong_blocks: true }, `Level ${what}, ${counts.done}/${plan.batches.length}.`, { signal: context.signal });
    if (context.signal.aborted) return { status: "stopped" };
    if (outcome.status === "succeeded") {
      levelRun.unconfirmed.confirmed();
      const ended = await afterGoalToolLoss(levelRun, batches, index, outcome.result);
      if (ended !== null) return ended;
      continue;
    }
    // A tool worn out on the way is replaced and the batch done again, as a player crafts another shovel (live
    // 2026-10-02: a worn stone axe, then the shovel, each ended the whole job).
    // Only for the digging still to do (this batch is done again): a tool that breaks with none left is not made again.
    const digging = toolsDug(area, batches.slice(index));
    // The fetch's purpose is in the bot's own voice (`progressName`).
    const lost = await levelingToolLoss(context, toolLosses, outcome.error, { what: levelRun.progressName, reserved, digging });
    if (lost.status === "stopped" || context.signal.aborted) return { status: "stopped" };
    if (lost.status === "remade" || lost.status === "unneeded") {
      if (lost.status === "remade") context.toolsLost?.delete(lostToolClass(outcome.error)!);
      if (lost.status === "remade" && lost.note !== undefined) remadeNotes.push({ item: lost.item, note: lost.note });
      counts.done -= 1;
      index -= 1;
      continue;
    }
    const short = lost.status === "none" && batch[0]!.block !== DIG_CLEAR_BLOCK ? cellsShort(outcome.result) : 0;
    if (short > 0) {
      const ended = await fetchShortFill(levelRun, sending, index, outcome, short);
      if (ended !== null) return ended;
      counts.done -= 1;
      index -= 1;
      continue;
    }
    const refused = errorCode(outcome.error) === "BUILD_INCOMPLETE" ? onlyRefused(outcome.result) : 0;
    if (refused > 0) {
      counts.left += refused;
      const stop = levelRun.unconfirmed.note(outcome.result);
      if (stop === null) continue;
      levelRun.onGroundRefused?.();
      return unconfirmedStop(levelRun, stop);
    }
    const why = lost.status === "refused" || lost.status === "failed" ? `; ${lost.note}` : "";
    // A worn tool not replaced is no fault of the ground.
    if (why === "") levelRun.onGroundRefused?.();
    return batchFailure(levelRun, outcome, why);
  }
  return null;
}

/** The failure of a batch's build: where the leveling stopped, what the build said, and `why` a lost tool was not made again. */
function batchFailure({ counts, plan, remadeNotes }: LevelRun, outcome: ActOutcome, why: string): SkillResult {
  return { status: "failed", detail: `leveling stopped at ${counts.done}/${plan.batches.length}: ${outcome.error ?? outcome.status}${auditSuffix(outcome.error, outcome.result)}${why}${remadeClause(remadeNotes)}` };
}

/** The batches being sent, a copy a short fill may change, how many cells each batch was short at its last shortage, and the batches turned to dirt. */
interface Sending {
  readonly batches: (readonly TerrainCell[])[];
  readonly lastShort: Map<number, number>;
  readonly turned: Set<number>;
}

/**
 * The fill batch at `index` left `short` cells for want of their block: what it and the later batches lack is fetched, and
 * null says to send it again; else the result that ends the leveling. A stone the bot chose itself is never mined for: this
 * batch turns to dirt where no chosen stone is laid yet, and the later fills turn whole. A turned batch is sent again with its
 * laid stone kept. It goes on only while fewer cells are short than at the shortage before.
 */
async function fetchShortFill(levelRun: LevelRun, sending: Sending, index: number, outcome: ActOutcome, short: number): Promise<SkillResult | null> {
  const { context, progressName, reserved, namedFill, counts, plan, remadeNotes } = levelRun;
  const { batches, lastShort, turned } = sending;
  const stop = (words: string): SkillResult => ({ status: "failed", detail: `leveling stopped at ${counts.done}/${plan.batches.length}: ${words}${remadeClause(remadeNotes)}` });
  const chosen = batches[index]![0]!.block;
  const wasTurned = turned.has(index);
  const toDirt = namedFill === undefined && chosen !== DEFAULT_FILL && !wasTurned;
  const block = namedFill === undefined && (toDirt || wasTurned) ? DEFAULT_FILL : chosen;
  if (toDirt) {
    const laid = await batchWithDirtFor(context, batches[index]!, chosen);
    // The world cannot be read: no cell is turned, the step ends short as it is (nothing is dug for want of a sight of it).
    if (laid === null) return batchFailure(levelRun, outcome, "");
    batches[index] = laid;
    turned.add(index);
    for (let later = index + 1; later < batches.length; later += 1) batches[later] = filledWith(batches[later]!, DEFAULT_FILL);
  } else if (short >= (lastShort.get(index) ?? Infinity)) return batchFailure(levelRun, outcome, "");
  const need = short + cellCount(batches.slice(index + 1).map((batch) => batch.filter((cell) => cell.block !== DIG_CLEAR_BLOCK)));
  // The reserve the build has used up is counted too: the spare count may be negative, and what is fetched brings it back to `need`.
  const stacks = (await context.runtime.status()).inventory;
  const spareBefore = spareOf(context, stacks, reserved)(block);
  const fetch = need - spareBefore;
  const room = roomFor(stacks, block);
  // The bag's room bounds the fetch: when it cannot hold what would do, the words name that count and nothing is fetched.
  if (fetch > 0 && spareBefore + Math.min(fetch, room) < short) return stop(`short of ${short} ${block}: the bag has room for ${room} more, and ${fetch} more would do: make room, then carry ${fetch} more ${block} before the next try`);
  const asked = Math.min(Math.max(0, fetch), room);
  if (asked > 0) {
    context.progress?.(`short of ${asked} ${block}: fetching them to go on with ${progressName}`);
    const got = await getItems(context, [{ item: block, count: asked }], { purpose: `filling the holes of ${progressName}`, means: true, walksBack: false });
    if (context.signal.aborted || got.status === "stopped") return { status: "stopped" };
    if (got.status === "failed") return stop(`short of ${short} ${block}; ${got.detail}`);
  }
  if (await spareOf(context, (await context.runtime.status()).inventory, reserved)(block) < short) return stop(`short of ${short} ${block} after fetching it: carry ${short} before the next try`);
  if (!toDirt) lastShort.set(index, short);
  return null;
}

/** How many of an item the bag has room for: the free part of its stacks, and the empty slots at its stack size. Worn armour and the off-hand take no slot of the bag. */
function roomFor(inventory: readonly CarriedStack[], item: string): number {
  const size = stackSizeOf(item) ?? DEFAULT_STACK;
  const rows = carriedRows(inventory);
  const partial = rows.filter((stack) => stack.name === item).reduce((sum, stack) => sum + Math.max(0, size - stack.count), 0);
  return partial + Math.max(0, INVENTORY_SLOTS - rows.length) * size;
}

/**
 * A batch turned to dirt where it is not laid yet: each fill cell that holds `block` in the world keeps it, the others become
 * dirt. Null when a cell of the batch cannot be read (unloaded, or the read fails): nothing is turned then.
 */
async function batchWithDirtFor(context: SkillContext, batch: readonly TerrainCell[], block: string): Promise<TerrainCell[] | null> {
  const fills = batch.filter((cell) => cell.block !== DIG_CLEAR_BLOCK);
  if (fills.length === 0) return [...batch];
  let read: BlockArea;
  try {
    read = await context.runtime.blocksIn(
      { x: Math.min(...fills.map((cell) => cell.x)), y: Math.min(...fills.map((cell) => cell.y)), z: Math.min(...fills.map((cell) => cell.z)) },
      { x: Math.max(...fills.map((cell) => cell.x)), y: Math.max(...fills.map((cell) => cell.y)), z: Math.max(...fills.map((cell) => cell.z)) },
    );
  } catch {
    return null;
  }
  const names = fills.map((cell) => read.blocks.get(areaKey(cell.x, cell.y, cell.z)));
  if (names.some((name) => name === undefined || name === UNLOADED_CELL)) return null;
  return batch.map((cell) => (cell.block === DIG_CLEAR_BLOCK || read.blocks.get(areaKey(cell.x, cell.y, cell.z)) === block ? cell : { ...cell, block: DEFAULT_FILL }));
}

/** A batch with its fill cells laid in `block`; a dig stays a dig. */
function filledWith(batch: readonly TerrainCell[], block: string): TerrainCell[] {
  return batch.map((cell) => (cell.block === DIG_CLEAR_BLOCK ? cell : { ...cell, block }));
}

/** The holes, with what the dig brought; only the rest is fetched. Null when they are filled. */
async function fillHoles(
  context: SkillContext,
  progressName: string,
  batches: readonly (readonly TerrainCell[])[],
  holes: number,
  spareIn: (stacks: readonly { readonly name: string; readonly count: number }[]) => (item: string) => number,
  fillFor: (count: number, has: (item: string) => number) => string,
  run: (batches: readonly (readonly TerrainCell[])[]) => Promise<SkillResult | null>,
): Promise<SkillResult | null> {
  const has = spareIn((await context.runtime.status()).inventory);
  const fill = fillFor(holes, has);
  if (has(fill) < holes) {
    const got = await getItems(context, [{ item: fill, count: holes - Math.max(0, has(fill)) }], { purpose: `filling the holes of ${progressName}`, means: true });
    if (got.status !== "done") return got;
  }
  context.progress?.(`filling the ${holes} holes of ${progressName} with ${fill}`);
  return run(batches.map((batch) => filledWith(batch, fill)));
}

/** The refusal of a level that moves more blocks than its budget. Counted before the first block goes (run 12: a 25x25 level dug 1324 blocks; a cellar dug by repeated levels). */
function overBudget(what: string, plan: ReturnType<typeof levelPlan>, pitNote: string, moved: number, budget: number): SkillResult {
  const perColumn = new Map<string, number>();
  for (const cell of plan.phases.dig.flat()) perColumn.set(`${cell.x},${cell.z}`, (perColumn.get(`${cell.x},${cell.z}`) ?? 0) + 1);
  const deepest = Math.max(0, ...perColumn.values());
  return { status: "failed", detail: `leveling ${what} means moving ${moved} blocks (${plan.dug} to dig, ${plan.filled} to fill), up to ${deepest} deep${pitNote}; at most ${budget} blocks are moved at a time: ask for a smaller area or a nearer height` };
}

/**
 * The plan `levelZone` runs for `zone` at `level`, read the way it reads (the zone and its ring, and the re-read when the
 * plan floats), so the survey counts the work the skill does (w2 Task 4b-1). `fillFor` names the fill from the count of
 * the first fill; by default it is `options.fillWith`, or "" when that is unset. The first pass only counts that fill, so
 * it names none: its cells are not kept.
 */
export async function planLevelFor(runtime: BotRuntime, zone: Zone, level: number, options: LevelOptions & { readonly fillWith?: string }, fillFor: (firstFill: number) => string = () => options.fillWith ?? ""): Promise<{ readonly plan: LevelPlan; readonly area: LevelArea; readonly floating: boolean }> {
  const { min, max } = levelBox(zone, level);
  const planWith = (area: LevelArea) => levelPlan(zone, level, area, fillFor(cellCount(levelPlan(zone, level, area, "", options).phases.fillFirst)), options);
  let area = await readLevelArea(runtime, min, max, 0);
  let plan = planWith(area);
  if (!plan.floating) return { plan, area, floating: false };
  // A platform in the air: the ground to build its support column from is further down than the zone's own layers.
  area = await readLevelArea(runtime, min, max, SUPPORT_REACH);
  plan = planWith(area);
  return { plan, area, floating: plan.floating };
}
