/**
 * The growth of a tended farm (plan 2026-12-21-farm-grows Task G1b): after its tend, the farm's next ring around its one
 * water, inside its plot, planted with the seeds still carried, up to the largest of `FARM_SIZES`. A growth stays in the
 * farm's plot: it creates, changes or releases no plot (only the leveling margin of `levelZone`, as any leveling does).
 * The farm's built box grows with it (`protectBuilt` of the new box before the leveling), and the smaller boxes go only
 * after a grown tend, so a stopped or refused growth keeps the crops it has (spec D3). `whenFull` says what the seeds of
 * a farm that cannot grow further do (Task G2): another farm with room, or a new farm; under an order, a tend makes no
 * other farm (one farm per order), the seeds stay carried.
 */
import { sameOwner } from "../../../src/world/plots.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { LEVEL_LIMITS } from "../building/terrain.ts";
import { buildLevel, farmSoilTest } from "../land/build-level.ts";
import { protectBuilt } from "../land/reserve.ts";
import { workedFarmPlots, workedOwnPlots } from "../land/farm-land.ts";
import { sameCentre, type Plot } from "../land/plots.ts";
import { joinedPlots } from "../village/land.ts";
import type { KnownFarm } from "../memory.ts";
import { carriesFamily } from "../inventory-room.ts";
import type { BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import { areaKey } from "../runtime-types.ts";
import type { SkillContext } from "../skills.ts";
import { levelZone } from "../skills/level-zone.ts";
import { releaseArea } from "../skills/protect-area.ts";
import { carried, newFarm, ownRegionsOf } from "./farm-skill.ts";
import { keptFarmsText } from "./farm-take-up.ts";
import { tendHow, tendPlot } from "./farm-tend.ts";
import { farmBox, farmPlot, FARM_SIZES, growSize, type FarmSize } from "./plot.ts";
import { farmStandsOnSoil, growthSite, SITE_RADIUS } from "./site.ts";

/**
 * What a growth did (spec D3). `none`: no growth asked for (a farm with no plot, no seeds, or no size the seeds can
 * plant). `full` (the largest size already) and `blocked` carry the farm's plot for the new farm step (plan Task G2). A
 * `stopped` or `failed` growth keeps the built box it protected; the step's tend result stands either way.
 */
export type GrowthOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "grown"; readonly size: FarmSize; readonly note: string }
  | { readonly kind: "blocked"; readonly note: string; readonly plot: Plot }
  | { readonly kind: "no-hoe"; readonly note: string }
  | { readonly kind: "full"; readonly plot: Plot }
  | { readonly kind: "stopped"; readonly note: string }
  | { readonly kind: "failed"; readonly note: string };

/** The step note a growth adds to its tend's result: nothing when no growth was asked for or the farm is full. */
export function growthNote(outcome: GrowthOutcome): string {
  return outcome.kind === "none" || outcome.kind === "full" ? "" : outcome.note;
}

/** A box as one comparable key (its two corners). */
function boxKey(box: { readonly min: Position; readonly max: Position }): string {
  return `${box.min.x},${box.min.y},${box.min.z}|${box.max.x},${box.max.y},${box.max.z}`;
}

/** The size of a farm whose box a row is (its `farmBox` for one of `FARM_SIZES`), or undefined for any other row. */
function sizeOfBox(area: ProtectedArea, centre: Position): FarmSize | undefined {
  return FARM_SIZES.find((size) => boxKey(farmBox(farmPlot(centre, size))) === boxKey(area));
}

/** The farm's built boxes: the bot's own rows with no plot, on its plot's land, each the box of one of the farm's sizes. */
export function builtBoxesOf(areas: readonly ProtectedArea[], self: string, plot: Plot, centre: Position): { readonly area: ProtectedArea; readonly size: FarmSize }[] {
  return areas.flatMap((area) => {
    const size = area.plot === undefined && sameOwner(area.owner, self) && (area.landId ?? area.regionId) === plot.landId ? sizeOfBox(area, centre) : undefined;
    return size === undefined ? [] : [{ area, size }];
  });
}

/** The cells a farm's leveling keeps as they are (a grown ring, a dry farm taken up): each farmland column from the water's row up. */
export function keptCells(farmland: ReadonlySet<string>, water: Position): Set<string> {
  const kept = new Set<string>();
  for (const cell of farmland) {
    const [x, z] = cell.split(",").map(Number) as [number, number];
    for (let y = water.y; y <= water.y + LEVEL_LIMITS.above; y += 1) kept.add(areaKey(x, y, z));
  }
  return kept;
}

/** A farm with room, and the seeds it takes before the bot can do anything there (0: its empty farmland, or enough carried). */
interface FarmRoom {
  readonly farm: KnownFarm;
  readonly needs: number;
}

/**
 * Another remembered farm with room: of the same crop and dimension, on the same land, within {@link SITE_RADIUS} of this
 * farm, its ground still soil, and with empty farmland at its last tend or a next ring that fits. The first the bot can
 * use with `seeds` wins; else the first whose ring waits for more.
 */
async function farmWithRoom(context: SkillContext, dimension: string, known: KnownFarm, plot: Plot, seeds: number): Promise<FarmRoom | undefined> {
  const land = joinedPlots(workedFarmPlots(await context.runtime.protectedRegions(), context.self ?? "", dimension, context.home?.() ?? null), plot);
  let waiting: FarmRoom | undefined;
  for (const farm of context.farms ?? []) {
    const near = Math.hypot(farm.centre.x - known.centre.x, farm.centre.z - known.centre.z) <= SITE_RADIUS;
    const onLand = land.some((own) => own.member === undefined && own.kind === "farm" && sameCentre(own.centre, farm.centre));
    const sameKind = farm.crop === known.crop && (farm.dimension === undefined || sameDimension(farm.dimension, dimension));
    if (!near || !onLand || !sameKind || sameCentre(farm.centre, known.centre)) continue;
    if (!(await farmStandsOnSoil(context.runtime, farmPlot(farm.centre, farm.size as FarmSize), context.soil))) continue;
    if (farm.state.empty > 0) return { farm, needs: 0 };
    const next = (farm.size + 2) as FarmSize;
    if (farm.size >= FARM_SIZES[FARM_SIZES.length - 1]! || !("plot" in (await growthSite(context.runtime, farmPlot(farm.centre, next), context.soil)))) continue;
    if (growSize(seeds, farm.size as FarmSize) !== null) return { farm, needs: 0 };
    waiting ??= { farm, needs: next * next - farm.size * farm.size };
  }
  return waiting;
}

/** The pointer to a farm with room: go there now, or once the seeds its next ring takes are carried. */
function roomText({ farm, needs }: FarmRoom): string {
  const where = `your ${farm.crop} farm around ${farm.centre.x} ${farm.centre.y} ${farm.centre.z}`;
  return needs === 0 ? `${where} has room: ${tendHow(farm.centre)}` : `${where} grows with ${needs} ${farm.crop}: with that many, ${tendHow(farm.centre)}`;
}

/**
 * What a farm at its largest size, or one that cannot grow at any size, does with the seeds left (plan
 * 2026-12-21-farm-grows Task G2): it names another farm with room, or makes a new farm close by, unless the bot already
 * keeps as many farms as it can (`keptFarmsText`). Under an order (`requester`) it makes no new farm: the seeds stay carried.
 */
export async function whenFull(context: SkillContext, snapshot: BotSnapshot, known: KnownFarm, plot: Plot, why: "largest" | "blocked"): Promise<{ readonly note: string; readonly made?: true; readonly built?: true }> {
  const kept = await keptFarmsText(context, await context.runtime.protectedRegions(), snapshot);
  if (kept !== null) return { note: kept };
  const seeds = carried(snapshot, known.crop);
  const roomy = await farmWithRoom(context, snapshot.dimension, known, plot, seeds);
  if (roomy !== undefined) return { note: roomText(roomy) };
  const state = why === "largest" ? `it is ${known.size}x${known.size}, its largest` : "it cannot grow";
  // Under an order, the seeds stay with the bot: one farm per order (the owner's choice of 2026-12-22).
  if (context.requester !== undefined) return { note: `${state}, with ${seeds} ${known.crop} left: they stay with you for later` };
  const made = await newFarm(context, snapshot, known.crop, {}, undefined, true);
  if (made.status === "stopped") return { note: "making a new farm stopped" };
  // `made`: a farm stands, part planted or not; `built`: it is whole.
  return { note: `${state}, with ${seeds} ${known.crop} left: ${made.detail}`, ...(made.status === "done" && { made: true as const, ...(made.built === true && { built: true as const }) }) };
}

/**
 * Grows a tended farm one ring (or more) when its seeds allow it, after its tend. `asked` is the size the step names
 * (larger than the farm's own size wins over the seeds); the seeds are those the bot carries now, after the tend. The
 * ring is the largest size that fits (`growthSite`); a farm with no plot of the bot's is tended only. `lost`: the farmland
 * the tend before found lost, kept in the grown farm's note.
 */
export async function growFarm(context: SkillContext, snapshot: BotSnapshot, known: KnownFarm, asked: FarmSize | undefined, lost?: number): Promise<GrowthOutcome> {
  const self = context.self;
  if (self === undefined) return { kind: "none" };
  const areas = await context.runtime.protectedRegions();
  const plot = workedOwnPlots(areas, self, snapshot.dimension, context.home?.() ?? null).find((own) => own.kind === "farm" && sameCentre(own.centre, known.centre));
  if (plot === undefined) return { kind: "none" };
  const centre = known.centre;
  if (known.size === FARM_SIZES[FARM_SIZES.length - 1]) return { kind: "full", plot };
  // With no seed there is nothing to grow with, whatever size the step names.
  const seeds = carried(snapshot, known.crop);
  if (seeds === 0) return { kind: "none" };
  const target = asked !== undefined && asked > known.size ? asked : growSize(seeds, known.size as FarmSize);
  if (target === null) return { kind: "none" };
  if (!carriesFamily(snapshot.inventory, "hoe")) {
    return { kind: "no-hoe", note: `it could grow to ${target}x${target} with a hoe: get_items wooden_hoe 1` };
  }

  // The largest size the ring fits, first; the refusal named is the one of the target size.
  let targetRefusal = "";
  let fit: { readonly size: FarmSize; readonly farmland: ReadonlySet<string> } | undefined;
  for (let size: number = target; size >= known.size + 2 && fit === undefined; size -= 2) {
    const site = await growthSite(context.runtime, farmPlot(centre, size as FarmSize), context.soil);
    if ("refusal" in site) {
      if (size === target) targetRefusal = site.refusal;
      continue;
    }
    fit = { size: size as FarmSize, farmland: site.farmland };
  }
  // A stop that came while the land and the rings were read: nothing is protected or said of the ring after it.
  if (context.signal.aborted) return { kind: "stopped", note: "growing it stopped" };
  if (fit === undefined) return { kind: "blocked", note: `it stays ${known.size}x${known.size}: ${targetRefusal}`, plot };

  const grownSize = fit.size;
  const grownPlot = farmPlot(centre, grownSize);
  // The new built box is protected before any leveling; a box of this size or larger that the farm holds is kept as it is.
  if (!builtBoxesOf(areas, self, plot, centre).some((box) => box.size >= grownSize)) {
    const box = await protectBuilt(context, plot, farmBox(grownPlot), `farm ${known.crop}`, "Keep my own digging out of the ring my farm grows into.", self);
    if (box.status === "failed") return { kind: "failed", note: `could not protect the new ring: ${box.error}` };
  }
  const ownRegions = ownRegionsOf(await context.runtime.protectedRegions(), self, plot);

  const { zone, level, options } = buildLevel("farm", centre, grownSize, farmSoilTest(context.soil));
  const leveled = await levelZone(context, zone, level, "the new ring of your farm", { ...options, progressName: "the new ring of my farm", keep: keptCells(fit.farmland, grownPlot.water) }, [], ownRegions);
  if (leveled.status === "stopped" || context.signal.aborted) return { kind: "stopped", note: "growing it stopped" };
  // The leveling's own advice names a height or a zone, which a farm step does not take.
  if (leveled.status !== "done") return { kind: "failed", note: `could not level the new ring: ${leveled.detail.split(": choose another zone")[0]}` };

  // Seeds planted in the new ring: the farm's crop, from the seeds carried; its note remembers the farm only when grown.
  const grew = await tendPlot(context, grownPlot, known.crop, known.crop, { madeAt: known.madeAt, remember: "if-grown", ...(lost !== undefined && { lost }) }, "tended the new ring");
  if (grew.result.status === "stopped") return { kind: "stopped", note: "growing it stopped" };
  if (!grew.grown) return { kind: "failed", note: `it stays ${known.size}x${known.size} for now: the new ring was tended part done (${grew.result.detail})` };

  // The grown ring holds its crops now: the farm's smaller built boxes go, each once, and a failed release is named.
  let note = `grew it to ${grownSize}x${grownSize} (${grew.result.detail})`;
  for (const box of builtBoxesOf(await context.runtime.protectedRegions(), self, plot, centre).filter((smaller) => smaller.size < grownSize)) {
    const released = await releaseArea(context, box.area.regionId);
    if (released.status === "failed") note += `; could not release the old ring: ${released.detail}`;
  }
  return { kind: "grown", size: grownSize, note };
}
