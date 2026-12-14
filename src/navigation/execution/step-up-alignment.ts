/** Whether the body is lined up for a step-up whose head would bonk: near the face, on the line, not drifting sideways. */
import type { Position3 } from "../world/world.js";
import type { MovementExecution, MovementSnapshot } from "./movement-controller.js";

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
