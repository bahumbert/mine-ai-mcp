import { bucketAvailable } from "../../navigation/mineflayer/water-landing.js";
import { readNavigationPolicy } from "../../survival/state/navigation-policy.js";
import { readCriticalHealth } from "../../survival/state/combat-policy.js";
import { bodyAttribute, bodyFallRule, fallBudget } from "../../world/fall-damage.js";
import { createDarkStepPrice } from "./dark-step-price.js";
/**
 * The production movement policy: what the bot may dig, place, or step on,
 * and what each costs, answered with Mineflayer's own knowledge of blocks,
 * tools, and dig times.
 *
 * On top of the generic defaults in `movements/policy.ts` this adds the
 * protected crops, the blocks to avoid stepping on, Baritone's rule for
 * breaks that would let liquid into the route, harvest-tool selection, and
 * the terrain penalty that stops a walking bot from tunnelling through walls
 * to save a corner.
 */
import type { Bot } from "mineflayer";
import { lavaSpreadsIntoBody, lavaTouchesBody } from "../../world/lava-flow.js";
import { occupiedCell } from "../../world/placement.js";
import { farmlandStateIds } from "../../world/farmland.js";
import { quickestToolTicks, selectHarvestTool } from "./harvest-tool.js";
export { selectHarvestTool };
import { blockClass } from "./world.js";
import { DEFAULT_SCAFFOLD_BLOCKS } from "../../survival/policy/contract.js";
import type { MovementPolicy, PolicyDecision } from "../movements/policy.js";
import { BREAK_UNDER_WATER, LAVA_SPREAD_REASON, createMovementPolicy } from "../movements/policy.js";
import { NO_RESERVE, scaffoldSelection } from "./scaffold-item.js";
import { MAXIMUM_BUCKET_DROP, TRAIT_DAMAGING, TRAIT_LAVA } from "../world/block-geometry.js";
export { MAXIMUM_BUCKET_DROP } from "../world/block-geometry.js";
import { feetAtSea, isDeepOpenWater, waterAtOf, type WaterAt } from "../world/deep-water.js";
import { packKey, type BlockObservation, type WorldView } from "../world/world.js";
import { ALLOWED_STEP, TERRAIN_BREAK_PENALTY, createBreakRules, opensOnlyIntoFlowingWater } from "./break-rules.js";
import { createRegionRefusal } from "./region-refusal.js";
import { stateCount } from "./break-plans.js";
import type { MineflayerMovementPolicyOptions } from "./movement-policy-options.js";
export type { CellKeys, MineflayerMovementPolicyOptions } from "./movement-policy-options.js";
export { TERRAIN_BREAK_PENALTY };
export { BREAK_UNDER_WATER };

/** The only carried blocks standard navigation may spend to create a route: the cheap, plentiful block of each terrain. */
export const STANDARD_SCAFFOLD_ITEMS = DEFAULT_SCAFFOLD_BLOCKS;

export { fallbackScaffoldItem, isFallbackScaffoldBlock, isRouteBuildingItem, logScaffoldItem, placesStandingCube, preferredScaffoldItem, scaffoldBlockNames } from "./scaffold-item.js";
export { openRegionKey, regionsLeftShut } from "../../world/protected-regions.js";

const ROUTE_PROTECTED_CROPS = [
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "melon_stem",
  "pumpkin_stem",
  "attached_melon_stem",
  "attached_pumpkin_stem",
  "torchflower_crop",
  "pitcher_crop",
  "sweet_berry_bush",
  "nether_wart",
  "cocoa",
] as const;
const AVOID_BLOCKS = ["fire", "soul_fire", "lava", "bubble_column"] as const;

/**
 * A route never sets off across deep open water (owner, 2026-10-02 and 2026-10-04: never cross deep ocean without a
 * boat; `navigate` crosses it by boat). The bot already out on it may swim anywhere, so the way back is never closed.
 */
export const DEEP_WATER_REASON = "deep open water: crossed by boat, never swum";

/** Why a placement is refused in a cell of `scaffoldRefusedCells`. */
export const SCAFFOLD_REFUSED_REASON = "a cell kept for the structure's own block";

/** The refusal of a placement in one of the cells the caller keeps for its own blocks, else null. */
function keptCellRefusal(kept: ReadonlySet<number> | undefined, x: number, y: number, z: number): PolicyDecision | null {
  return kept?.has(packKey(x, y, z)) ? { kind: "prohibited", reason: SCAFFOLD_REFUSED_REASON } : null;
}

/**
 * The ordinary unassisted fall limit, quoted by view_status. Escapes may retry
 * a longer dry fall only after free routes fail and the live health budget admits it.
 */
export const DEFAULT_MAXIMUM_DROP = 3;

/** The step decisions, shared: search asks about every cell it could stand in, and the answer names no cell. */
const DEEP_WATER_STEP: PolicyDecision = { kind: "prohibited", reason: DEEP_WATER_REASON };
const AVOIDED_STEP: PolicyDecision = { kind: "prohibited", reason: "movement policy avoids this block" };
/** Lava beside or above the cell flows into it on its next update; an escape leg prices this instead (`relaxedForEscape`). */
const LAVA_SPREAD_STEP: PolicyDecision = { kind: "prohibited", reason: LAVA_SPREAD_REASON };
const AVOIDED_BITS = TRAIT_DAMAGING | TRAIT_LAVA;

/** The blocks a route may not stand in, by state id: the avoided blocks' every state, set once per policy. */
function avoidedStateTable(bot: Bot): Uint8Array {
  // Search asks about every cell a route could stand in, so the blocks to
  // avoid are known by state id, which is what an observation carries.
  const avoidedStates = new Uint8Array(stateCount(bot.registry));
  for (const name of AVOID_BLOCKS) {
    const block = bot.registry.blocksByName[name];
    if (!block) continue;
    for (let stateId = block.minStateId; stateId <= block.maxStateId; stateId += 1) avoidedStates[stateId] = 1;
  }
  return avoidedStates;
}

/** Whether the bot itself is out on deep water, read once per cell it stands in (search asks of every step). */
function seaWatch(bot: Bot): (world: WorldView) => boolean {
  let seaCell = "";
  let seaAnswer = false;
  return (world) => {
    const feet = bot.entity.position.floored();
    const key = `${feet.x},${feet.y},${feet.z}`;
    if (key !== seaCell) {
      seaCell = key;
      seaAnswer = feetAtSea((x, y, z) => world.blockAt(x, y, z), feet);
    }
    return seaAnswer;
  };
}

/** The deep-water reader over a world view. */
const waterIn = (world: WorldView): WaterAt => waterAtOf((x, y, z) => world.blockAt(x, y, z));

/** Build the movement policy used by production and scenarios; only its scaffold choice is live. */
export function createMineflayerMovementPolicy(
  bot: Bot,
  options: MineflayerMovementPolicyOptions = {},
): MovementPolicy {
  const allowDoors = options.allowDoors ?? true;
  const allowParkour = options.allowParkour ?? true;
  const scaffolding = options.scaffolding ?? true;
  const protectedScaffolds = options.protectedScaffoldNames instanceof Set ? options.protectedScaffoldNames : new Set(options.protectedScaffoldNames ?? []);
  const avoidedStates = avoidedStateTable(bot);
  const { ownRegionEscape, regionRefusal } = createRegionRefusal(bot, options);
  const { priceBreak, confirmBreak, evaluateBreak } = createBreakRules(bot, options, ROUTE_PROTECTED_CROPS, regionRefusal);
  const allowDeepWater = options.allowDeepWater ?? false;
  const atSea = seaWatch(bot);
  // Whether a route may stand in or on a cell: damaging, lava, or a block to
  // avoid. Search asks this of every arrival, so it is the observation's
  // bits and one table read.
  const avoids = (observation: BlockObservation): boolean =>
    (observation.bits & AVOIDED_BITS) !== 0 ||
    (observation.kind === "loaded" && avoidedStates[observation.stateId] === 1);
  const policy = createMovementPolicy({
    noLandingOn: options.farmlandLanding === "allow" ? new Set<number>() : farmlandStateIds(bot),
    allowDigging: options.allowDigging ?? true,
    allowPlacing: scaffolding,
    allowDoors,
    allowParkour,
    allowDiagonalAscend: options.allowDiagonalAscend ?? true,
    allowSprinting: options.allowSprinting ?? true,
    maximumDrop: options.maximumDrop ?? DEFAULT_MAXIMUM_DROP,
    placementPenalty: options.placementPenalty ?? 20,
    priceBreak,
    confirmBreak,
    evaluateBreak,
    quickestToolTicks: (observation) => observation.kind === "unloaded"
      ? Number.POSITIVE_INFINITY : quickestToolTicks(bot, blockClass(bot).fromStateId(observation.stateId, 0)),
    decidePlace: (x, y, z) => {
      const inRegion = regionRefusal(x, y, z) ?? keptCellRefusal(options.scaffoldRefusedCells, x, y, z);
      if (inRegion !== null) return inRegion;
      // The route moves our own body before placing; other bodies are live obstacles.
      const reason = occupiedCell(bot, { x, y, z }, bot.entity.id);
      return reason ? { kind: "prohibited", reason } : ALLOWED_STEP;
    },
    decideStep: (x, y, z, world) => {
      // The cell itself and the one it stands on.
      for (let dy = 0; dy >= -1; dy -= 1) {
        const observation = world.blockAt(x, y + dy, z);
        if (avoids(observation)) return AVOIDED_STEP;
      }
      if (lavaSpreadsIntoBody(world, x, y, z, bot.game.dimension)) return LAVA_SPREAD_STEP;
      if (!allowDeepWater && isDeepOpenWater(waterIn(world), x, y, z) && !atSea(world)) return DEEP_WATER_STEP;
      return ALLOWED_STEP;
    },
  });
  // Read scaffold stock per search, so spending one stack replans onto the next.
  // Freezing it once stranded a lava bridge on the last netherrack with sixteen
  // cobblestone unused. The model's digging and bucket choices likewise stay live:
  // routes obey the policy as it stands when asked.
  return Object.freeze({
    ...policy,
    hurtingDropNow: () => hurtingDropSnapshot(bot), darkStepPrice: createDarkStepPrice(bot),
    ...(ownRegionEscape !== undefined && { ownRegionEscape }),
    opensOnlyIntoFlowingWater: (x: number, y: number, z: number, world: WorldView) => opensOnlyIntoFlowingWater(world, x, y, z),
    touchesLava: (x: number, y: number, z: number, world: WorldView) => lavaTouchesBody(world, x, y, z),
    get allowDownward() {
      return readNavigationPolicy(bot).dig_straight_down;
    },
    get maximumBucketDrop() {
      return readNavigationPolicy(bot).bucket_drops && bucketAvailable(bot) ? MAXIMUM_BUCKET_DROP : 0;
    },
    get scaffold() {
      return scaffoldSelection(bot, protectedScaffolds, options.reservedScaffoldCounts ?? NO_RESERVE, scaffolding, options.scaffoldFallback ?? false);
    },
  });
}
/** Read health, danger line and fall attributes together at search or takeoff. */
function hurtingDropSnapshot(bot: Bot) {
  const health = bot.health;
  const criticalHealth = readCriticalHealth(bot);
  const maxHealth = bodyAttribute(bot, "maxHealth", "generic.max_health");
  return { health, criticalHealth, budget: fallBudget(health, criticalHealth), rule: bodyFallRule(bot), maxHealth };
}
