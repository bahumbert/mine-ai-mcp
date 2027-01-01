/**
 * One search's view of the request's policy (spec `2027-01-01-p5-routes`, "One weighing"): the moves that failed twice are refused,
 * and a step that carries the route into a stretch beside lava pays that stretch's price once. Kept apart from `navigation-run.ts`,
 * which is over its line limit.
 */
import type { MovementKind } from "../movements/movement.js";
import type { MovementPolicy, PolicyDecision } from "../movements/policy.js";
import { type BodyHarm, lavaPrice, priceLavaStep } from "../movements/step-harm.js";
import { BURN_AFTER_LAVA_TICKS, BURN_TICKS_PER_HP, LAVA_HIT_DAMAGE } from "../../survival/perception/burn.js";
import type { BlockPosition, WorldView } from "../world/world.js";
import type { FailedEdges } from "./failed-edges.js";

const FAILED_EDGE_STEP: PolicyDecision = { kind: "prohibited", reason: "this move failed twice at this place a short while ago" };
const ALLOWED_MOVEMENT: PolicyDecision = { kind: "allowed" };

/** The price of one step of a search, given the decision the policy gave it. */
export type LavaStepPrice = (from: BlockPosition, to: BlockPosition, decision: PolicyDecision) => PolicyDecision;

/**
 * The body's harm for one search, or null where the weighing is off. `weighed` is false for a request that opted out of dark costs,
 * an escape, and a run with relaxed rules. The one lava touch is a hit plus its burn: 4 plus 300 ticks of burn at 20 ticks a health.
 */
export function bodyHarmOf(policy: MovementPolicy, weighed: boolean): BodyHarm | null {
  if (!weighed) return null;
  const now = policy.hurtingDropNow?.();
  if (!now) return null;
  return {
    rule: now.rule,
    margin: now.health - now.criticalHealth,
    lavaDamage: LAVA_HIT_DAMAGE + BURN_AFTER_LAVA_TICKS / BURN_TICKS_PER_HP,
    accepted: 0,
  };
}

/**
 * The lava price of a step into a stretch beside lava, or null where no harm is weighed or the policy cannot say what touches lava.
 * The touch reading is kept per cell for this one search.
 */
export function lavaStepPriceOf(policy: MovementPolicy, harm: BodyHarm | null, world: WorldView): LavaStepPrice | null {
  const touchesLava = policy.touchesLava;
  if (!harm || !touchesLava) return null;
  const touching = new Map<string, boolean>();
  const touches = (cell: BlockPosition): boolean => {
    const key = `${cell.x},${cell.y},${cell.z}`;
    let answer = touching.get(key);
    if (answer === undefined) {
      answer = touchesLava(cell.x, cell.y, cell.z, world);
      touching.set(key, answer);
    }
    return answer;
  };
  const price = lavaPrice(harm.lavaDamage);
  return (from, to, decision) => priceLavaStep(decision, touches(from), touches(to), price);
}

/**
 * The move decision one search reads: a guarded route walks only, a move that failed twice is refused, else the policy's own
 * decision, with the lava price laid on top where one is set.
 */
export function searchDecideMovement(
  policy: MovementPolicy,
  guarded: boolean,
  failedEdges: FailedEdges | undefined,
  priceLava: LavaStepPrice | null,
): NonNullable<MovementPolicy["decideMovement"]> {
  return (kind: MovementKind, from: BlockPosition, to: BlockPosition): PolicyDecision => {
    if (guarded && kind !== "walk") return { kind: "prohibited", reason: "The guarded route requires a supported walk." };
    if (failedEdges?.isFailed(kind, from, to)) return FAILED_EDGE_STEP;
    const decision = policy.decideMovement?.(kind, from, to) ?? ALLOWED_MOVEMENT;
    return priceLava ? priceLava(from, to, decision) : decision;
  };
}
