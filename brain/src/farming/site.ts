import { soilRowOf, type SoilRowBlock } from "../../../src/world/farm-soil-row.ts";
import { areaWords } from "../../../src/world/protected-regions.ts";
import { isGroundCoverTags } from "../../../src/world/ground-cover.ts";
import { EMPTY, LIQUIDS, lowerColumns } from "../building/terrain.ts";
import { claimsOver, describeClaimBlocker, peerAreaWords } from "../protected-areas.ts";
import type { BotRuntime, Position, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { areaKey, type BlockArea } from "../runtime-client.ts";
import { overlapsOf } from "../skills/protected-areas.ts";
import { isFree } from "../building/pen-site.ts";
import { buildLevel, farmSoilTest } from "../land/build-level.ts";
import { farmBox, farmPlot, type FarmPlot } from "./plot.ts";

/** How far (blocks, per axis) from the first spot a new farm's middle may be moved to find tillable ground. */
export const SITE_RADIUS = 16;
/** Blocks above the soil that must be free of solid blocks: a farm under a roof or in a cave does not grow. */
export const SKY_HEIGHT = 6;
/** How far above or below the asked soil level another plot's own ground may lie when the site is moved (a slope). */
export const SITE_RISE = 3;
/** The game's own block tag of what a hoe turns into soil (dirt, grass, coarse dirt...), not a list of names here. */
const SOIL_TAG = "dirt";
/** What the runtime reports for a cell of a chunk that is not loaded. */
const UNLOADED = "unloaded";
/** The lava block's name: the game tags it replaceable, so its tag never says it is a fault over the soil (block tags: `src/world/data/block-tags/1.21.4.json`). */
export const LAVA = "lava";

/** Different places (chunks of a plot's middle) a till must fail at before a block name is refused. */
const REFUSED_AFTER_PLACES = 2;
/** How long a refusal holds after its latest failure (wall clock); then one site of that name may be tried again. */
export const REFUSAL_HOLD_MS = 30 * 60_000;
/** Places remembered per block name; the oldest is dropped beyond this, so a long run cannot grow the map. */
const KEPT_PLACES = 8;
/** The game's chunk width: two cells of one plot, or two bots on one plot, are one place. */
const CHUNK = 16;

/**
 * Block names a till failed on, learned from play and shared by every character of the process: the `dirt` tag lists
 * what a hoe may turn into soil only roughly (podzol, mud, moss carry it), so the game's answer to an actual till is
 * what counts. A single place proves nothing (a block on top, an animal, lag, one odd plot): a name is refused only
 * once it failed at {@link REFUSED_AFTER_PLACES} different places, and only for {@link REFUSAL_HOLD_MS} after the
 * latest failure. Then one site of that name is tried again (the probe): a failure there refuses it again at once
 * (the earlier places still count), a till that works forgets the failures. No name is listed in code.
 */
export class TillFacts {
  /** Per block name, the time of the latest failure at each place (chunk "x,z" of a plot's middle), oldest first. */
  readonly #failed = new Map<string, Map<string, number>>();
  readonly #now: () => number;
  constructor(now: () => number = () => performance.now()) {
    this.#now = now;
  }
  /** A till failed on this block on the plot with this middle (all the failures of one call are one failure). */
  failed(block: string, plotMiddle: { readonly x: number; readonly z: number }): void {
    const places = this.#failed.get(block) ?? new Map<string, number>();
    const place = `${Math.floor(plotMiddle.x / CHUNK)},${Math.floor(plotMiddle.z / CHUNK)}`;
    places.delete(place);
    places.set(place, this.#now());
    while (places.size > KEPT_PLACES) places.delete(places.keys().next().value!);
    this.#failed.set(block, places);
  }
  /** A till worked on this block: it is soil, whatever failed before. */
  tilled(block: string): void {
    this.#failed.delete(block);
  }
  /** How many places a till failed at on this block (at most {@link KEPT_PLACES}). */
  failedPlaces(block: string): number {
    return this.#failed.get(block)?.size ?? 0;
  }
  refuses(block: string): boolean {
    const places = this.#failed.get(block);
    if (places === undefined || places.size < REFUSED_AFTER_PLACES) return false;
    const latest = Math.max(...places.values());
    // A clock that went back (now before the latest failure) is still within the hold.
    return this.#now() - latest < REFUSAL_HOLD_MS;
  }
}

type Tags = ReadonlyMap<string, readonly string[]>;
type Ground = { readonly y: number; readonly block: string } | "unknown" | null;

/** A cell whose block is not known: not read (outside the boxes the runtime answered) or in an unloaded chunk. */
function isUnknown(block: string | undefined): boolean {
  return block === undefined || block === UNLOADED;
}

/** Block tags of these names, from the game's data (`view_blocks` lookup); a lookup that fails leaves them untagged. */
async function tagsOf(runtime: BotRuntime, names: Iterable<string>): Promise<Tags> {
  const distinct = [...new Set(names)].filter((name) => !isUnknown(name));
  const kinds = await runtime.blockKinds(distinct).catch(() => ({}) as Awaited<ReturnType<BotRuntime["blockKinds"]>>);
  return new Map(distinct.map((name) => [name, kinds[name]?.tags ?? []]));
}

/** Whether a cell's block is ground a farm can have: farmland, tillable soil, or water in the middle cell only. Air never is. */
function isSoil(block: string, tags: Tags, middle: boolean, facts: TillFacts | undefined): boolean {
  if (block === "farmland" || (middle && block === "water")) return true;
  return facts?.refuses(block) !== true && (tags.get(block) ?? []).includes(SOIL_TAG);
}

/** The farm's soil test, one rule for the site and the leveling of a farm (`buildLevel`, plan 2026-12-21-land-plots-w2 Task 4b-1). */
export { isSoil };

/** Whether nothing solid (and no water) stands within {@link SKY_HEIGHT} above the cell. */
function isOpen(area: BlockArea, x: number, y: number, z: number): boolean {
  for (let up = 1; up <= SKY_HEIGHT; up += 1) {
    const block = area.blocks.get(areaKey(x, y + up, z));
    if (block !== undefined && block !== "air" && (block === "water" || area.kinds[block]?.solid === true)) return false;
  }
  return true;
}

/** A column's own ground: its highest solid block (or water) from `top` down to `bottom`; "unknown" when a cell on the way is. */
function groundOf(area: BlockArea, x: number, z: number, bottom: number, top: number): Ground {
  for (let y = top; y >= bottom; y -= 1) {
    const block = area.blocks.get(areaKey(x, y, z));
    if (isUnknown(block)) return "unknown";
    if (block !== undefined && (block === "water" || area.kinds[block]?.solid === true)) return { y, block };
  }
  return null;
}

/** Whether lava stands within {@link SKY_HEIGHT} above the cell: a lava cell over a new farm's soil is no farm (B2 T4). */
function lavaOver(area: BlockArea, x: number, y: number, z: number): boolean {
  for (let up = 1; up <= SKY_HEIGHT; up += 1) if (area.blocks.get(areaKey(x, y + up, z)) === LAVA) return true;
  return false;
}

/** The read cell as the soil-row rule sees it; null when it is not known. */
function soilRowBlock(area: BlockArea, x: number, y: number, z: number): SoilRowBlock | null {
  const name = area.blocks.get(areaKey(x, y, z));
  if (name === undefined || isUnknown(name)) return null;
  const kind = area.kinds[name];
  return { name, open: EMPTY.has(name) || kind?.solid === false, liquid: LIQUIDS.has(name) || kind?.fluid === true };
}

/** The row of a cell's soil (`soilRowOf`: the water's, or one under it); null when a block it needs is not known. */
function soilRow(plot: FarmPlot, area: BlockArea, tags: Tags, x: number, z: number, facts: TillFacts | undefined): number | null {
  return soilRowOf({ x, z }, plot.water, (y) => soilRowBlock(area, x, y, z), (name) => isSoil(name, tags, false, facts));
}

interface Problems {
  /** What is wrong with the plot's known cells, each on its soil row, counted by block ("8 stone", "9 roofed"). */
  readonly wrong: readonly string[];
  /** Cells whose block is not known (unloaded or not read): never taken for air or for soil. */
  readonly unknown: number;
  /** Whether a counted block is one a hoe failed on lately (the farm skill must not send the bot back to it). */
  readonly learned: boolean;
}

/** What is wrong with the plot's cells on their soil rows: nothing wrong and nothing unknown when the plot is fit. */
function problems(plot: FarmPlot, area: BlockArea, tags: Tags, newSite: boolean, facts: TillFacts | undefined): Problems {
  const counts = new Map<string, number>();
  let unknown = 0;
  let learned = false;
  for (let x = plot.min.x; x <= plot.max.x; x += 1) for (let z = plot.min.z; z <= plot.max.z; z += 1) {
    const y = soilRow(plot, area, tags, x, z, facts);
    const block = y === null ? undefined : area.blocks.get(areaKey(x, y, z));
    if (y === null || block === undefined || isUnknown(block)) {
      unknown += 1;
      continue;
    }
    const middle = x === plot.water.x && z === plot.water.z;
    // Lava over the cell counts whatever the cell's own block is, before the soil test (a stone cell under lava is not "stone").
    if (newSite && lavaOver(area, x, y, z)) {
      counts.set("occupied (lava)", (counts.get("occupied (lava)") ?? 0) + 1);
      continue;
    }
    if (newSite && block === "air") {
      // A hollow one block deep over solid ground is filled with dirt by the leveling; air over air is a pit, not soil.
      const below = area.blocks.get(areaKey(x, y - 1, z));
      if (isUnknown(below)) {
        unknown += 1;
        continue;
      }
      if (area.kinds[below!]?.solid !== true) counts.set("air", (counts.get("air") ?? 0) + 1);
      else if (!isOpen(area, x, y, z)) counts.set("roofed", (counts.get("roofed") ?? 0) + 1);
      continue;
    }
    const refused = facts?.refuses(block) === true;
    learned ||= refused;
    const reason = !isSoil(block, tags, middle, facts) ? (refused ? `${block} (a hoe failed on it at ${facts.failedPlaces(block)} places lately)` : block) : newSite && !isOpen(area, x, y, z) ? "roofed" : null;
    if (reason !== null) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return { wrong: [...counts].map(([reason, count]) => `${count} ${reason}`), unknown, learned };
}

const fit = (found: Problems): boolean => found.wrong.length === 0 && found.unknown === 0;

/** The box over a plot (plus `reach` around it): from `from` to `to` blocks away from its soil level. */
function plotBox(plot: FarmPlot, reach: number, from: number, to: number) {
  const y = plot.water.y;
  return { min: { x: plot.min.x - reach, y: y + from, z: plot.min.z - reach }, max: { x: plot.max.x + reach, y: y + to, z: plot.max.z + reach } };
}

/** The blocks at the water's row and one under it, the only ones whose tags matter for the plot. */
function soilNames(area: BlockArea, plot: FarmPlot): string[] {
  const names: (string | undefined)[] = [];
  for (let x = plot.min.x; x <= plot.max.x; x += 1) for (let z = plot.min.z; z <= plot.max.z; z += 1) {
    names.push(area.blocks.get(areaKey(x, plot.water.y, z)), area.blocks.get(areaKey(x, plot.water.y - 1, z)));
  }
  return names.filter((name) => name !== undefined);
}

/**
 * A rule on where a new farm may go: `holds` is whether a farm box is allowed, `refusal` the text when ground to farm is
 * near but on no allowed plot. `advice`, when given, ends the refusal of ground that cannot be farmed in place of the
 * walk to other ground (`learned`: a counted block is one a hoe failed on lately).
 */
export interface SiteRule {
  readonly holds: (box: { readonly min: Position; readonly max: Position }) => boolean;
  readonly refusal: string;
  readonly advice?: (learned: boolean) => string;
}

/**
 * A site found, or why none is; `overlaps` lists the protected areas and `claimed` others' sign claims the asked plot
 * overlaps when they are a reason.
 */
export type SiteChoice = { readonly plot: FarmPlot } | { readonly refusal: string; readonly overlaps?: readonly ProtectedArea[]; readonly claimed?: readonly SignClaimFact[] };

/**
 * Where a new farm of this size can go: the asked plot when its ground is tillable under the open sky, else the
 * nearest plot within {@link SITE_RADIUS} that is, each at its own column's ground height (a slope is not "no
 * ground"); otherwise why none is. A block name `facts` knows a till failed on is not soil. The asked plot is one small read; the wide box is read once, only when that fails.
 * A cell not loaded is unknown, never air or soil: a plot with one is not chosen.
 * A plot whose {@link farmBox} (ring included) overlaps a protected area in `areas`, anyone's, is not chosen either
 * (live 2026-10-10: a farm protected over her own house), nor one overlapping another's sign claim in `claims` (empty
 * when the step ignores them: spec 2026-11-25-sign-claims D6); the refusal then carries what the asked plot overlaps.
 * With a `rule` a plot is chosen only where its box is held by it (`holds`); an asked plot that is not held
 * moves to the nearest held one. When none is chosen, the refusal is `rule.refusal` if the asked plot is not held,
 * or if it is held, is kept off by nothing and a clear plot the rule does not hold was seen; otherwise the usual refusal.
 */
export async function chooseSite(runtime: BotRuntime, plot: FarmPlot, facts?: TillFacts, areas: readonly ProtectedArea[] = [], rule?: SiteRule, claims: readonly SignClaimFact[] = []): Promise<SiteChoice> {
  const held = (candidate: FarmPlot) => rule?.holds(farmBox(candidate)) ?? true;
  const near = plotBox(plot, 0, -1, SKY_HEIGHT);
  const nearArea = await runtime.blocksIn(near.min, near.max);
  const asked = problems(plot, nearArea, await tagsOf(runtime, soilNames(nearArea, plot)), true, facts);
  const overlaps = overlapsOf(areas, farmBox(plot));
  const claimed = claimsOver(claims, farmBox(plot));
  const clear = (candidate: FarmPlot) => overlapsOf(areas, farmBox(candidate)).length === 0 && claimsOver(claims, farmBox(candidate)).length === 0;
  if (fit(asked) && clear(plot) && held(plot)) return { plot };

  const wide = plotBox(plot, SITE_RADIUS, -SITE_RISE - 1, SITE_RISE + SKY_HEIGHT);
  const area = await runtime.blocksIn(wide.min, wide.max);
  const grounds = new Map<string, Ground>();
  for (let x = wide.min.x; x <= wide.max.x; x += 1) for (let z = wide.min.z; z <= wide.max.z; z += 1) {
    grounds.set(`${x},${z}`, groundOf(area, x, z, plot.water.y - SITE_RISE, plot.water.y + SITE_RISE));
  }
  const tags = await tagsOf(runtime, [...grounds.values()].flatMap((ground) => (ground === null || ground === "unknown" ? [] : [ground.block])));
  let best: { plot: FarmPlot; distance: number } | null = null;
  // A clear, fit plot the rule does not hold: the refusal then is the rule's, unless the asked plot overlaps an area.
  let clearOutside = false;
  for (let dx = -SITE_RADIUS; dx <= SITE_RADIUS; dx += 1) for (let dz = -SITE_RADIUS; dz <= SITE_RADIUS; dz += 1) {
    const distance = Math.hypot(dx, dz);
    if (best !== null && distance >= best.distance) continue;
    const [x, z] = [plot.water.x + dx, plot.water.z + dz];
    const ground = grounds.get(`${x},${z}`);
    if (ground === undefined || ground === null || ground === "unknown") continue;
    const moved = farmPlot({ x, y: ground.y, z }, plot.size);
    if (!clear(moved) || !fit(problems(moved, area, tags, true, facts))) continue;
    if (held(moved)) best = { plot: moved, distance };
    else clearOutside = true;
  }
  if (best !== null) return { plot: best.plot };
  if (rule !== undefined && (!held(plot) || (overlaps.length === 0 && claimed.length === 0 && clearOutside))) return { refusal: rule.refusal };
  if (overlaps.length > 0 || claimed.length > 0) return keptOffRefusal(plot, overlaps, claimed);
  const why = [...asked.wrong, ...(asked.unknown > 0 ? [`${asked.unknown} not loaded`] : [])];
  const next = rule?.advice?.(asked.learned) ?? `walk to ${asked.learned ? "ground a hoe tills" : "grass or dirt"} under the open sky and farm there`;
  return { refusal: `no ground to farm within ${SITE_RADIUS} blocks around y ${plot.water.y}: the plot there is ${why.join(", ")}; ${next}` };
}

/** No plot near is clear of the areas and others' claims the asked plot overlaps: named, and handed back for the farm skill. */
function keptOffRefusal(plot: FarmPlot, overlaps: readonly ProtectedArea[], claimed: readonly SignClaimFact[]): SiteChoice {
  const named = [
    ...(overlaps.length === 0 ? [] : [`protected area${overlaps.length === 1 ? "" : "s"} ${overlaps.map((overlapping) => peerAreaWords(overlapping) ?? `#${overlapping.regionId} ${areaWords(overlapping).label}`).join(", ")}`]),
    ...claimed.map(describeClaimBlocker),
  ].join(" and ");
  return {
    refusal: `no plot within ${SITE_RADIUS} blocks around y ${plot.water.y} is clear of ${named} and on ground to farm`,
    ...(overlaps.length > 0 && { overlaps }),
    ...(claimed.length > 0 && { claimed }),
  };
}

/**
 * Whether a remembered farm still stands on soil: most of its cells farmland or tillable (else it is not tended
 * again). A cell not loaded is not known to be wrong, so a farm out of reach is kept, not replaced.
 */
export async function farmStandsOnSoil(runtime: BotRuntime, plot: FarmPlot, facts?: TillFacts): Promise<boolean> {
  const box = plotBox(plot, 0, -1, 0);
  const area = await runtime.blocksIn(box.min, box.max);
  const tags = await tagsOf(runtime, soilNames(area, plot));
  const wrong = problems(plot, area, tags, false, facts).wrong.reduce((sum, entry) => sum + Number.parseInt(entry, 10), 0);
  return wrong * 2 < plot.size * plot.size;
}

/** A grown farm checked in place: its plot (never moved) and the cells whose soil is farmland, or why it is not kept. */
export type GrowthChoice = { readonly plot: FarmPlot; readonly farmland: ReadonlySet<string> } | { readonly refusal: string };

/** Whether the cell holds ground cover (by its tags) that is no fluid: a flower or a plant the leveling clears. */
function isCover(area: BlockArea, cell: Position): boolean {
  const kind = area.kinds[area.blocks.get(areaKey(cell.x, cell.y, cell.z)) ?? UNLOADED];
  return kind !== undefined && kind.known !== false && kind.fluid !== true && isGroundCoverTags(kind.tags ?? []);
}

/** How many `farmland` cells with their soil one under the water's row the leveling of `grown` would leave with no way in. */
function cutOff(grown: FarmPlot, area: BlockArea, farmland: ReadonlySet<string>, facts: TillFacts | undefined): number {
  const lower = [...farmland].filter((cell) => area.blocks.get(areaKey(Number(cell.split(",")[0]), grown.water.y, Number(cell.split(",")[1]))) !== "farmland");
  if (lower.length === 0) return 0;
  // The zone, level and lower-row rule of the leveling that will run (`buildLevel`), not a copy of them.
  const { zone, level, options } = buildLevel("farm", grown.water, grown.size, farmSoilTest(facts));
  const reached = lowerColumns(zone, level, area, options.oneLower!, (name) => area.kinds[name]?.solid ?? !EMPTY.has(name));
  return lower.filter((cell) => !reached.has(cell)).length;
}

/**
 * Whether a planted farm can grow where it stands (spec 2026-12-21-farm-grows-design D4). Its soil is checked as a new
 * site's, then each cell whose soil is not farmland needs air, ground cover ({@link isGroundCoverTags}), or a block the
 * game tags replaceable that is no fluid (lava and water carry that tag too, and a fluid is no free cell), over its soil;
 * any other block there is counted "occupied (name)", except water and a solid block, which the soil check already counts
 * "roofed", and lava, which it counts "occupied (lava)". A farmland cell one row lower keeps a way in from the grown ring's edge, as the leveling reads it
 * (`lowerColumns`), else the size is refused. Nothing is moved. A cell not loaded is never taken for air.
 */
export async function growthSite(runtime: BotRuntime, grown: FarmPlot, facts?: TillFacts): Promise<GrowthChoice> {
  // One column beyond the ring and one row under the lower soil: where a lower cell's way in comes from.
  const box = plotBox(grown, 1, -2, SKY_HEIGHT);
  const area = await runtime.blocksIn(box.min, box.max);
  const tags = await tagsOf(runtime, soilNames(area, grown));
  const found = problems(grown, area, tags, true, facts);
  const farmland = new Set<string>();
  const occupied = new Map<string, number>();
  let unknown = found.unknown;
  for (let x = grown.min.x; x <= grown.max.x; x += 1) for (let z = grown.min.z; z <= grown.max.z; z += 1) {
    if (x === grown.water.x && z === grown.water.z) continue;
    const y = soilRow(grown, area, tags, x, z, facts);
    if (y === null) continue;
    const soil = area.blocks.get(areaKey(x, y, z));
    if (isUnknown(soil)) continue;
    if (soil === "farmland") {
      farmland.add(`${x},${z}`);
      continue;
    }
    const above = area.blocks.get(areaKey(x, y + 1, z));
    if (isUnknown(above)) {
      unknown += 1;
      continue;
    }
    if (isFree(area, { x, y: y + 1, z }) || isCover(area, { x, y: y + 1, z })) continue;
    // Water, lava or a solid block over the soil is already counted by problems ("roofed", "occupied (lava)"): one fault, one count.
    if (above === "water" || above === LAVA || area.kinds[above!]?.solid === true) continue;
    occupied.set(above!, (occupied.get(above!) ?? 0) + 1);
  }
  const closed = cutOff(grown, area, farmland, facts);
  const why = [...found.wrong, ...[...occupied].map(([block, count]) => `${count} occupied (${block})`), ...(closed > 0 ? [`${closed} lower farmland with no way in`] : []), ...(unknown > 0 ? [`${unknown} not loaded`] : [])];
  if (why.length > 0) return { refusal: `the ring there is ${why.join(", ")}` };
  return { plot: grown, farmland };
}
