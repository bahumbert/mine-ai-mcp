/** When a step-up's jump starts (lined up where a ceiling would bonk the head) and when the body has landed from it. */
import { PLAYER_HALF_WIDTH } from "../../world/player-physics.js";
import type { BlockPosition, Position3 } from "../world/world.js";
import type { MovementExecution, MovementSnapshot } from "./movement-controller.js";

/**
 * Down on the destination, though lower than its node (farmland, a path, mud): the jump is released, since one still held
 * at touchdown hops again and tramples a crop. Grounded within half a block under `targetY`, and either over the
 * destination's column (however it got up: a step handed over in the air has no takeoff floor) or higher than the floor it
 * lifted off (`takeoffY`): a knock back onto that floor still owes the jump.
 */
export function stepUpHasLanded(
  snapshot: MovementSnapshot,
  destination: BlockPosition,
  targetY: number,
  takeoffY: number | undefined,
): boolean {
  if (!snapshot.onGround || snapshot.position.y <= targetY - 0.5) return false;
  if (takeoffY !== undefined && snapshot.position.y > takeoffY + 0.01) return true;
  // A body only touching the column is not on it: the margin is for float, where -2.3 + 0.3 lands above -2.
  const reach = 0.5 + PLAYER_HALF_WIDTH - 1e-6;
  return Math.abs(snapshot.position.x - destination.x - 0.5) < reach &&
    Math.abs(snapshot.position.z - destination.z - 0.5) < reach;
}

/** On the run's line within `side` and drifting sideways by at most `drift` a tick. */
function centredInLane(
  snapshot: MovementSnapshot,
  start: Position3,
  direction: { readonly x: number; readonly z: number },
  side: number,
  drift: number,
): boolean {
  const perpendicular = { x: -direction.z, z: direction.x };
  const sideDistance = Math.abs(
    (snapshot.position.x - start.x) * perpendicular.x + (snapshot.position.z - start.z) * perpendicular.z,
  );
  const lateralMotion = snapshot.velocity.x * perpendicular.x + snapshot.velocity.z * perpendicular.z;
  return sideDistance <= side && Math.abs(lateralMotion) <= drift;
}

function alignedForConstrainedStepUpJump(
  snapshot: MovementSnapshot,
  start: Position3,
  direction: { readonly x: number; readonly z: number },
  remaining: number,
): boolean {
  return remaining <= 1.2 && centredInLane(snapshot, start, direction, 0.2, 0.1);
}

/**
 * A ceiling over the run-up needs the aligned takeoff. One beside the lane only needs the body well inside it: the 0.3
 * half-width footprint reaches 0.5 from the lane's centre, and the rise takes several ticks to clear the tread, so the
 * bounds leave a margin of 0.1 and of about three ticks of drift.
 */
export function stepUpMayJump(
  snapshot: MovementSnapshot,
  start: Position3,
  direction: { readonly x: number; readonly z: number },
  remaining: number,
  execution: Pick<MovementExecution, "stepUpHeadBonkClear" | "stepUpSideCeiling">,
): boolean {
  if (execution.stepUpHeadBonkClear === false) return alignedForConstrainedStepUpJump(snapshot, start, direction, remaining);
  return execution.stepUpSideCeiling !== true || centredInLane(snapshot, start, direction, 0.1, 0.03);
}
