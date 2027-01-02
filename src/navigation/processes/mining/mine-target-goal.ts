// Resolve mining targets into work goals and the stances that can complete them.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { asVec3, cellKey } from "../../../utils/index.js";
import { FULL_AIR_TICKS } from "../../../world/air-supply.js";
import { STANDING_EYE_HEIGHT, visibleBlockAim } from "../../../world/block-visibility.js";
import { sourceInSight, USE_RAY_REACH } from "../../../world/liquid.js";
import { excavateGoal, type StanceBreathReport } from "../../goals/excavate.js";
import { anyGoal, exactBlockGoal, itemPickupGoal, nearGoal, occupyGoal,
  type BlockPosition, type Goal, type MovementPolicy } from "../../index.js";
import { breathesUnderWater } from "../../mineflayer/observed-player.js";
import { liveBlockReader, observeMineflayerBlock } from "../../mineflayer/world.js";
import { breathRefusalReason, columnToDig, DIG_REACH, digOutlastsBreath } from "../../movements/excavation.js";
import type { DigContext } from "../../movements/policy.js";
import type { WorldView } from "../../world/world.js";
import { eyesWetStandingAt } from "../../search/dig-context.js";
import { isSafeSupport, isWater } from "../../world/block-geometry.js";
import { admitsDive, openWaterSurface } from "../../world/swimming.js";
import { waterMiningStance } from "../../world/water.js";
import { CAST_REACH } from "./cast-obsidian.js";
import { isDirectlyAbove, WORKING_OFFSETS } from "./drowned-target.js";
import type { MineAnticipatedDropTarget, MineBlockTarget, MineDropTarget,
  MinePoolTarget, MineSettlingDropTarget, MineTarget, MineWaterTarget } from "./mine-process.js";

/**
 * How many of a pool's sources its goal offers as lips to stand beside. The
 * search prices every branch of a composite goal at every node, and the
 * sources are nearest-first, so a lake of two hundred cells would put its
 * whole surface on the hot path to describe the same near edge.
 */
const POOL_GOAL_LIPS = 8;

/** Whether the live target exposes a dig face from this working eye position. */
export function targetInSight(bot: Bot, eye: Vec3, position: BlockPosition): boolean {
  const block = bot.blockAt(asVec3(position));
  return (
    block !== null &&
    visibleBlockAim(bot.world, eye, position, DIG_REACH, observeMineflayerBlock(block).collisionShapes) !== null
  );
}

/**
 * Whether an in-place dig of the target can start where the body is: carried by ground or water, in a working cell, with
 * a face in sight. Working cells may be reached by swimming, so requiring ground would leave a swimmer arrived for ever.
 */
export function breaksFromHere(bot: Bot, target: MineBlockTarget, movements: MovementPolicy): boolean {
  if (!bot.entity.onGround && Reflect.get(bot.entity, "isInWater") !== true) return false;
  const feet = bot.entity.position.floored();
  return workingCells(bot, target, movements).some((cell) => cellKey(cell) === cellKey(feet)) &&
    targetInSight(bot, bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0), target.position);
}

/** Whether the body stands in water it cannot mine from, so even a target the route may break is worked in place. */
export function waterStanceNeedsPreparation(bot: Bot): boolean {
  const feet = bot.entity.position.floored();
  const read = liveBlockReader(bot);
  return isWater(read(feet.x, feet.y, feet.z)) && !waterMiningStance(read, feet, bot.entity.onGround);
}

/** A stable target identity for refresh notifications and route revalidation. */
export function targetIdentity(target: MineTarget): string {
  switch (target.kind) {
    case "block":
      return `block:${cellKey(target.position)}:avoid=${[...target.excludedStances].join(";")}`;
    case "drop":
      return `drop:${target.entityId}`;
    case "anticipated_drop":
      return `anticipated:${cellKey(target.position)}`;
    case "settling_drop":
      return `settling:${target.entityId}`;
    case "water":
      return `water:${cellKey(target.position)}:avoid=${[...target.excludedStances].join(";")}`;
    case "pool":
      return `pool:${cellKey(target.position)}:avoid=${[...target.excludedStances].join(";")}`;
  }
}

/** Drops take precedence over further block excavation. */
export function isDropTarget(
  target: MineTarget,
): target is MineDropTarget | MineAnticipatedDropTarget | MineSettlingDropTarget {
  return target.kind === "drop" || target.kind === "anticipated_drop" || target.kind === "settling_drop";
}

/**
 * Adjacent working cells with dry headroom or a budgeted, supported open-water dive.
 * The goal and the physical dig use the same cells. A stance found occluded
 * after arrival is excluded so the route can select another approach. A cell whose
 * eyes would be under water while the dig outlasts a breath is no working cell;
 * `onBreathRefusal` is told why.
 */
export function workingCells(
  bot: Bot,
  target: MineBlockTarget,
  movements: MovementPolicy,
  onBreathRefusal?: (reason: string) => void,
): readonly BlockPosition[] {
  const position = target.position;
  const read = liveBlockReader(bot);
  return WORKING_OFFSETS.map((offset) => ({
    x: position.x + offset.x, y: position.y + offset.y, z: position.z + offset.z,
  })).filter((cell) => {
    // Obsidian takes longer than a breath when the eye is submerged. A pickup
    // may dip into its hole; the next mining stance must return to the surface.
    const head = read(cell.x, cell.y + 1, cell.z);
    if (head.kind !== "loaded" || target.excludedStances.has(cellKey(cell))) return false;
    // The cell over the target is a working cell only while its own cell holds water: a dry one stands on the target.
    if (isDirectlyAbove(cell, position) && !isWater(read(cell.x, cell.y, cell.z))) return false;
    if (!isWater(head)) return true;
    if (!movements.allowSwimming || !isSafeSupport(read(cell.x, cell.y - 1, cell.z))) return false;
    const surface = openWaterSurface(read, cell);
    if (!surface) return false;
    const world = { blockAt: read, revision: 0, subscribe: () => () => {} };
    const digContext = {
      submergedAtEyes: true, onGround: true, aquaAffinity: false, effects: {},
      breathesUnderWater: breathesUnderWater(bot), eyesWetStanding: eyesWetStandingAt(read, cell),
    };
    const dig = { world, policy: movements, position, digContext };
    // The in-place break refuses such a dig from this cell, so it is no stance to walk to.
    if (refusedForBreath(dig, onBreathRefusal)) return false;
    // Filter impossible work at full air. The runtime checks current air before the actual dig.
    return admitsDive(read, cell, { origin: surface, airTicks: FULL_AIR_TICKS }, digTicks(dig, position) + 20);
  });
}

/** One target dug from one working cell's stance. */
interface WorkingCellDig {
  readonly world: WorldView;
  readonly policy: MovementPolicy;
  readonly position: BlockPosition;
  readonly digContext: DigContext;
}

/** The ticks of one cell's dig with the tool the policy picks for it. */
function digTicks({ world, policy, digContext }: WorkingCellDig, at: BlockPosition): number {
  const block = world.blockAt(at.x, at.y, at.z);
  return policy.digTimeEstimator.estimate(block, policy.evaluateBreak(block, at, world).tool, digContext);
}

/** Whether the dig, its falling column included, outlasts a breath from this stance; `onRefusal` is told why. */
function refusedForBreath(dig: WorkingCellDig, onRefusal?: (reason: string) => void): boolean {
  if (!dig.digContext.eyesWetStanding) return false;
  const cells = columnToDig(dig.world, dig.position) ?? [dig.position];
  const ticks = cells.reduce((sum, at) => sum + digTicks(dig, at), 0);
  if (!digOutlastsBreath(dig.digContext, ticks)) return false;
  // Equal refusals are counted together by the scan, so the words name no cell.
  onRefusal?.(breathRefusalReason(dig, cells, ticks, "its dig"));
  return true;
}

/** Cast from above the source, after climbing out of any preceding mining hole. */
export function castStance(target: MinePoolTarget, feet: BlockPosition): boolean {
  return (
    !target.excludedStances.has(cellKey(feet)) &&
    target.sources
      .slice(0, POOL_GOAL_LIPS)
      .some((source) => feet.y > source.y && asVec3(feet).distanceTo(asVec3(source)) <= CAST_REACH)
  );
}

/** A recovery stance must see the poured source and must not have failed before. */
export function waterStance(bot: Bot, target: MineWaterTarget, feet: BlockPosition): boolean {
  return (
    !target.excludedStances.has(cellKey(feet)) &&
    sourceInSight(bot, new Vec3(feet.x + 0.5, feet.y + STANDING_EYE_HEIGHT, feet.z + 0.5), asVec3(target.position))
  );
}

/** The work or arrival represented by one live target; `report` hears what the breath limit said of a digging stance. */
export function mineTargetGoal(bot: Bot, target: MineTarget, movements: MovementPolicy, report?: StanceBreathReport): Goal {
  if (target.kind === "drop") return itemPickupGoal({ id: target.entityId });
  if (target.kind === "anticipated_drop" || target.kind === "settling_drop") return occupyGoal(target.position, 2);
  if (target.kind === "water") {
    const approach = nearGoal(target.position, USE_RAY_REACH + STANDING_EYE_HEIGHT);
    return {
      resolve(observation) {
        const goal = approach.resolve(observation);
        if (goal.kind !== "active") return goal;
        return {
          ...goal,
          revision: targetIdentity(target),
          isSatisfied: (node) => waterStance(bot, target, node.feet),
        };
      },
    };
  }
  // A pool is poured on from beside it, and every source of it will do, so the
  // route takes the cheapest lip rather than the one nearest the scan.
  if (target.kind === "pool") {
    const approach = anyGoal(target.sources.slice(0, POOL_GOAL_LIPS).map((source) => nearGoal(source, CAST_REACH)));
    return {
      resolve(observation) {
        const goal = approach.resolve(observation);
        if (goal.kind !== "active") return goal;
        return {
          ...goal,
          revision: targetIdentity(target),
          isSatisfied: (node) => castStance(target, node.feet),
        };
      },
    };
  }
  // A target the route may not break cannot be reached by standing in it: the
  // flood rule refuses the break that would clear the way. Stand in a cell
  // that touches it and let the loop seal it and break it from there.
  if (!target.routeMayBreak) return anyGoal(workingCells(bot, target, movements).map(exactBlockGoal));
  return excavateGoal(target.position, report);
}
