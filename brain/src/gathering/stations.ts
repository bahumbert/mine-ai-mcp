// Crafting and smelting at the site's workstations: walking to a placed table or furnace, or setting a carried one down.
import { z } from "zod";
import type { ActOutcome } from "../body.ts";
import { describeMaterials } from "../building/blueprint.ts";
import { MOSTLY_WATER } from "../bot-data-sql.ts";
import { consumedBy } from "../inventory-room.ts";
import type { FoundBlock, ItemCount, Position, BotRuntime } from "../runtime-client.ts";
import { NO_KEEP, walkKeepInput, walkRelaxing, type WalkKeep } from "../walk-keep.ts";
import { act, keptWalk, SURVIVAL_SETBACKS } from "./gather-action.ts";
import type { GatherContext, GatherResult, Spent } from "./gather-materials.ts";
import { FURNACE, MAX_SMELT, readyCrafts, smeltReady, TABLE, type SmeltJob } from "./plan-round.ts";
import { carried, type Stacks } from "./stacks.ts";

/** Farther than this from home, the bot walks back before setting its crafting table or furnace down. */
const HOME_RANGE = 3;

/** Feet or floor holding water makes a wet site; an unloaded feet cell uses the explored chunk's share. */
export async function isWetSite(runtime: BotRuntime, position: Position): Promise<boolean> {
  try {
    const feet = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
    const cells = await runtime.cellsAt([feet, { ...feet, y: feet.y - 1 }]);
    if (cells.some((cell) => cell.holdsWater)) return true;
    return cells[0]?.loaded === false && (await runtime.chunkWater(position) ?? 0) > MOSTLY_WATER;
  } catch {
    return false;
  }
}

/**
 * What the walk back to the site left: `end` is the result when the craft or smelt ends there; `skipStanding` when that walk
 * failed on the way and the bot still stands where it began, so the standing station it was for is not walked to again.
 */
interface HomeWalk {
  readonly end: GatherResult | null;
  readonly skipStanding: boolean;
}

/**
 * Walks back to a distant site, or moves a wet site onto the dry ground reached by gathering. The walk ends on x and z at any
 * height (the site's floor may lie under a cave or a tree); a walk back that fails in navigation makes the craft or smelt run where the
 * bot stands.
 */
async function goHome(context: GatherContext, site: Site, purpose: string, work: string): Promise<HomeWalk> {
  const home = site.home;
  const here = (await context.runtime.status()).position;
  if (Math.hypot(here.x - home.x, here.y - home.y, here.z - home.z) <= HOME_RANGE) return { end: null, skipStanding: false };
  if (await isWetSite(context.runtime, home) && !await isWetSite(context.runtime, here)) {
    context.progress?.("the site where this step started is in water: crafting here");
    site.home = here;
    return { end: null, skipStanding: false };
  }
  const target = { x: Math.floor(home.x), z: Math.floor(home.z), range: 1, any_height: true };
  const walked = await keptWalk(context, target, `Go back to the site to ${work} for ${purpose}.`);
  if (walked === null || walked.status !== "failed" || !walked.detail.startsWith("[NAVIGATION_")) return { end: walked, skipStanding: false };
  const now = (await context.runtime.status()).position;
  context.progress?.("no walk reaches where this step began: crafting here");
  site.home = now;
  return { end: null, skipStanding: Math.hypot(now.x - here.x, now.y - here.y, now.z - here.z) <= 1 };
}

/** Where crafting and smelting happen: `home` at first, the dry ground she moved to when no workstation fit there. */
export interface Site {
  home: Position;
}

/** Crafts with the carried table set down near the site's home, walking back there first when needed. */
export async function craftAtHome(context: GatherContext, items: readonly ItemCount[], purpose: string, site: Site, spent: Spent): Promise<GatherResult | null> {
  // A table close by is used where it stands, as a player would (owner, 2026-10-02: "check first if one is close").
  const first = await craftAtStanding(context, items, purpose, spent);
  if ("end" in first) return first.end;
  const back = await goHome(context, site, purpose, "craft");
  if (back.end !== null) return back.end;
  // Back at the site, a table close to it counts too (live 2026-10-02: one 6 blocks from the site went unused
  // because she looked from where the logs were). Not when the walk back just failed from where the bot stands: a second walk from there fails the same way.
  const again = back.skipStanding ? { tried: undefined } : await craftAtStanding(context, items, purpose, spent);
  if ("end" in again) return again.end;
  // A table no walk from the site reaches is not a table to use: it is recorded, and with none carried the round ends
  // here (the mark changed), so the next round plans a table to carry and the wood for it (live run 5: a table in a
  // flooded cave, no walk reached it, and nothing was carried to set down).
  const tried = again.tried ?? first.tried;
  if (tried !== undefined && context.wear !== undefined) context.wear.refusedTables.add(tried);
  if ((context.wear?.refusedTables.size ?? 0) > 0 && carried((await context.runtime.status()).inventory, TABLE.item) === 0) return null;
  return withRoomForStation(context, site, () => craft(context, items, purpose, true, spent));
}

/**
 * The craft at the placed table in reach, walked to. `end`: crafted, stopped, nothing to load, or a failure that is no
 * fault of the table (a fight, a reflex, a refused submit: the round handles it). `tried`: the cell of the table whose walk
 * failed; undefined when no table is that close.
 */
async function craftAtStanding(context: GatherContext, items: readonly ItemCount[], purpose: string, spent: Spent): Promise<{ readonly end: GatherResult | null } | { readonly tried: string | undefined }> {
  const last: { outcome?: ActOutcome; cell?: string } = {};
  const table = await walkToStation(context, TABLE.item, (outcome, station) => { last.outcome = outcome; last.cell = cellKey(station); });
  if (table !== null) return { end: await craft(context, items, purpose, false, spent) };
  if (context.signal.aborted) return { end: { status: "stopped" } };
  if (last.cell === undefined) return { tried: undefined };
  const refusal = last.outcome?.error ?? null;
  if (refusal !== null && !isStationsFault(last.outcome)) return { end: { status: "failed", detail: refusal } };
  return { tried: last.cell };
}

/** Whether a failed action says something of the station it was for: not a refusal of the runtime, not a survival setback. */
function isStationsFault(outcome: ActOutcome | undefined): boolean {
  return outcome !== undefined && outcome.status !== "refused" && !NOT_THE_STATIONS_FAULT.includes(outcome.code ?? "");
}

/** Settled craft evidence distinguishes an empty placement refusal from a table placed or crafting already done. */
const craftProgressSchema = z.object({
  craft: z.object({ completedSteps: z.number(), craftingTablePlaced: z.unknown().optional() }),
  workstation: z.unknown().optional(),
});

/** Replaces a worn tool at the work, returning home only when local placement failed before anything changed. */
export async function craftReplacement(context: GatherContext, tool: string, purpose: string, site: Site, spent: Spent): Promise<GatherResult | null> {
  const items = [{ item: tool, count: 1 }];
  const { inventory } = await context.runtime.status();
  const before = carried(inventory, tool);
  const station = await placedStation(context.runtime, TABLE.item, stationRange(inventory, TABLE.item), context.wear?.refusedTables);
  if (station !== undefined) {
    const { x, y, z } = station;
    const last: { outcome?: ActOutcome } = {};
    const moved = await act(context, "navigate", { x, y, z, range: 2 }, "Walk to the crafting table close by to use it.", undefined, (outcome) => { last.outcome = outcome; });
    if (moved !== null) {
      // A table the walk cannot reach is recorded, and the tool is made by `craftAtHome` at a table carried or set down.
      if (moved.status !== "failed" || !isStationsFault(last.outcome)) return moved;
      if (context.wear !== undefined) context.wear.refusedTables.add(cellKey(station));
      return craftAtHome(context, items, purpose, site, spent);
    }
  }
  let changed = false;
  const result = await craft(context, items, purpose, station === undefined, spent, (outcome) => {
    const progress = craftProgressSchema.safeParse(outcome.result).data;
    changed = progress !== undefined && (progress.craft.completedSteps > 0 || progress.craft.craftingTablePlaced !== undefined || progress.workstation !== undefined);
  });
  if (result === null || result.status !== "failed" || !result.detail.includes("[WORKSTATION_PLACEMENT_FAILED]")) return result;
  if (changed || carried((await context.runtime.status()).inventory, tool) > before) return result;
  return craftAtHome(context, items, purpose, site, spent);
}

/**
 * A carried workstation needs a dry, clear cell with something solid under it within reach; in water, or in a crowded
 * tunnel, none is free (live 2026-10-02, and 2026-10-07 at the water's edge: "crafting_table: no_cell", and the boat
 * she needed was never crafted). A player steps onto dry ground first: she walks to the nearest land she has seen and
 * sets it down there, once; that ground is home for the rest of the gathering.
 */
async function withRoomForStation(context: GatherContext, site: Site, run: () => Promise<GatherResult | null>): Promise<GatherResult | null> {
  const first = await run();
  if (first === null || first.status !== "failed" || !/\[WORKSTATION_PLACEMENT_FAILED\] \S+: no_cell/u.test(first.detail)) return first;
  const here = (await context.runtime.status()).position;
  const land = await context.runtime.nearestLand(here).catch(() => null);
  if (land === null) return first;
  const why = "Step onto dry, open ground to set the workstation down.";
  const moved = await keptWalk(context, { x: land.x, z: land.z, near_y: Math.floor(here.y), range: 4 }, why);
  if (moved !== null) return first;
  site.home = (await context.runtime.status()).position;
  return run();
}

/**
 * Smelts (at most one furnace load) in a furnace close by, else in the carried furnace set down near `home`, walking
 * back there first when needed.
 */
export async function smeltAtHome(context: GatherContext, job: SmeltJob, purpose: string, site: Site): Promise<GatherResult | null> {
  const first = await smeltAtStanding(context, job, purpose);
  if ("end" in first) return first.end;
  if (context.signal.aborted) return { status: "stopped" };
  const back = await goHome(context, site, purpose, "smelt");
  if (back.end !== null) return back.end;
  let { refusal, tried } = first;
  // From the site there may be a way the first walk missed (not when the walk back just failed where the bot stands).
  if (!first.reached && !back.skipStanding) {
    const again = await smeltAtStanding(context, job, purpose);
    if ("end" in again) return again.end;
    refusal = again.refusal ?? refusal;
    tried = again.tried ?? tried;
  }
  if (context.signal.aborted) return { status: "stopped" };
  // A standing furnace that refused or cannot be reached (after the retry too) is not tried or planned on again in this
  // gathering (spec l6d-s8 F5). One planned on and gone by the walk leaves a mark too, so the round is planned again.
  if (context.wear !== undefined && (tried !== undefined || job.furnaceStands === true)) {
    context.wear.refusedFurnaces.add(tried ?? "none close");
    if (refusal !== null) context.wear.furnaceRefusal = refusal;
  }
  return withRoomForStation(context, site, () => smeltNow(context, job, purpose, { temporary_workstation: true }));
}

/** What a try at a standing furnace left: `end` ends the smelt; else the furnace `tried` did not take the load. */
type StandingTry = { readonly end: GatherResult | null } | { readonly reached: boolean; readonly tried: string | undefined; readonly refusal: string | null };

/** A failed action with one of these codes, or a submit the runtime refused, says nothing of the station it was for. */
const NOT_THE_STATIONS_FAULT: readonly string[] = [...SURVIVAL_SETBACKS, "REFLEX_LIMIT"];

/**
 * The load at a standing furnace. `end`: smelted, stopped, nothing to load, or a failure that is no refusal of the furnace
 * (a fight, a reflex, a refused submit: the round handles it). `refusal`: why the walk or the furnace refused; null when
 * none is close.
 */
async function smeltAtStanding(context: GatherContext, job: SmeltJob, purpose: string): Promise<StandingTry> {
  // The last action's outcome: the failed walk's, else the smelt's; none when no furnace is close.
  const last: { outcome?: ActOutcome; cell?: string } = {};
  const observe = (outcome: ActOutcome): void => { last.outcome = outcome; };
  const furnace = await walkToStation(context, FURNACE, (outcome, station) => { observe(outcome); last.cell = cellKey(station); });
  if (furnace !== null) {
    const step = await smeltNow(context, job, purpose, furnace, observe);
    if (step === null || step.status !== "failed") return { end: step };
  }
  const refusal = last.outcome?.error ?? null;
  if (refusal !== null && !isStationsFault(last.outcome)) return { end: { status: "failed", detail: refusal } };
  return { reached: furnace !== null, tried: last.cell, refusal };
}

/** A placed station's cell, as `refusedFurnaces` and `refusedTables` record it. */
function cellKey({ x, y, z }: Position): string {
  return `${x},${y},${z}`;
}

/** A failed gathering with no furnace carried names why the standing one was not used (`why`) and what to do about it. */
export async function namingRefusedFurnace(runtime: BotRuntime, result: GatherResult, why: string | undefined): Promise<GatherResult> {
  if (result.status !== "failed" || why === undefined || carried((await runtime.status()).inventory, FURNACE) > 0) return result;
  return { ...result, detail: `${result.detail}; the furnace close by was not used (${why}): craft a furnace to carry, or clear what stops that one, then try again` };
}

/** Reads the materials again at the workstation; null means nothing to load: the gathering replans only if the round changed what planning reads, else it ends. */
async function loadNow(context: GatherContext, job: SmeltJob): Promise<{ readonly inventory: Stacks; readonly load: number } | null>;
async function loadNow(context: GatherContext, job: readonly ItemCount[]): Promise<{ readonly inventory: Stacks; readonly load: readonly ItemCount[] } | null>;
async function loadNow(context: GatherContext, job: SmeltJob | readonly ItemCount[]): Promise<{ readonly inventory: Stacks; readonly load: number | readonly ItemCount[] } | null> {
  if (context.signal.aborted) return null;
  const { inventory } = await context.runtime.status();
  if (context.signal.aborted) return null;
  if ("input" in job) {
    const load = Math.min(job.count, MAX_SMELT, carried(inventory, job.input));
    return load > 0 && smeltReady({ ...job, count: load }, inventory) ? { inventory, load } : null;
  }
  const load = await readyCrafts(context.runtime, job);
  return !context.signal.aborted && load.length > 0 ? { inventory, load } : null;
}

/** Sends only the load still carried after this walk or placement retry, and describes that load on success. */
async function smeltNow(context: GatherContext, job: SmeltJob, purpose: string, station: Position | { readonly temporary_workstation: true }, observe?: (outcome: ActOutcome) => void): Promise<GatherResult | null> {
  // A load at a placed furnace carries no furnace; the temporary one is carried, so its load needs one (spec l6d-s8 F5).
  const now = await loadNow(context, { ...job, furnaceStands: !("temporary_workstation" in station) });
  if (context.signal.aborted) return { status: "stopped" };
  if (now === null) return null;
  const count = now.load;
  context.progress?.(`smelting ${count} ${job.input} into ${job.output} for ${purpose}`);
  const result = await act(context, "smelt_item", { item_name: job.input, count, fuel_item_name: job.fuel, ...station }, `Smelt ${count} ${job.input} into ${job.output} for ${purpose}.`, undefined, observe, job.output);
  // The job's last load is in: a later failure is not a refused furnace's.
  if (result === null && count >= job.count) delete context.wear?.furnaceRefusal;
  return result ?? { status: "done", detail: `smelted ${count} ${job.output} from ${job.input} with ${job.fuel}` };
}

/** Within this many blocks, a placed crafting table or furnace is walked to and used instead of setting one down. */
const STATION_RANGE = 16;
/**
 * Without one of her own, a placed one is walked to from farther: making one costs materials, not just a few steps
 * (owner, 2026-10-07).
 */
export const STATION_RANGE_NONE_CARRIED = 48;

/** How far to walk to a placed station, depending on whether one is carried. */
export function stationRange(inventory: Stacks, block: "crafting_table" | "furnace"): number {
  return inventory.some((stack) => stack.name === block) ? STATION_RANGE : STATION_RANGE_NONE_CARRIED;
}

/**
 * Walks up to the nearest placed `block` when one is within {@link STATION_RANGE} (or
 * {@link STATION_RANGE_NONE_CARRIED} when she carries none); where it stands, or null when none is that close or the
 * way there fails (then a carried one is set down as before). A furnace refused in this gathering is passed over, and a
 * table no walk reached (`refusedTables`).
 * `observe` sees the walk's outcome and where it went.
 */
export async function walkToStation(context: Parameters<typeof keptWalk>[0], block: "crafting_table" | "furnace", observe?: (outcome: ActOutcome, station: Position) => void): Promise<Position | null> {
  const { inventory } = await context.runtime.status();
  const found = await placedStation(context.runtime, block, stationRange(inventory, block), block === FURNACE ? context.wear?.refusedFurnaces : context.wear?.refusedTables);
  if (found === undefined) return null;
  // Coordinates only: the result is spread into `navigate` and `smelt_item` inputs, which refuse unknown keys (live
  // 2026-10-03: the block's `name` made every walk to a crafting table fail validation).
  const station = { x: found.x, y: found.y, z: found.z };
  // `keptWalk`'s reserve and relaxing, with the walk's outcome shown to `observe` (the last try's is the one that counts).
  const why = `Walk to the ${block.replaceAll("_", " ")} close by to use it.`;
  const walk = (keep: WalkKeep) => act(context, "navigate", { ...station, range: 2, ...walkKeepInput(keep) }, why, undefined, observe && ((outcome) => observe(outcome, station)));
  const refused = await walkRelaxing(context, context.walkKeep ?? NO_KEEP, context.walkCounts ?? [], walk, (result) => result?.status === "failed" && result.detail.startsWith("[NAVIGATION_STOPPED]"));
  return refused === null ? station : null;
}

/** The nearest placed `block` within `range` blocks of her, the cells of `skip` passed over; undefined when none is that close. */
export async function placedStation(runtime: BotRuntime, block: string, range: number, skip?: ReadonlySet<string>): Promise<FoundBlock | undefined> {
  const here = (await runtime.status()).position;
  const found = (await runtime.findBlocks(block, 1 + (skip?.size ?? 0))).find((cell) => skip?.has(cellKey(cell)) !== true);
  return found !== undefined && Math.hypot(found.x - here.x, found.y - here.y, found.z - here.z) <= range ? found : undefined;
}

/** `withTable`: set the carried crafting table down for this batch and pick it up again. */
export async function craft(context: GatherContext, items: readonly ItemCount[], purpose: string, withTable: boolean, spent: Spent, observe?: (outcome: ActOutcome) => void): Promise<GatherResult | null> {
  const now = await loadNow(context, items);
  if (context.signal.aborted) return { status: "stopped" };
  if (now === null) return null;
  const input = { items: now.load.map(({ item, count }) => ({ item_name: item, count })), ...(withTable && { temporary_workstation: true }) };
  const before = now.inventory;
  const materials = describeMaterials(now.load);
  context.progress?.(`crafting ${materials} for ${purpose}`);
  const step = await act(context, "craft_item", input, `Craft ${materials} for ${purpose}.`, undefined, observe);
  // The bag after the craft, read once: what it took and made is told as stock when its materials are (plan 2026-12-23-relation-score-range-a3 Task 6).
  // A read that fails after a stop tells nothing; otherwise it is the error it always was.
  const after = await context.runtime.status().then((status) => status.inventory, (error: unknown) => {
    if (step?.status !== "stopped") throw error;
    return null;
  });
  if (after !== null && context.crafted !== undefined) {
    context.crafted(before, after, await consumedBy(context.runtime, "craft_item", input).catch(() => new Set<string>()));
  }
  if (after !== null && step?.status !== "stopped") spent(before, after);
  return step ?? { status: "done", detail: `crafted ${materials}` };
}
