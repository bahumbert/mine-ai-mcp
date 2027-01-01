/**
 * One weighing of the harm a step may do to the body (spec `2027-01-01-p5-routes`, "One weighing"): health is priced at one
 * rate, read against the body's own danger line. A lava stretch is priced once, capped at the escape's lava price; a fall that
 * could miss is refused once its damage reaches the margin unless the caller accepted it.
 */
import type { FallRule } from "../../world/fall-damage.js";
import { LAVA_SPREAD_ESCAPE_COST } from "../orchestration/escape-policy.js";
import type { PolicyDecision } from "./policy.js";

/** Ticks of route a point of health is worth (today's rate of a hurting drop). */
export const HARM_TICKS_PER_HP = 100;

/** The body as a step's harm reads it: its fall rule, its margin over the danger line, one lava touch with its burn, health, and what the caller accepted. */
export interface BodyHarm {
  readonly rule: FallRule;
  /** Health minus the danger line (critical health). At or under zero the body is at its line. */
  readonly margin: number;
  /** Health one stretch of lava at rest costs: the lava hit plus its burn. */
  readonly lavaDamage: number;
  /** Damage the caller accepted for a step (an accepted jump or drop). */
  readonly accepted: number;
}

/** The kinds of step whose possible harm is weighed. */
export type HarmKind = "fall" | "lava";

/** The ticks a stretch of lava at rest costs: its harm at one rate, capped at the escape's price of lava about to flow. */
export function lavaPrice(lavaDamage: number): number {
  return Math.min(HARM_TICKS_PER_HP * lavaDamage, LAVA_SPREAD_ESCAPE_COST);
}

/**
 * A step priced for lava: one that carries the route from a cell clear of lava into a stretch beside it pays the stretch's price once.
 * A step within the stretch, or out of it, adds nothing; a refusal stays a refusal; a penalty the policy set keeps its reason and adds the price.
 */
export function priceLavaStep(decision: PolicyDecision, fromTouches: boolean, toTouches: boolean, price: number): PolicyDecision {
  if (decision.kind === "prohibited" || fromTouches || !toTouches) return decision;
  if (decision.kind === "penalized") return { kind: "penalized", reason: decision.reason, cost: decision.cost + price };
  return { kind: "penalized", reason: "lava beside this cell", cost: price };
}

/**
 * Whether a step of `kind` with `damage` is refused for this body. A fall that could miss is refused once its damage reaches the margin
 * and exceeds what the caller accepted; lava is refused only when the body has no margin left and the hit exceeds what was accepted.
 */
export function refusesRisk(kind: HarmKind, damage: number, body: BodyHarm): boolean {
  if (kind === "fall") return damage > 0 && damage >= body.margin && damage > body.accepted;
  return body.margin <= 0 && damage > body.accepted;
}
