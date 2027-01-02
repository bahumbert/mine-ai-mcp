/**
 * One weighing of the harm a step may do to the body (spec `2027-01-01-p5-routes`, "One weighing"): health is priced at one
 * rate, read against the body's own danger line. A lava stretch is priced once, capped at `LAVA_PRICE_CAP_TICKS`; a fall that
 * could miss is refused once its damage reaches the margin unless the caller accepted it.
 */
import { type FallRule, fallDamage } from "../../world/fall-damage.js";
import { isLava, isWater, stopsCentredBody } from "../world/block-geometry.js";
import type { WorldView } from "../world/world.js";
import { LAVA_TOUCH_DAMAGE } from "../../survival/perception/burn.js";
import type { HurtingDropSnapshot, PolicyDecision } from "./policy.js";

/** Ticks of route a point of health is worth (today's rate of a hurting drop). */
export const HARM_TICKS_PER_HP = 100;

/**
 * The most a lava stretch costs, about 25 blocks of walked detour: the spec's fallback for search time. At 400 and 200 a goal
 * beside lava and the ledge rows of `nav-harm-bench` got no complete route within the search limits (2027-01-01).
 */
export const LAVA_PRICE_CAP_TICKS = 100;

/** The body as a step's harm reads it: its fall rule, its margin over the danger line, one lava touch with its burn, health, and what the caller accepted. */
export interface BodyHarm {
  readonly rule: FallRule;
  /** Health minus the danger line (critical health). At or under zero the body is at its line. */
  readonly margin: number;
  /** Health one stretch of lava at rest costs: the lava hit plus its burn. */
  readonly lavaDamage: number;
  /** Damage the caller accepted for a step (an accepted jump or drop). */
  readonly accepted: number;
  /** The most health the body can have: a fall that takes it all is death, and is read no deeper. */
  readonly maxHealth: number;
}

/** The body's harm from its live fall numbers and the damage the caller accepts: the one builder search and takeoff share. */
export function bodyHarmFrom(now: HurtingDropSnapshot, accepted: number): BodyHarm {
  return {
    rule: now.rule,
    margin: now.health - now.criticalHealth,
    lavaDamage: LAVA_TOUCH_DAMAGE,
    accepted,
    maxHealth: now.maxHealth,
  };
}

/** The kinds of step whose possible harm is weighed. */
export type HarmKind = "fall" | "lava";

/** The ticks a stretch of lava at rest costs: its harm at one rate, capped at `LAVA_PRICE_CAP_TICKS`. */
export function lavaPrice(lavaDamage: number): number {
  return Math.min(HARM_TICKS_PER_HP * lavaDamage, LAVA_PRICE_CAP_TICKS);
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

/** Whether the step is offered only because the caller accepted its damage. */
export function needsConsent(kind: HarmKind, damage: number, body: BodyHarm): boolean {
  return refusesRisk(kind, damage, { ...body, accepted: 0 }) && !refusesRisk(kind, damage, body);
}

/** A column a miss could drop the body down. */
export interface MissColumn {
  readonly x: number;
  readonly z: number;
  /** The level the move means to keep the body at there: anything holding it at or above that level is no miss. */
  readonly floor: number;
}

/** What a missed step would cost: the health taken and how many whole blocks are fallen to get there. */
export interface Miss {
  readonly damage: number;
  readonly blocks: number;
  readonly kind: HarmKind;
  /** On a lava miss only: the damage of the worst fall the same step could also end in. */
  readonly fall?: number;
}

const NO_MISS: Miss = { damage: 0, blocks: 0, kind: "fall" };

/** Open air with no end (a body that takes no fall damage over an unbounded column) is read no further than this. */
const MAXIMUM_SCAN_BLOCKS = 384;

/** The first thing under `column` decides: water or an unloaded cell ends the fall unharmed, lava burns, a floor takes fall damage. */
function columnMiss(blockAt: WorldView["blockAt"], { x, z, floor }: MissColumn, originY: number, body: BodyHarm): Miss {
  for (let y = floor; originY - y <= MAXIMUM_SCAN_BLOCKS; y -= 1) {
    const block = blockAt(x, y, z);
    if (block.kind !== "loaded" || isWater(block)) return NO_MISS;
    if (isLava(block)) return lavaMiss(body, Math.floor(originY - y - 1));
    if (stopsCentredBody(block)) {
      const surface = y + Math.max(...block.collisionShapes.map((shape) => shape.maxY));
      if (surface >= floor) return NO_MISS;
      return { damage: fallDamage(originY - surface, body.rule), blocks: Math.floor(originY - surface), kind: "fall" };
    }
    if (fallDamage(originY - y, body.rule) >= body.maxHealth) return { damage: body.maxHealth, blocks: Math.floor(originY - y), kind: "fall" };
  }
  return NO_MISS;
}

/** How much a miss weighs on the choice: a refused one over one that needs consent, over lava (it is priced), over any other. */
function weightOf(miss: Miss, body: BodyHarm): number {
  if (miss.damage === 0) return 0;
  if (refusesRisk(miss.kind, miss.damage, body)) return 3;
  if (needsConsent(miss.kind, miss.damage, body)) return 2;
  return miss.kind === "lava" ? 1 : 0;
}

const fallOf = (miss: Miss): number => (miss.kind === "fall" ? miss.damage : miss.fall ?? 0);

/**
 * The one of two misses that weighs more on the choice, the deeper of two that weigh the same, else the first. Neither loses the
 * other: a lava miss keeps the worst fall of the two beside it (a body hurt since the search can be refused the fall and not the
 * lava), and a fall that needs the consent takes the number of a larger lava miss, which the consent must cover too.
 */
export function worseMiss(first: Miss, second: Miss, body: BodyHarm): Miss {
  const heavier = weightOf(second, body) - weightOf(first, body);
  const worst = heavier > 0 || (heavier === 0 && second.damage > first.damage) ? second : first;
  if (worst.kind === "lava") {
    const fall = Math.max(fallOf(first), fallOf(second));
    return fall > 0 ? { ...worst, fall } : worst;
  }
  const lava = [first, second].find((miss) => miss.kind === "lava");
  const covers = lava && lava.damage > worst.damage && refusesRisk("fall", worst.damage, { ...body, accepted: 0 });
  return covers ? { ...worst, damage: lava.damage } : worst;
}

/** A miss that ends in lava, `blocks` whole blocks down (0: beside where the step lands). */
export function lavaMiss(body: BodyHarm, blocks: number): Miss {
  return { damage: body.lavaDamage, blocks, kind: "lava" };
}

/** The worst of the columns a miss could drop the body down, from a body starting its fall at `originY`. Nothing is kept between calls. */
export function missHarm(blockAt: WorldView["blockAt"], columns: readonly MissColumn[], originY: number, body: BodyHarm): Miss {
  let worst = NO_MISS;
  for (const column of columns) worst = worseMiss(worst, columnMiss(blockAt, column, originY, body), body);
  return worst;
}
