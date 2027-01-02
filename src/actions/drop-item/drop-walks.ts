// The walking and sealing parts of a drop_item request: reaching a player or the pit, leaving the toss, closing the hole.
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import { customGoal, HORIZONTAL_TICKS_PER_BLOCK, liveBlockReader, stanceBesideEntityGoal, type StanceCondition, type WorldView } from "../../navigation/index.js";
import { tossFlight } from "./toss-flight.js";
import type { ActionContext } from "../action.js";
import { describeNavigation } from "../navigation-result.js";
import { waitForSignal } from "../../utils/signals.js";
import { isInWater } from "../../survival/perception/body.js";
import { isSpectator } from "../../world/spectators.js";
import { dropItemOutcomes, type DropRecipient, type HoleClosure } from "./contract.js";
import { pluggedCellCount, sealDisposalHole } from "./disposal-hole.js";
import type { DropItemDependencies } from "./drop-item.js";
import { tossAimHeight } from "./hand-over.js";
import { faceTossTarget } from "./toss-item.js";
import { anyClearSpot, clearOfOthers, type OtherPlayer, otherPlayers, planToss, playersInTheWay } from "./hand-over-clearance.js";
import { handOverStance, heightBetweenText, heightBlocksStance, HANDOVER_RANGE, inHandOverStance } from "./hand-over-stance.js";
import { startWalkBound, WALK_AWAY_MAX_BLOCKS, WALK_AWAY_MAX_MS } from "./walk-bound.js";
import {
  atStandingHeight,
  awaitStillRecipient,
  overWater,
  RECIPIENT_STILL_EPSILON,
  RECIPIENT_STILL_TICKS,
  RECIPIENT_WAIT_MS,
  type StillStanding,
  standingFeet,
  readFeetY,
  refusalFeet,
  trackRecipientMoves,
  walkFeet,
  waterSurfaceOver,
} from "./recipient-still.js";

/**
 * How far, in the plane, the bot ends a hole drop from the hole's column.
 *
 * Three blocks puts the whole rim between the bot and the pit, so the next
 * request's route starts from open ground rather than from the lip.
 */
const HOLE_CLEARANCE = 3;

export class DropItemActionError extends Error {}

/** A spectator watches and cannot take items: refuse a hand-over to one, whenever the mode is read. */
function refuseSpectator(bot: Bot, name: string): void {
  if (isSpectator(bot, name)) throw new DropItemActionError(dropItemOutcomes.playerSpectator(name));
}

/**
 * Where a cell counts as being: its centre. The route's goals measure a node by it, and so does the arrival check: the
 * body stops a little short of the node's centre, so a result measured from the body disagreed with the goal that sent
 * it there ("Still 2.93 blocks" after a route that met the 3-block goal).
 */
function cellCentre(cell: { x: number; z: number }): { x: number; z: number } {
  return { x: cell.x + 0.5, z: cell.z + 0.5 };
}

/** The centre of the cell the body's feet are in. */
function feetCellCentre(bot: Bot): { x: number; z: number } {
  return cellCentre(bot.entity.position.floored());
}

/**
 * Why no stance beside a recipient who stood still was reached, as the outcome the brain acts on: a floor too high or too
 * deep to toss from is out of reach (`recipientOutOfReach`: a failed give naming the height, so a retry does not wait for
 * them to come); so is one the giver stands beside with something solid between (`recipientBehindSolid`); one with others
 * standing close is crowded (`recipientCrowded`); any other still recipient is a route that found no way
 * (`playerUnreachable`). A walk the clock cut (`cut`) has not shown that no way exists, so it says nothing is between.
 */
function stillRecipientOutcome(bot: Bot, name: string, standing: StillStanding, reason: string, cut = false): string {
  const entity = bot.players[name]?.entity;
  if (!entity) return dropItemOutcomes.playerLeft(name);
  const giver = bot.entity.position;
  const feet = refusalFeet(bot, entity.position, standing);
  if (heightBlocksStance(giver, feet)) {
    return dropItemOutcomes.recipientOutOfReach(name, heightBetweenText(giver, feet), feet.y > giver.y);
  }
  const reach = Math.hypot(feet.x - giver.x, feet.z - giver.z);
  // Judged with nobody else about: a side only others spoil is the crowd's outcome, below.
  if (!cut && inHandOverStance(giver, feet) && !tossFlight(liveBlockReader(bot), giver, feet, reach)) {
    return dropItemOutcomes.recipientBehindSolid(name);
  }
  if (playersInTheWay(giver, entity.position, otherPlayers(bot, name), waterSurfaceOver(bot, entity.position)).length > 0) {
    return crowdedOutcome(bot, name, entity);
  }
  return dropItemOutcomes.playerUnreachable(name, reason);
}

/** The outcome beside a recipient whom others stand so close to that no side in reach leaves the toss to the recipient alone. */
function crowdedOutcome(bot: Bot, name: string, recipient: Entity): string {
  const others = otherPlayers(bot, name);
  return dropItemOutcomes.recipientCrowded(
    name,
    playersInTheWay(bot.entity.position, recipient.position, others, waterSurfaceOver(bot, recipient.position)),
  );
}

/** A position as the stance and the toss read it. */
type Feet = Parameters<typeof inHandOverStance>[0];

/**
 * Whether a toss from these feet gets to the recipient alone: no other player reaches it first (at the rest or, over water,
 * at the surface the item floats at: `surfaceY`) and nothing solid stops it.
 */
function tossGetsThere(
  read: WorldView["blockAt"],
  others: readonly OtherPlayer[],
  giver: Feet,
  recipient: Feet,
  surfaceY: number | null,
): boolean {
  const plan = planToss(giver, recipient, others, surfaceY);
  return plan !== null && tossFlight(read, giver, recipient, plan.aimDistance);
}

/** Whether the giver can toss from its feet: beside the recipient, with a toss that gets to them. */
function canTossFrom(bot: Bot, name: string, giver: Vec3, recipient: Vec3): boolean {
  return (
    inHandOverStance(giver, recipient) &&
    tossGetsThere(liveBlockReader(bot), otherPlayers(bot, name), giver, recipient, waterSurfaceOver(bot, recipient))
  );
}

/** The sides of the recipient the walk up may end on: clear of the others, and, in the planned world, with a toss that gets to them. */
function tossSides(bot: Bot, name: string): StanceCondition {
  const others = otherPlayers(bot, name);
  return {
    ...clearOfOthers(bot, name),
    holdsInWorld: (giver, recipient, world) =>
      tossGetsThere((x, y, z) => world.blockAt(x, y, z), others, giver, recipient, waterSurfaceOver(bot, recipient)),
  };
}

/** The outcome of a walk the deadline or the time left cut: a recipient who moved is one to chase again later, no failure counted. */
function walkCutOutcome(bot: Bot, name: string, approach: Approach, dependencies: DropItemDependencies): string {
  if (approach.recipientMoves.moved) return recipientMovingOutcome(name, dependencies);
  const seconds = Math.round((dependencies.recipientWaitMs ?? RECIPIENT_WAIT_MS) / 1000);
  return stillRecipientOutcome(bot, name, approach.standing, `no cell beside them was reached within ${seconds} s`, true);
}

/**
 * The sides the walk up may end on, judged at the height a recipient over water is walked to: the height the last wait read
 * (the bottom of the bob), or, before any wait, the height `refusalFeet` gives when the walk starts (their own when below the
 * giver or more than a bob above, else the giver's, never under the water). Judged once per search, so one search keeps one
 * answer; not at the peak of the bob, where a wait reads `away` (review 2027-01-02, last-rest finding 1; task 21 review: a
 * giver above an unread friend must still reach the floor beside them; final SF3: the cylinder and both tests share one target).
 */
function atReadHeight(bot: Bot, position: Vec3, standing: StillStanding, condition: StanceCondition): StanceCondition {
  const height = readFeetY(standing) ?? refusalFeet(bot, position, standing).y;
  return {
    ...condition,
    targetAt: (target) => {
      const at = new Vec3(target.x, target.y, target.z);
      return overWater(bot, at) ? atStandingHeight(at, height) : at;
    },
    revision: `${condition.revision}@${height}`,
  };
}

/** Walk to a stance beside the recipient with a route that ends at `deadline`; a route that stops short of one is unreachable. */
async function walkUpToPlayer(
  bot: Bot,
  name: string,
  entity: Entity,
  approach: Approach,
  dependencies: DropItemDependencies,
  context: ActionContext,
): Promise<void> {
  const { deadline, recipientMoves, standing } = approach;
  // With someone in reach of a toss from every side, a search would only run to the deadline.
  const others = otherPlayers(bot, name);
  const surfaceY = waterSurfaceOver(bot, entity.position);
  if (!anyClearSpot(entity.position, others, surfaceY)) throw new DropItemActionError(crowdedOutcome(bot, name, entity));
  // Beside them already and clear of the others, only something solid is between: that walk follows the toss, and goes
  // round or through a door, never through a wall, which the walk up may dig as any walk does.
  const feet = walkFeet(bot, entity.position, standing);
  const goesRound = inHandOverStance(bot.entity.position, feet) && planToss(bot.entity.position, feet, others, surfaceY) !== null;
  const route = await dependencies
    .navigate({
      movements: dependencies.createMovements(bot, goesRound ? { allowDigging: false, scaffolding: false } : undefined),
      goal: stanceBesideEntityGoal({ id: entity.id }, handOverStance, () =>
        atReadHeight(bot, entity.position, approach.standing, goesRound ? tossSides(bot, name) : clearOfOthers(bot, name))),
      signal: context.signal ? AbortSignal.any([context.signal, deadline]) : deadline,
    })
    .catch((cause: unknown) => {
      refuseSpectator(bot, name);
      // A chase the deadline cut is a recipient who kept moving, or one on a floor no route reaches; a cancel stays what the caller aborted with.
      if (deadline.aborted && !context.signal?.aborted) throw new DropItemActionError(walkCutOutcome(bot, name, approach, dependencies));
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new DropItemActionError(dropItemOutcomes.playerUnreachable(name, reason), { cause });
    });

  refuseSpectator(bot, name);
  // The goal tracks a live entity, so a player who walks off invalidates it.
  const arrived = bot.players[name]?.entity;
  if (!arrived) throw new DropItemActionError(dropItemOutcomes.playerLeft(name));
  // A route that completed with the recipient stepping away just then is a recipient on the move: the wait finds them away.
  if (route.status !== "completed" && !canTossFrom(bot, name, bot.entity.position, walkFeet(bot, arrived.position, standing))) {
    const reason = describeNavigation(route);
    throw new DropItemActionError(
      recipientMoves.moved ? dropItemOutcomes.playerUnreachable(name, reason) : stillRecipientOutcome(bot, name, standing, reason),
    );
  }
}

function recipientMovingOutcome(name: string, dependencies: DropItemDependencies): string {
  return dropItemOutcomes.recipientMoving(name, Math.round((dependencies.recipientWaitMs ?? RECIPIENT_WAIT_MS) / 1000));
}

/** How many walks in a row may end where they began, with no toss from there, before the hand-over gives up. */
const STUCK_WALKS_MAX = 2;

/**
 * Whether a walk left the giver where it was, still with no toss at a recipient who has not moved: sent again it would end
 * the same. The toss is judged at the recipient's standing height (the bottom of its bob over water, `standing`).
 */
function walkGotNowhere(bot: Bot, name: string, from: Vec3, recipientMoved: boolean, standing: StillStanding): boolean {
  const recipient = bot.players[name]?.entity;
  if (!recipient || recipientMoved || bot.entity.position.distanceTo(from) > RECIPIENT_STILL_EPSILON) return false;
  return !canTossFrom(bot, name, bot.entity.position, walkFeet(bot, recipient.position, standing));
}

/** What the walks up of one hand-over share: the bound's signal, the recipient's moves, the walks in a row that got nowhere, and the height the last wait read. */
interface Approach {
  readonly deadline: AbortSignal;
  readonly recipientMoves: { readonly moved: boolean };
  readonly standing: StillStanding;
  stuckWalks: number;
}

/** Walk up again unless a toss gets to the recipient from here; after `STUCK_WALKS_MAX` walks in a row that got nowhere, refuse. */
async function walkIfNoToss(
  bot: Bot,
  name: string,
  entity: Entity,
  approach: Approach,
  dependencies: DropItemDependencies,
  context: ActionContext,
): Promise<void> {
  if (canTossFrom(bot, name, bot.entity.position, walkFeet(bot, entity.position, approach.standing))) return;
  const from = bot.entity.position.clone();
  await walkUpToPlayer(bot, name, entity, approach, dependencies, context);
  approach.stuckWalks = walkGotNowhere(bot, name, from, approach.recipientMoves.moved, approach.standing) ? approach.stuckWalks + 1 : 0;
  if (approach.stuckWalks === STUCK_WALKS_MAX) {
    throw new DropItemActionError(stillRecipientOutcome(bot, name, approach.standing, "no cell beside them was better than this one"));
  }
}

/** What the toss at a recipient leaves with: the recipient as seen, and where the item is expected to rest. */
interface AimedToss {
  readonly recipient: DropRecipient;
  readonly rest: { readonly x: number; readonly z: number };
}

/**
 * Turn to the recipient for the toss. Null when the toss turned to no longer gets to them, now or once turned (someone
 * stepped up, a door shut): the caller looks again from here, and walks when no toss does.
 */
async function faceStillRecipient(bot: Bot, name: string, standing: StillStanding): Promise<AimedToss | null> {
  const target = bot.players[name]?.entity;
  if (!target) throw new DropItemActionError(dropItemOutcomes.playerLeft(name));
  // The feet the toss is judged at are read once per look: the same value goes to the stance and to the plan, so a plan that
  // exists for the stance exists here too (review 2027-01-02 finding 2: a bob at its peak could leave no plan).
  const feet = standingFeet(bot, target.position, standing);
  if (!canTossFrom(bot, name, bot.entity.position, feet)) return null;
  const plan = planToss(bot.entity.position, feet, otherPlayers(bot, name), waterSurfaceOver(bot, feet));
  if (plan === null) return null;
  // Aimed so the toss rests at their feet: facing their body overshot them and facing their feet fell short, back at the
  // giver (B2, 2026-10-19).
  const reach = Math.hypot(target.position.x - bot.entity.position.x, target.position.z - bot.entity.position.z);
  await faceTossTarget(bot, target.position.offset(0, tossAimHeight(reach, plan.aimDistance), 0));
  refuseSpectator(bot, name);
  const seen = bot.players[name]?.entity;
  if (!seen) throw new DropItemActionError(dropItemOutcomes.playerLeft(name));
  // Judged at the standing height the wait read: a recipient over water is at the bottom of its bob here, not at its peak.
  const seenFeet = standingFeet(bot, seen.position, standing);
  if (!canTossFrom(bot, name, bot.entity.position, seenFeet)) return null;
  // Someone who stepped up meanwhile leaves only the other of the two aims free: at the feet, or short of them.
  const now = planToss(bot.entity.position, seenFeet, otherPlayers(bot, name), waterSurfaceOver(bot, seenFeet));
  if (now === null || Math.abs(now.aimDistance - plan.aimDistance) > 2 * RECIPIENT_STILL_EPSILON) return null;
  const recipient = {
    name,
    distance: Number(bot.entity.position.distanceTo(seen.position).toFixed(2)),
    position: { x: seen.position.x, y: seen.position.y, z: seen.position.z },
    collected: false,
    collectedCount: 0,
    tossedCount: 0,
    settled: false,
  };
  return { recipient, rest: plan.rest };
}

/**
 * Walk up to the recipient, wait until they stand still within reach and face them: the walks and the waits share one
 * wall-clock bound.
 */
async function faceRecipientWithinReach(
  bot: Bot,
  name: string,
  dependencies: DropItemDependencies,
  context: ActionContext,
): Promise<AimedToss> {
  const waitMs = dependencies.recipientWaitMs ?? RECIPIENT_WAIT_MS;
  const startedAt = performance.now();
  const timeLeft = () => waitMs - (performance.now() - startedAt);
  const awaitStill = dependencies.awaitStillRecipient ?? awaitStillRecipient;
  using recipientMoves = trackRecipientMoves(bot, name, RECIPIENT_STILL_EPSILON);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException("The operation timed out.", "TimeoutError")), waitMs);
  const approach: Approach = { deadline: deadline.signal, recipientMoves, standing: { feetY: null }, stuckWalks: 0 };
  try {
    for (;;) {
      const entity = bot.players[name]?.entity;
      if (!entity) throw new DropItemActionError(dropItemOutcomes.playerLeft(name));
      if (timeLeft() <= 0) throw new DropItemActionError(walkCutOutcome(bot, name, approach, dependencies));
      await walkIfNoToss(bot, name, entity, approach, dependencies, context);
      const outcome = await awaitStill(bot, name, {
        range: HANDOVER_RANGE,
        inStance: (giver, recipient) => canTossFrom(bot, name, giver, recipient),
        stillTicks: RECIPIENT_STILL_TICKS,
        epsilon: RECIPIENT_STILL_EPSILON,
        maxWallMs: timeLeft(),
        signal: context.signal,
        standing: approach.standing,
      });
      refuseSpectator(bot, name);
      const aimed = outcome === "still" ? await faceStillRecipient(bot, name, approach.standing) : null;
      if (aimed) return aimed;
      if (outcome === "left") throw new DropItemActionError(dropItemOutcomes.playerLeft(name));
      if (outcome === "timeout") throw new DropItemActionError(recipientMovingOutcome(name, dependencies));
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Walk to the named player, wait until they stand still within reach and face them, so a toss lands at their feet rather
 * than ours, and is there to be picked up when its delay ends. `rest` is where the toss faced is expected to come to rest.
 */
export async function approachPlayer(
  bot: Bot,
  name: string,
  dependencies: DropItemDependencies,
  context: ActionContext,
): Promise<AimedToss> {
  // A spectator watches and cannot take items. The mode can switch during any wait, so it is checked again after each one.
  refuseSpectator(bot, name);
  if (!bot.players[name]?.entity) throw new DropItemActionError(dropItemOutcomes.playerNotFound(name));
  return await faceRecipientWithinReach(bot, name, dependencies, context);
}

/** Walk to the feet cell of a stance chosen for the pit; the failure reason, or nothing once there. */
export async function walkToStance(
  bot: Bot,
  stance: Vec3,
  dependencies: DropItemDependencies,
  context: ActionContext,
): Promise<string | undefined> {
  const goal = customGoal(
    `pit-stance:${stance.x},${stance.y},${stance.z}`,
    (node) => node.feet.x === stance.x && node.feet.y === stance.y && node.feet.z === stance.z,
    (node) =>
      (Math.abs(node.feet.x - stance.x) + Math.abs(node.feet.z - stance.z) + Math.abs(node.feet.y - stance.y)) *
      HORIZONTAL_TICKS_PER_BLOCK,
  );
  try {
    const route = await dependencies.navigate({ movements: dependencies.createMovements(bot), goal, signal: context.signal });
    const here = bot.entity.position.floored();
    return here.equals(stance) ? undefined : describeNavigation(route);
  } catch (cause) {
    context.signal?.throwIfAborted();
    return cause instanceof Error ? cause.message : String(cause);
  }
}

/** How far from where the items landed a ground drop walks before the pickup check. */
const GROUND_CLEARANCE = 4;

/**
 * How far from where a hand-over's toss rests its giver walks: past the corner of their own pickup box (1.425 each way, 2.02) and
 * the toss's scatter. No farther: players talking with a giver who walks off follow, over the toss (live t27c 2026-12-22, 2 of 5
 * lost tosses, giver 4 blocks away).
 */
export const HANDOVER_CLEARANCE = 2.5;

/** What a walk off a toss or a hole may cost in all its sides: a route that does not get clear by then is cut. */
const WALK_BOUND = { maxBlocks: WALK_AWAY_MAX_BLOCKS, maxMs: WALK_AWAY_MAX_MS };

/**
 * Walk at least `clearance` blocks from a toss that lies at `from`: first the way opposite to where the bot faced when
 * tossing, then the sides, then ahead. A route that does not get there is not an error here: the check that follows
 * reports whatever came back.
 */
export async function walkAwayFromToss(
  bot: Bot,
  from: { x: number; z: number },
  dependencies: DropItemDependencies,
  context: ActionContext,
  clearance: number = GROUND_CLEARANCE,
): Promise<void> {
  const yaw = bot.entity.yaw ?? 0;
  // Mineflayer's yaw 0 faces -z, and a positive yaw turns toward -x.
  const ahead = { x: -Math.sin(yaw), z: -Math.cos(yaw) };
  const sides = [
    { x: -ahead.x, z: -ahead.z },
    { x: -ahead.z, z: ahead.x },
    { x: ahead.z, z: -ahead.x },
    ahead,
  ];
  using bound = startWalkBound(bot, WALK_BOUND);
  for (const [index, side] of sides.entries()) {
    if (bound.signal.aborted) return;
    const reach = (node: { feet: { x: number; z: number } }) => {
      const centre = cellCentre(node.feet);
      return (centre.x - from.x) * side.x + (centre.z - from.z) * side.z;
    };
    const goal = customGoal(
      `clear-of-toss:${index}:${from.x.toFixed(1)},${from.z.toFixed(1)}`,
      (node) => reach(node) >= clearance,
      (node) => Math.max(0, clearance - reach(node)) * HORIZONTAL_TICKS_PER_BLOCK,
    );
    try {
      await dependencies.navigate({ movements: dependencies.createMovements(bot), goal, signal: context.signal, stopSignal: bound.signal });
    } catch {
      context.signal?.throwIfAborted();
    }
    const centre = feetCellCentre(bot);
    if (Math.hypot(centre.x - from.x, centre.z - from.z) >= clearance) return;
  }
}

/** Walk clear of the hole so the next request's route does not start beside, or in, the pit. */
async function stepAwayFromHole(
  bot: Bot,
  hole: Vec3,
  dependencies: DropItemDependencies,
  context: ActionContext,
): Promise<{ distance: number; error?: string }> {
  const column = { x: hole.x + 0.5, z: hole.z + 0.5 };
  const distanceFrom = (position: { x: number; z: number }) =>
    Math.hypot(position.x - column.x, position.z - column.z);
  const goal = customGoal(
    `clear-of-hole:${hole.x},${hole.y},${hole.z}`,
    (node) => distanceFrom(cellCentre(node.feet)) >= HOLE_CLEARANCE,
    (node) => Math.max(0, HOLE_CLEARANCE - distanceFrom(cellCentre(node.feet))) * HORIZONTAL_TICKS_PER_BLOCK,
  );
  using bound = startWalkBound(bot, WALK_BOUND);
  try {
    const route = await dependencies.navigate({
      movements: dependencies.createMovements(bot),
      goal,
      signal: context.signal,
      stopSignal: bound.signal,
    });
    const distance = Number(distanceFrom(feetCellCentre(bot)).toFixed(2));
    return distance >= HOLE_CLEARANCE
      ? { distance }
      : { distance, error: `[DROP_HOLE_BESIDE] Still ${distance} blocks from the hole: ${describeNavigation(route)}` };
  } catch (cause) {
    context.signal?.throwIfAborted();
    const reason = cause instanceof Error ? cause.message : String(cause);
    return {
      distance: Number(distanceFrom(feetCellCentre(bot)).toFixed(2)),
      error: `[DROP_HOLE_BESIDE] Could not step back from the hole: ${reason}`,
    };
  }
}

/**
 * Plug the pit and step back from it.
 *
 * A collect request issued straight after a hole drop routed the bot back
 * into the open pit it had just tossed into. Neither step changes the drop's
 * outcome, so both report into the evidence rather than the status.
 */
export async function closeDisposalHole(
  bot: Bot,
  hole: Vec3,
  dependencies: DropItemDependencies,
  context: ActionContext,
  /** An earlier attempt already began plugging: what it placed is counted from the world, not from this call. */
  resumed = false,
  /** The block the burial kept back to plug with, when it kept one. */
  plugItem?: string,
): Promise<HoleClosure> {
  const seal = await sealDisposalHole(bot, hole, dependencies.placeInto, context, { plugItem });
  const retreat = await stepAwayFromHole(bot, hole, dependencies, context);
  const errors = [seal.error, retreat.error].filter((error): error is string => error !== undefined);
  return {
    item: seal.item,
    placed: resumed ? Math.max(seal.placed, pluggedCellCount(bot, hole)) : seal.placed,
    distance: retreat.distance,
    ...(errors.length > 0 && { error: errors.join(" ") }),
  };
}

/** How long a bot in the air is given to land before a ground toss is refused. */
const GROUNDED_WAIT_MS = 1_000;

/**
 * Whether the body can walk off after a toss at its feet: standing on the ground, in water or in a vehicle. A bot held in
 * the air (a ghost-air pin, run 16: 58 ground tosses, every one picked straight back up) cannot, so the toss is refused
 * up front with the next step instead of reported as picked up again. A body that lands within the wait is no refusal.
 */
export async function canWalkOffAfterToss(
  bot: Bot,
  dependencies: Pick<DropItemDependencies, "groundedWaitMs">,
  context: ActionContext,
): Promise<boolean> {
  const supported = () => bot.entity.onGround || isInWater(bot) || Boolean(bot.entity.vehicle);
  return (
    supported() ||
    (await waitForSignal(supported, bot, "physicsTick", { timeoutMs: dependencies.groundedWaitMs ?? GROUNDED_WAIT_MS, context })) === true
  );
}
