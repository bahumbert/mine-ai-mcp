/** The one step out of a doorway this run opened and still owes a close: whether the body may take it, and the goal it then holds to. */
import type { OpenedPassages } from "../execution/opened-passages.js";
import type { PlanningNode } from "../goals/goal.js";
import type { RoutePlan } from "../movements/movement.js";
import type { MovementPolicy } from "../movements/policy.js";
import { standsOnDryGround } from "../world/block-geometry.js";
import { samePosition, type BlockPosition, type NavigationObservation, type WorldView } from "../world/world.js";
import type { ActiveGoal } from "./search-answers.js";
import type { NavigationOutcome } from "./outcome.js";

/**
 * A completed outcome of a walk that was the step out, marked `steppedOut` in its evidence (kept by every wrapper it passes).
 * Only when the bot stands on the step's arrival cell (`target`) at its end: a walk cut short in the doorway, or ended by an
 * abort that the goal met there, did not step out and keeps the outcome as it is.
 */
export function stepOutCompleted(outcome: NavigationOutcome & { readonly kind: "completed" }, feet: BlockPosition, target: BlockPosition): NavigationOutcome {
  if (!samePosition(feet, target)) return outcome;
  return { kind: "completed", evidence: { ...outcome.evidence, steppedOut: true } };
}

/** Whether the feet block is a loaded openable one: a door or gate the step must not end in. */
function isOpenable(world: WorldView, feet: BlockPosition): boolean {
  const block = world.blockAt(feet.x, feet.y, feet.z);
  return block.kind === "loaded" && Boolean(block.traits.openable);
}

/**
 * The step through a doorway the run opened. A body that arrives in such a doorway, with the goal met there, steps on
 * through it to one cell the goal accepts beyond, so that the close it owes is made from clear footing. The step is
 * planned and walked alone, once per run; the goal is then met only at those cells. Any other end of it hands back the
 * ordinary loop, and `#arrivedHere` in the run decides whether the bot already stands at the goal.
 */
export class DoorwayStepOut {
  /** The cell the last completed step started from: the way the body came into its doorway. */
  #cameFrom: BlockPosition | null = null;
  /** Whether a step-out was started in this run; it is started at most once. */
  #used = false;
  /** The cells the goal accepts beyond the doorway while the step-out is active; null when it is not. */
  #targets: readonly BlockPosition[] | null = null;

  get active(): boolean {
    return this.#targets !== null;
  }

  cameFrom(cell: BlockPosition): void {
    this.#cameFrom = cell;
  }

  /**
   * Starts the step-out when the body stands in a doorway it opened and owes a close of, came in one block horizontally,
   * the close is wanted, and the goal accepts a cell one block beyond (same row, or a block up or down) where a body
   * stands on dry ground and whose feet block is not openable (spec 2026-12-23-doorway-end D2). True when started.
   */
  start({ passages, closes, goal, node, observation, world }: {
    readonly passages: OpenedPassages;
    readonly closes: boolean;
    readonly goal: ActiveGoal;
    readonly node: PlanningNode;
    readonly observation: NavigationObservation;
    readonly world: WorldView;
  }): boolean {
    const from = this.#cameFrom;
    if (this.#used || !closes || observation.stance !== "supported" || from === null) return false;
    // Horizontally only: a door is also entered by a step up or down, and only the direction of the step is taken from it.
    if (Math.abs(from.x - node.feet.x) + Math.abs(from.z - node.feet.z) !== 1) return false;
    if (!passages.holds(node.feet)) return false;
    const dx = node.feet.x - from.x;
    const dz = node.feet.z - from.z;
    const targets = [0, -1, 1]
      .map((dy): BlockPosition => ({ x: node.feet.x + dx, y: node.feet.y + dy, z: node.feet.z + dz }))
      .filter((feet) => standsOnDryGround((x, y, z) => world.blockAt(x, y, z), feet) && !isOpenable(world, feet) && goal.isSatisfied({ ...node, feet }, world));
    if (targets.length === 0) return false;
    this.#used = true;
    this.#targets = targets;
    return true;
  }

  end(): void {
    this.#targets = null;
  }

  /** The goal while the step-out is active: met only at its target cells, and only where the request's goal is met too. */
  goal(goal: ActiveGoal): ActiveGoal {
    const targets = this.#targets;
    if (targets === null) return goal;
    return {
      kind: "active",
      revision: `${goal.revision}:step-out`,
      heuristic: () => 0,
      isSatisfied: (node, world) => targets.some((target) => samePosition(target, node.feet)) && goal.isSatisfied(node, world),
    };
  }

  /** The policy while the step-out is active: the one step does not dig or place. */
  policy(policy: MovementPolicy): MovementPolicy {
    return this.active ? Object.freeze({ ...policy, allowDigging: false, allowPlacing: false }) : policy;
  }

  /** A plan that is one step, complete: the only plan a step-out walks. */
  walks(plan: RoutePlan): boolean {
    return plan.complete && plan.steps.length === 1;
  }
}
