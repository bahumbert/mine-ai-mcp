/**
 * One search's view of the request's policy (spec `2027-01-01-p5-routes`, "One weighing"): the moves that failed twice are refused,
 * and a step that carries the route into a stretch beside lava pays that stretch's price once. Kept apart from `navigation-run.ts`,
 * which is over its line limit.
 */
import type { MovementKind } from "../movements/movement.js";
import type { MovementPolicy, PolicyDecision } from "../movements/policy.js";
import { type BodyHarm, lavaPrice, priceLavaStep } from "../movements/step-harm.js";
import { LAVA_TOUCH_DAMAGE } from "../../survival/perception/burn.js";
import { type BlockPosition, blockKey, type WorldView } from "../world/world.js";
import { relaxedForEscape } from "./escape-policy.js";
import type { FailedEdges } from "./failed-edges.js";

const FAILED_EDGE_STEP: PolicyDecision = { kind: "prohibited", reason: "this move failed twice at this place a short while ago" };
const ALLOWED_MOVEMENT: PolicyDecision = { kind: "allowed" };

/** The price of one step of a search, given the decision the policy gave it. */
export type LavaStepPrice = (from: BlockPosition, to: BlockPosition, decision: PolicyDecision) => PolicyDecision;

/**
 * The body's harm for one search, or null where the weighing is off. `weighed` is false for a request that opted out of dark costs,
 * an escape, and a run with relaxed rules. One lava touch is `LAVA_TOUCH_DAMAGE`.
 */
export function bodyHarmOf(policy: MovementPolicy, weighed: boolean, accepted = 0): BodyHarm | null {
  if (!weighed) return null;
  const now = policy.hurtingDropNow?.();
  if (!now) return null;
  return {
    rule: now.rule,
    margin: now.health - now.criticalHealth,
    lavaDamage: LAVA_TOUCH_DAMAGE,
    accepted,
    maxHealth: now.maxHealth,
  };
}

/**
 * A price that only steers never makes a goal unreachable (spec `2027-01-01-p5-routes`): a search that paid it and found no route
 * is answered by one more without it, once a question of one run (feet cell, goal revision, world revision). The stretch beside
 * lava is still walked and marked there. A search that paid nothing is owed none, so a question costs at most one search more.
 */
export class LavaPriceWaiver {
  #charges = 0;
  #searches = 0;
  /** `owed`: the next search pays no price; `running`: the search under way pays none and has not answered yet. */
  #state: "none" | "owed" | "running" = "none";
  readonly #tried = new Set<string>();

  /** Taken as a search starts. The returned reading says whether any step has been priced since. */
  searchStarts(): () => boolean {
    this.#searches += 1;
    if (this.#state === "owed") this.#state = "running";
    const before = this.#charges;
    return () => this.#charges > before;
  }

  /** The search under way answered: the one unpriced search is used up. One thrown away (a knock, a changed world) leaves it owed. */
  answered(): void {
    if (this.#state === "running") this.#state = "none";
  }

  /** Whether the unpriced search has not answered yet: part of its identity. */
  get owed(): boolean {
    return this.#state !== "none";
  }

  /** Whether the search under way pays no price. */
  get waived(): boolean {
    return this.#state === "running";
  }

  charge(): void {
    this.#charges += 1;
  }

  /** The number of searches started: what one search read is dropped when the next begins. */
  get searches(): number {
    return this.#searches;
  }

  /** Whether this failed search is owed one more without the price, once a question of the run. */
  openFor(paid: boolean, feet: BlockPosition, goalRevision: string, worldRevision: number): boolean {
    const key = `${blockKey(feet)}|${goalRevision}|${worldRevision}`;
    if (!paid || this.#state !== "none" || this.#tried.has(key)) return false;
    this.#tried.add(key);
    this.#state = "owed";
    return true;
  }
}

/** What one search reads about lava: the price of a step into a stretch beside it, and whether a cell is beside it. */
interface LavaReading {
  readonly price: LavaStepPrice;
  /** The price of a missed jump into lava, charged like a step's: nothing where the price is waived. */
  readonly missPrice: () => number;
  readonly touches: (cell: BlockPosition) => boolean;
}

/**
 * The lava reading of one search, or null where no harm is weighed or the policy cannot say what touches lava.
 * The touch reading is kept per cell until the next search begins (one policy serves the searches of a loop, and lava moves
 * between them); a waived price leaves every decision as it was.
 */
function lavaReadingOf(policy: MovementPolicy, harm: BodyHarm | null, world: WorldView, waiver: LavaPriceWaiver, unpriced: boolean): LavaReading | null {
  const touchesLava = policy.touchesLava;
  if (!harm || !touchesLava) return null;
  const touching = new Map<number, boolean>();
  let readFor = waiver.searches;
  const touches = (cell: BlockPosition): boolean => {
    if (readFor !== waiver.searches) {
      touching.clear();
      readFor = waiver.searches;
    }
    const key = blockKey(cell);
    let answer = touching.get(key);
    if (answer === undefined) {
      answer = touchesLava(cell.x, cell.y, cell.z, world);
      touching.set(key, answer);
    }
    return answer;
  };
  const full = lavaPrice(harm.lavaDamage);
  const price: LavaStepPrice = (from, to, decision) => {
    if (waiver.waived || unpriced) return decision;
    const priced = priceLavaStep(decision, touches(from), touches(to), full);
    if (priced !== decision) waiver.charge();
    return priced;
  };
  const missPrice = (): number => {
    if (waiver.waived || unpriced) return 0;
    waiver.charge();
    return full;
  };
  return { price, missPrice, touches };
}

/** What a run adds to its request's policy for one search. */
export interface SearchPolicyParts {
  /** The run set its own rules aside to leave a pocket. */
  readonly relaxed: boolean;
  /** The request guards a supported walk: no digging, placing, doors, sprinting or swimming. */
  readonly guarded: boolean;
  /** This search may land on farmland. */
  readonly opensFarmland: boolean;
  readonly hurtingDrop: MovementPolicy["hurtingDrop"];
  readonly failedEdges: FailedEdges | undefined;
  /** The body's harm this search weighs (`bodyHarmOf`), with what the lava reading needs. */
  readonly harm: BodyHarm | null;
  readonly world: WorldView;
  readonly waiver: LavaPriceWaiver;
  /** This search pays no lava price at all: a proof that a refused jump is the only way on. */
  readonly unpriced?: boolean;
}

/** The request's policy as one search reads it, with the escape's relaxations applied on top. */
export function searchPolicyOf(policy: MovementPolicy, parts: SearchPolicyParts): MovementPolicy {
  const { guarded, failedEdges, harm } = parts;
  const lava = lavaReadingOf(policy, harm, parts.world, parts.waiver, parts.unpriced === true);
  return Object.freeze<MovementPolicy>({
    ...(parts.relaxed ? relaxedForEscape(policy) : policy),
    ...(parts.opensFarmland && { noLandingOn: new Set<number>() }),
    hurtingDrop: parts.hurtingDrop,
    ...(guarded && { allowDigging: false, allowPlacing: false, allowDoors: false, allowSprinting: false, allowSwimming: false }),
    ...(harm && { bodyHarm: harm }),
    ...(lava && { besideLava: lava.touches, riskLavaPrice: lava.missPrice }),
    ...((guarded || failedEdges || lava) && { decideMovement: searchDecideMovement(policy, guarded, failedEdges, lava?.price ?? null) }),
  });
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
