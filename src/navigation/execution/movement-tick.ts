/** One tick of a planned movement: its controls, or that it arrived or failed. */
import type { BlockPosition, Position3 } from "../world/world.js";
import type { MovementControlIntent } from "./movement-controls.js";

export type MovementTick =
  | {
      readonly kind: "running";
      readonly controls: MovementControlIntent;
      /** Recompute the horizontal heading toward this point for this tick. */
      readonly steeringTarget?: Position3;
    }
  | { readonly kind: "arrived"; readonly arrival: BlockPosition }
  | { readonly kind: "failed" };

export function running(controls: MovementControlIntent, steeringTarget: Position3 | undefined): MovementTick {
  return steeringTarget ? { kind: "running", controls, steeringTarget } : { kind: "running", controls };
}
