// Loaded working stances and interruptible excavation for the preparation window.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { anyGoal, bodyDependsOnBlock, cellsWithin, DIG_REACH, exactBlockGoal, heldByBlockAt,
  isDry, isHeadPassable, isPassable, type BreakBlockInPlaceOptions, type Goal, type MovementPolicy,
  type NavigationRuntime, type WorldView } from "../../../navigation/index.js";
import type { Position3 } from "../../../utils/index.js";
import { observedEyeHeight, visibleBlockAim } from "../../../world/block-visibility.js";
import { cloudExposure, dragonDanger, readDragonBreathHazards, type DragonCloud } from "../../../world/dragon-hazards.js";
import { dragonPhase } from "../../../world/end-fight.js";
import { footprintColumns } from "../../../world/player-physics.js";
import type { PerchObservation } from "../../perception/combat/perch.js";
import { positionWorld, standingCell } from "../../positioning/combat/geometry.js";
import type { Facts } from "../../state/answered.js";

type MoveResult = { kind: "arrived" } | { kind: "changed" } | { kind: "failed"; reason: string };
interface DigContext {
  readonly bot: Bot;
  readonly navigation: NavigationRuntime;
  readonly movements: MovementPolicy;
  readonly footingNeeded: () => boolean;
}
interface PreparationContext extends DigContext {
  readonly observation: PerchObservation;
  readonly move: (goal: Goal, signal: AbortSignal, changed: () => boolean, movements: MovementPolicy) => Promise<MoveResult>;
  readonly recordDecision: (facts: Facts) => void;
}

/** Use the primitive's face order and reject its face-less vertical shortcut. */
function stanceAim(bot: Bot, world: WorldView, target: Vec3, feet: Vec3, clouds: readonly DragonCloud[]): Vec3 | null {
  const cell = feet.floored(), read = (x: number, y: number, z: number) => world.blockAt(x, y, z);
  const block = read(target.x, target.y, target.z);
  if (block.kind !== "loaded" || block.collisionShapes.length === 0 ||
    (cell.x === target.x && cell.z === target.z && (target.y > cell.y || target.y === cell.y - 1)) ||
    ![...footprintColumns(feet)].some(({ x, z }) => standingCell(world, new Vec3(x, cell.y, z))) || heldByBlockAt(read, feet) !== true ||
    bodyDependsOnBlock(feet, false, target, read) || clouds.some(cloud => cloudExposure(cloud, feet, 1.3) > 0)) return null;
  for (const { x, z } of footprintColumns(feet)) {
    const body = world.blockAt(x, cell.y, z), head = world.blockAt(x, cell.y + 1, z);
    if (!isDry(body) || !isPassable(body) || !isDry(head) || !isHeadPassable(head)) return null;
  }
  const eye = feet.offset(0, observedEyeHeight(bot.entity), 0);
  const aim = visibleBlockAim(positionWorld(world), eye, target, DIG_REACH, block.collisionShapes);
  return aim && eye.distanceTo(aim) <= 4.5 ? aim : null;
}

/** Enumerate geometry around the observed block, independent of the retained passage or initial root. */
export function perchSightlineStances(bot: Bot, world: WorldView, obstruction: Vec3, clouds: readonly DragonCloud[]): Vec3[] {
  return cellsWithin(obstruction, 4.5 + observedEyeHeight(bot.entity) + Math.sqrt(3))
    .map(cell => new Vec3(cell.x, cell.y, cell.z))
    .filter(cell => stanceAim(bot, world, obstruction, cell.offset(0.5, 0, 0.5), clouds) !== null);
}

/** Observe the first physical hit, retaining the old invalid/null-ray outcomes. */
async function sightlineHit(bot: Bot, point: Vec3) {
  await bot.lookAt(point, true);
  const eye = bot.entity.position.offset(0, observedEyeHeight(bot.entity), 0), ray = point.minus(eye), length = ray.norm();
  if (length === 0) return null;
  const hit = bot.world.raycast(eye, ray.scaled(1 / length), length) as
    { position?: Vec3; intersect?: Vec3 } | null;
  if (!hit) return null;
  if (!hit.position || !hit.intersect) return { invalid: true } as const;
  return { position: hit.position, distance: eye.distanceTo(hit.intersect) };
}

/** Preserve explicit observations when neither the occupied pose nor a loaded working stance is usable. */
function unreachable(position: Vec3, distance: number): MoveResult {
  if (distance <= 4.5) return { kind: "failed", reason: `[PERCH_SIGHTLINE_NO_SAFE_STANCE] Obstruction at ${position} intersects the sightline ${distance.toFixed(2)} blocks from the eye, but no loaded, supported, dry working stance with a safe visible face is available. Re-observe the terrain before clearing it.` };
  return { kind: "failed", reason: `[PERCH_SIGHTLINE_OUT_OF_REACH] Obstruction at ${position} intersects the sightline ${distance.toFixed(2)} blocks from the eye, beyond the 4.50 block digging reach. Move closer before clearing it.` };
}
const INVALID_RAY: MoveResult = { kind: "failed", reason: "[PERCH_RAYCAST_INVALID] The sightline ray did not identify a loaded block position and intersection; reload the staging terrain before digging." };

/** The shared excavation watch owns only its listener; the primitive owns and releases its physical hold. */
export async function digPerchSightline(context: DigContext, position: Vec3, signal: AbortSignal, changed: () => boolean,
  admitDig?: BreakBlockInPlaceOptions["admitDig"]): Promise<MoveResult> {
  const stop = new AbortController();
  const watch = () => { if (changed() || context.footingNeeded()) stop.abort("Perch excavation observations changed"); };
  context.bot.on("physicsTick", watch);
  try {
    watch();
    if (stop.signal.aborted) return { kind: "changed" };
    const dug = await context.navigation.breakBlockInPlace({ position, movements: context.movements,
      signal: AbortSignal.any([signal, stop.signal]), ...(admitDig && { retainSupport: true, admitDig }) });
    if (admitDig) {
      signal.throwIfAborted();
      if (stop.signal.aborted) return { kind: "changed" };
    }
    return dug.status === "broken" ? { kind: "arrived" } : { kind: "failed", reason: dug.reason };
  } catch (error) {
    signal.throwIfAborted();
    if (stop.signal.aborted) return { kind: "changed" };
    throw error;
  } finally { context.bot.off("physicsTick", watch); }
}

/** Active pursuit retains its old reach refusal and never selects a preparation stance. */
export async function clearPerchSightline(context: DigContext, point: Vec3, signal: AbortSignal, changed: () => boolean): Promise<MoveResult> {
  const hit = await sightlineHit(context.bot, point);
  if (!hit) return { kind: "changed" };
  if ("invalid" in hit) return INVALID_RAY;
  if (hit.distance > 4.5) return unreachable(hit.position, hit.distance);
  return digPerchSightline(context, hit.position, signal, changed);
}

/** Diagnostics are observational, including when a recorder fails. */
function report(context: PreparationContext, details: Facts): void {
  try { context.recordDecision({ boundary: "dragon_perch", reason: "preparation_sightline",
    targetId: context.observation.targetId, atMs: Date.now(), details }); } catch { /* Observation cannot own the body. */ }
}

/** Record coordinates as values rather than retaining a mutable entity position. */
function coordinates(point: Position3) { return { x: point.x, y: point.y, z: point.z }; }

/** Join the server-observed result to a fresh window ray without adding a timer or owning another effect. */
function reportDigResult(context: PreparationContext, point: Vec3, target: Vec3, evidence: Record<string, Facts>, result: MoveResult) {
  const after = context.navigation.world.blockAt(target.x, target.y, target.z);
  report(context, { ...evidence, event: "dig_result", actualArrival: coordinates(context.bot.entity.position),
    afterStateId: after.kind === "loaded" ? after.stateId : null, result });
  if (result.kind !== "arrived") return;
  const eye = context.bot.entity.position.offset(0, observedEyeHeight(context.bot.entity), 0), ray = point.minus(eye);
  const hit = ray.norm() > 0 ? context.bot.world.raycast(eye, ray.normalize(), eye.distanceTo(point)) : null;
  report(context, { ...evidence, event: "window_reobserved", eye: coordinates(eye), point: coordinates(point),
    clear: !hit, afterStateId: after.kind === "loaded" ? after.stateId : null });
}

/** Revalidate the actual pose and the captured physical aim directly before the swing, without an await. */
function digAdmission(context: PreparationContext, target: Vec3, stateId: number, changed: () => boolean,
  evidence: Record<string, Facts>): NonNullable<BreakBlockInPlaceOptions["admitDig"]> {
  return aim => {
    const { bot, navigation } = context, eye = bot.entity.position.offset(0, observedEyeHeight(bot.entity), 0);
    const block = navigation.world.blockAt(target.x, target.y, target.z);
    const selected = stanceAim(bot, navigation.world, target, bot.entity.position, readDragonBreathHazards(bot));
    const refused = changed() || context.footingNeeded() || !bot.entity.onGround || !aim || !selected ||
      block.kind !== "loaded" || block.stateId !== stateId || eye.distanceTo(new Vec3(aim.x, aim.y, aim.z)) > 4.5 ||
      !selected.equals(new Vec3(aim.x, aim.y, aim.z));
    report(context, { ...evidence, event: "dig_admission", actualArrival: coordinates(bot.entity.position), actualEye: coordinates(eye),
      selectedAim: aim && coordinates(aim), stateId: block.kind === "loaded" ? block.stateId : null, admitted: !refused });
    return refused ? "[PERCH_SIGHTLINE_STANCE_CHANGED] The observed block, working pose or selected face is no longer safe within 4.50 blocks. Re-observe the window before digging." : null;
  };
}

/** Route once to an observed side face, re-read actual arrival, then open one block for the preparation loop. */
export async function clearPreparationSightline(context: PreparationContext, point: Vec3, signal: AbortSignal,
  changed: () => boolean): Promise<MoveResult> {
  const { bot, navigation, observation } = context, hit = await sightlineHit(bot, point);
  signal.throwIfAborted();
  if (!hit) { report(context, { event: "window_reobserved", point: coordinates(point) }); return { kind: "changed" }; }
  if ("invalid" in hit) return INVALID_RAY;
  const block = navigation.world.blockAt(hit.position.x, hit.position.y, hit.position.z);
  if (block.kind !== "loaded" || block.collisionShapes.length === 0) return { kind: "changed" };
  const phase = observation.target ? dragonPhase(bot, observation.target) : null;
  const clouds = readDragonBreathHazards(bot);
  const obsolete = () => {
    observation.refresh();
    return changed() || observation.preparationDamaged || observation.died || bot.health <= 0 ||
      bot.game.dimension !== observation.dimension || bot.entities[observation.targetId] !== observation.target ||
      !observation.target?.isValid || dragonPhase(bot, observation.target) !== phase || dragonDanger(bot) ||
      JSON.stringify(readDragonBreathHazards(bot)) !== JSON.stringify(clouds);
  };
  const evidence: Record<string, Facts> = { phase, sourceBlock: coordinates(hit.position), stateId: block.stateId, originalRayDistance: hit.distance };
  if (obsolete()) return { kind: "changed" };
  if (!bot.entity.onGround || !stanceAim(bot, navigation.world, hit.position, bot.entity.position, clouds)) {
    const occupied = bot.entity.position.floored();
    const candidates = perchSightlineStances(bot, navigation.world, hit.position, clouds).filter(cell => !cell.equals(occupied));
    if (!candidates.length) return unreachable(hit.position, hit.distance);
    const goal = anyGoal(candidates.map(exactBlockGoal));
    evidence.candidates = candidates.map(coordinates);
    const resolved = goal.resolve({} as never);
    evidence.goalRevision = resolved.kind === "active" ? resolved.revision : null;
    report(context, { ...evidence, event: "stance_route" });
    const routeChanged = () => obsolete() || candidates.some(cell => !stanceAim(bot, navigation.world, hit.position, cell.offset(0.5, 0, 0.5), clouds));
    const moved = await context.move(goal, signal, routeChanged, context.movements);
    if (moved.kind !== "arrived") return moved;
  }
  if (obsolete()) return { kind: "changed" };
  const current = navigation.world.blockAt(hit.position.x, hit.position.y, hit.position.z);
  if (current.kind !== "loaded" || current.stateId !== block.stateId) return { kind: "changed" };
  const admit = digAdmission(context, hit.position, block.stateId, obsolete, evidence);
  const actual = stanceAim(bot, navigation.world, hit.position, bot.entity.position, readDragonBreathHazards(bot));
  if (!actual || !bot.entity.onGround) return unreachable(hit.position, hit.distance);
  const result = await digPerchSightline(context, hit.position, signal, obsolete, admit);
  reportDigResult(context, point, hit.position, evidence, result);
  const after = navigation.world.blockAt(hit.position.x, hit.position.y, hit.position.z);
  return obsolete() || (result.kind !== "arrived" && (after.kind !== "loaded" || after.stateId !== block.stateId))
    ? { kind: "changed" } : result;
}
