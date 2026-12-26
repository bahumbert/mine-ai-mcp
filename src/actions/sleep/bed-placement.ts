import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { hasItemFamily } from "../../world/item-families.js";
import { tagsOf } from "../../world/block-tags.js";
import { cellsAround, findViewingSpot, homeGround, homeRank, walkToView, type Footprint, type HomeGround, type ViewWalk, STANDING_SPOT_RADIUS } from "../../world/nearby-placement.js";
import { anyRegionAt, foreignRegionAt } from "../../world/protected-regions.js";
import {
  type FlatPlacementMiss,
  groundMiss,
  placeBlock,
  searchFlatPlacements,
  supportsFlatPlacement,
  type WorldBlock,
} from "../../world/index.js";
import { cellIntersectsPlayerBody } from "../../utils/index.js";

interface BedCandidate {
  readonly foot: Vec3;
  readonly head: Vec3;
  readonly direction: Vec3;
}

/**
 * Why a footprint is no bed site: the flat search's refusals, then the caller's gate (`outside_safe_zone`), then the home
 * rule (`home_refused`: the door's cells, a cut-off passage, a foreign region's cell at home), then, at home, the sight of
 * the floor under its foot (`out_of_sight`).
 */
export type BedPlacementMiss = FlatPlacementMiss | "outside_safe_zone" | "home_refused" | "out_of_sight";

/** What a search that left no footprint to try saw: the footprints searched, and how many each rule refused. */
export interface BedSearchRefusals {
  readonly misses: Record<BedPlacementMiss, number>;
  readonly origins: number;
}

/** A carried bed that did not go down. `no_safe_zone`: footprints exist and `allowed` took none; `no_footprint`: the ground gave none. */
export type RefusedBedPlacement =
  | { kind: "failed"; reason: "placement_failed"; error: string }
  | ({ kind: "failed"; reason: "no_footprint" | "no_safe_zone"; error: string } & BedSearchRefusals);

type BedPlacementResult =
  | { kind: "placed"; block: WorldBlock; foot: Vec3 }
  | { kind: "failed"; reason: "missing_bed"; error: string }
  | RefusedBedPlacement;

interface BedSearch extends BedSearchRefusals {
  /** Each with its rank: the home rank at home (`homeRank`, 0 walled in first), else the away rank (`awayRank`). */
  readonly candidates: (BedCandidate & { readonly tier: number })[];
}

type BedFootprintGate = (foot: Vec3, head: Vec3) => boolean;

const UP = new Vec3(0, 1, 0);
const ORIGIN = new Vec3(0, 0, 0);
const CARDINALS = [new Vec3(0, 0, -1), new Vec3(1, 0, 0), new Vec3(0, 0, 1), new Vec3(-1, 0, 0)];
const BED_SEARCH_RADIUS = 4;
/** The words a refusal text gives each miss, in the order of `BedPlacementMiss`. */
const MISS_WORDS: Record<BedPlacementMiss, string> = {
  unloaded: "unloaded",
  body: "in my body",
  wet: "wet",
  blocked: "blocked",
  unsupported: "without a full block under",
  outside_safe_zone: "outside a safe zone",
  home_refused: "refused at home",
  out_of_sight: "out of sight",
};

/** The beds tag: the game's own grouping of every bed block, one per colour. */
const BEDS_TAG = "beds";
/** The bed item family (`item-families.json`): every bed item, whose members the bot's version lists. */
const BED_FAMILY = "bed";

/** A bed item, by the bed item family of the bot's version; false for no name. */
export function isBedItem(bot: Bot, name?: string | null): boolean {
  return typeof name === "string" && hasItemFamily(bot, name, BED_FAMILY);
}

/** A bed block, by the beds tag of the bot's version; false for no name. */
export function isBedBlock(bot: Bot, name?: string | null): boolean {
  return typeof name === "string" && tagsOf(name, bot.version).includes(BEDS_TAG);
}

/** The flat, supported bed footprints around the bot in the four directions, with each search's own refusals. */
function flatBedFootprints(bot: Bot, maxRadius: number) {
  const searches = CARDINALS.map((direction) => ({
    direction,
    search: searchFlatPlacements(bot, [ORIGIN, direction], maxRadius),
  }));
  const flat = searches.flatMap(({ direction, search }) =>
    search.candidates.map((foot) => ({ foot, head: foot.plus(direction), direction })),
  );
  return { flat, searches: searches.map(({ search }) => search) };
}

/** At home the bed is set down only where its foot's floor is in sight from `body`. */
const footSeen = (ground: HomeGround, body: Vec3, foot: Vec3) => ground.sees(body, foot, foot.offset(0, -1, 0));

/**
 * The away rank of a footprint: 0 where no region holds either cell, 1 where no foreign region does (`place_block` of a bed
 * away from home, as the nearby cells of any block), null where a foreign region holds one. Without `awayTier` every
 * footprint has rank 0, as `sleep` has always had.
 */
function awayRank(bot: Bot, awayTier: boolean, cells: readonly Vec3[]): number | null {
  if (!awayTier) return 0;
  if (cells.every((cell) => anyRegionAt(bot, cell) === null)) return 0;
  return cells.some((cell) => foreignRegionAt(bot, cell) !== null) ? null : 1;
}

/**
 * Describe bed meaning around the generic supported footprint search, summing its refusals over the four directions. The
 * candidates are those `allowed` takes, nearest first; the ones it refuses are counted `outside_safe_zone`, the ones the home
 * rule refuses `home_refused`, the ones at home whose floor the bot does not see `out_of_sight`.
 */
function findBedPlacementCandidates(bot: Bot, maxRadius: number, allowed: BedFootprintGate, awayTier = false): BedSearch {
  const { flat, searches } = flatBedFootprints(bot, maxRadius);
  // At home the bed goes walled in first, then roofed, then in the open plot, then outside (plan 2026-12-21-land-plots-w3
  // Task 14a); a footprint the home rule refuses is not a candidate. Away from home every footprint has rank 0, or the
  // away rank when `awayTier` is set; a footprint it refuses is counted with the caller's refusals.
  const ground = homeGround(bot, bot.entity.position.floored());
  const allowedFlat = flat.filter((candidate) =>
    allowed(candidate.foot, candidate.head) && (ground !== null || awayRank(bot, awayTier, [candidate.foot, candidate.head]) !== null));
  const ranked = allowedFlat.flatMap((candidate) => {
    const cells = [candidate.foot, candidate.head];
    const tier = ground ? homeRank(bot, ground, cells) : awayRank(bot, awayTier, cells);
    return tier === null ? [] : [{ ...candidate, tier }];
  });
  const candidates = ground ? ranked.filter(({ foot }) => footSeen(ground, bot.entity.position, foot)) : ranked;

  return {
    candidates: candidates.sort((left, right) =>
      left.tier - right.tier || bot.entity.position.distanceTo(left.foot) - bot.entity.position.distanceTo(right.foot)),
    misses: {
      ...sumMisses(searches.map((search) => search.misses)),
      outside_safe_zone: flat.length - allowedFlat.length,
      home_refused: allowedFlat.length - ranked.length,
      out_of_sight: ranked.length - candidates.length,
    },
    origins: searches.reduce((total, search) => total + search.origins, 0),
  };
}

/** Whether the bed search of a bot standing at `feet` reaches a footprint at `foot` (`searchFlatPlacements`). */
function bedSearchReaches(feet: Vec3, foot: Vec3): boolean {
  const offset = foot.minus(feet);
  const across = Math.max(Math.abs(offset.x), Math.abs(offset.z));
  return across >= 1 && across <= BED_SEARCH_RADIUS && Math.abs(offset.y) <= 1;
}

/**
 * The flat footprints the bot's body is on now. The flat search takes none of them, but a bed fits there once the bot has
 * stepped off: in a small room they can be the only ones, so the walk into sight counts them (run vg1).
 */
function footprintsUnderBody(bot: Bot): BedCandidate[] {
  const body = bot.entity.position;
  // The body reaches no farther than the cells beside its own column, so such a footprint has its foot within 2 of it.
  return [...cellsAround(body.floored(), 2, 1)].flatMap((foot) => CARDINALS.flatMap((direction) => {
    const cells = [foot, foot.plus(direction)] as const;
    const under = cells.some((cell) => cellIntersectsPlayerBody(cell, body)) && cells.every((cell) => groundMiss(bot, cell) === null);
    return under ? [{ foot, head: cells[1], direction }] : [];
  }));
}

/**
 * The few steps before the bed is put down at home: to a spot that sees a walled-in footprint when none is in sight from
 * here; then, unless a roofed one is in sight, to a spot that sees a roofed footprint open to the plot; then, with still
 * nothing to take, to a spot that sees any footprint.
 */
async function walkBedIntoSight(bot: Bot, allowed: BedFootprintGate, walk: ViewWalk, signal?: AbortSignal): Promise<void> {
  const ground = homeGround(bot, bot.entity.position.floored());
  if (ground === null) return;
  const here = () => findBedPlacementCandidates(bot, BED_SEARCH_RADIUS, allowed).candidates;
  if (here().some(({ tier }) => tier === 0)) return;
  const around = [...flatBedFootprints(bot, BED_SEARCH_RADIUS + STANDING_SPOT_RADIUS).flat, ...footprintsUnderBody(bot)]
    .filter(({ foot, head }) => allowed(foot, head));
  const spotSeeing = (takes: (cells: readonly [Vec3, Vec3]) => boolean) => {
    const footprints: Footprint[] = around.flatMap(({ foot, head }) =>
      takes([foot, head]) ? [{ cells: [foot, head], seenFrom: (body: Vec3) => footSeen(ground, body, foot) }] : []);
    return findViewingSpot(bot, ground, footprints, bedSearchReaches);
  };
  // The roof is asked first: a column scan, far cheaper than the home rule.
  await walkToView(spotSeeing((cells) => cells.every((cell) => ground.underRoof(cell)) && homeRank(bot, ground, cells) === 0), walk, signal);
  // Unless a roofed footprint is in sight already, a spot that sees a roofed one open to the plot comes next.
  if (!here().some(({ tier }) => tier <= 1)) {
    await walkToView(spotSeeing((cells) => cells.every((cell) => ground.underRoof(cell)) && homeRank(bot, ground, cells) === 1), walk, signal);
  }
  // A roofed spot no route reaches must not hide ground the bot can walk to.
  if (here().length === 0) await walkToView(spotSeeing((cells) => homeRank(bot, ground, cells) !== null), walk, signal);
}

function sumMisses(parts: readonly Record<FlatPlacementMiss, number>[]): Record<FlatPlacementMiss, number> {
  const total: Record<FlatPlacementMiss, number> = { unloaded: 0, body: 0, wet: 0, blocked: 0, unsupported: 0 };
  for (const part of parts) for (const miss of Object.keys(total) as FlatPlacementMiss[]) total[miss] += part[miss];
  return total;
}

/**
 * "12 blocked, 3 without a full block under, 1 unloaded": the refusals that happened, largest first. `awayTier` (a
 * `place_block` of a bed): the footprints another owner's region holds are "in another owner's region", not "outside a
 * safe zone", which is the `sleep` gate's word.
 */
export function describeBedMisses(misses: Record<BedPlacementMiss, number>, awayTier = false): string {
  return (Object.keys(misses) as BedPlacementMiss[])
    .filter((miss) => misses[miss] > 0)
    .sort((left, right) => misses[right] - misses[left])
    .map((miss) => `${misses[miss]} ${miss === "outside_safe_zone" && awayTier ? "in another owner's region" : MISS_WORDS[miss]}`)
    .join(", ");
}

/**
 * The refusal of a search that found no footprint: what failed around the bot, and the next action (`call <action> again`).
 * The place where a bed may go is named for `sleep` as a safe zone, for `place_block` as the ground outside other owners'
 * regions (`awayTier`).
 */
function noFootprintError(search: BedSearch, radius: number, action: string, awayTier: boolean): string {
  const where = awayTier
    ? `outside other owners' regions`
    : `inside a safe zone (a protected region you may build in, not your own farm, pen or warehouse plot)`;
  return (
    `No nearby supported 2-block flat ground found to place a bed (of ${search.origins} footprints within ${radius} blocks ` +
    `along each axis and 1 up or down: ${describeBedMisses(search.misses, awayTier)}): go_to two dry clear cells side by side on ` +
    `full blocks ${where}, and call ${action} again.`
  );
}

/** The failure of a search with nothing left to try: the gate's refusal when the ground gave footprints, else the ground's. */
function noCandidateFailure(search: BedSearch, radius: number, action: string, awayTier: boolean): RefusedBedPlacement {
  const { origins, misses } = search;
  const refused = misses.outside_safe_zone > 0 || misses.home_refused > 0 || misses.out_of_sight > 0;
  // Refusals by the home rule and by sight happen only in the bot's own home, where it may walk; the away gate's refusal
  // (another owner's region) is named with its next step.
  const next = [
    misses.home_refused > 0 &&
      ` At home a bed never goes by the door or where it would cut a room off: step further inside, or to another part of your home, and call ${action} again.`,
    misses.out_of_sight > 0 &&
      ` At home a bed is not put where you cannot see, through a wall or a shut door: walk to where you can see free ground (through a door) and call ${action} again.`,
    awayTier && misses.outside_safe_zone > 0 &&
      ` Another owner's region holds that ground: walk out of it and call ${action} again.`,
  ].filter(Boolean).join("");
  const error = refused
    ? `No bed footprint within ${radius} blocks is allowed (of ${origins}: ${describeBedMisses(misses, awayTier)}).${next}`
    : noFootprintError(search, radius, action, awayTier);
  return { kind: "failed", reason: refused ? "no_safe_zone" : "no_footprint", error, origins, misses };
}

/** What a caller other than `sleep` changes in a bed placement: the item, the action named in refusals, the away rank. */
export interface BedPlacementOptions {
  /** The bed item by its exact name; any carried bed when absent. */
  readonly itemName?: string;
  /** The action the refusal texts tell the caller to call again; `sleep` when absent. */
  readonly action?: string;
  /** Away from home, the footprints ranked as `place_block` ranks the nearby cells (`awayRank`). */
  readonly awayTier?: boolean;
}

/**
 * Select a carried bed and try the nearest valid bed footprints. `onPlacementSent` hears each footprint (foot and head)
 * and the bed item's name right before the placement packet goes out, so a caller cut off after it knows where its bed
 * may stand and which bed it was; a footprint abandoned before the send is never announced. `allowed` refuses footprints
 * before the nearest 8 are chosen. With `walk`, a bot at home takes a few steps once when the ground worth taking is out of
 * sight. `options` lets `place_block` place a bed by the same rule (see `BedPlacementOptions`).
 */
export async function placeCarriedBed(
  bot: Bot,
  signal?: AbortSignal,
  onPlacementSent?: (cells: readonly Vec3[], itemName: string) => void,
  allowed: BedFootprintGate = () => true,
  walk?: ViewWalk,
  options: BedPlacementOptions = {},
): Promise<BedPlacementResult> {
  const { itemName, action = "sleep", awayTier = false } = options;
  const carriedBed = () => bot.inventory.items().find((item) => (itemName ? item.name === itemName : isBedItem(bot, item.name)));
  if (carriedBed() && walk) await walkBedIntoSight(bot, allowed, walk, signal);
  // Read after the walk: the stack may have moved on the way.
  const bedItem = carriedBed();
  if (!bedItem) return { kind: "failed", reason: "missing_bed", error: "No bed found in inventory to place." };

  const search = findBedPlacementCandidates(bot, BED_SEARCH_RADIUS, allowed, awayTier);
  const { candidates } = search;
  if (candidates.length === 0) return noCandidateFailure(search, BED_SEARCH_RADIUS, action, awayTier);

  let lastError = "The expected bed did not appear after placement.";
  for (const candidate of candidates.slice(0, 8)) {
    signal?.throwIfAborted();
    const support = bot.blockAt(candidate.foot.offset(0, -1, 0));
    if (!support || !supportsFlatPlacement(support)) continue;

    const result = await placeBlock(bot, {
      item: bedItem,
      support,
      face: UP,
      // Mineflayer can use either half, but the head avoids re-deriving the
      // other half from version-specific bed-state metadata.
      expectedCells: [candidate.head, candidate.foot],
      matches: (block) => isBedBlock(bot, block.name),
      lookDirection: candidate.direction,
      signal,
      onSent: () => onPlacementSent?.([candidate.foot, candidate.head], bedItem.name),
    });
    if (result.kind === "placed") return { kind: "placed", block: result.block, foot: candidate.foot };
    lastError = result.error;
  }

  const where = awayTier
    ? `outside other owners' regions`
    : `a safe zone: a protected region you may build in, not your own farm, pen or warehouse plot; or a closed pocket`;
  return {
    kind: "failed",
    reason: "placement_failed",
    error: `Failed to place bed in nearby candidate locations: ${lastError}; move to another spot a bed may go (${where}) and call ${action} again.`,
  };
}
