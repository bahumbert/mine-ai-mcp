// A run's hurting drop: an escape's retry, the look at a held walk's drop and the caller's consent to take one.
import { admissible, fallBudget } from "../../world/fall-damage.js";
import type { RefusedDrop, RoutePlan } from "../movements/movement.js";
import type { HurtingDropSnapshot, MovementPolicy } from "../movements/policy.js";
import { navigationFeet } from "../world/block-geometry.js";
import { blockKey, type BlockPosition, type NavigationObservation } from "../world/world.js";
import type { NavigationRequest } from "./navigator.js";
import { isHeld, type NavigationCalculationFailure } from "./process-events.js";

/**
 * One `navigate` call's leave to take one drop that costs at most `damage`; spent at its first confirmed landing.
 * `taken` is that landing: a run a reflex aborts returns no result, so the caller reads what the fall cost from here.
 */
export interface DropConsent {
  readonly damage: number;
  spent: boolean;
  taken?: { readonly blocks: number; readonly damage: number };
}

/** On a request: a held walk looks for its drop. With a consent, it may take one. */
export interface HurtingDropOption {
  readonly consent?: DropConsent;
}

/** The least harmful dry landing below a held walk, with the body's numbers when it was found. */
export interface HeldDrop {
  readonly blocks: number;
  readonly damage: number;
  readonly landing: BlockPosition;
  readonly health: number;
  readonly criticalHealth: number;
  /** The drop leaves health strictly above the danger line. */
  readonly takeable: boolean;
}

type DropRequest = Pick<NavigationRequest, "policy" | "escape" | "hurtingDrop" | "hurtingDropRetry">;
type NoPath = Extract<NavigationCalculationFailure, { readonly kind: "no_path" }>;
type Receipt = { readonly blocks: number; readonly damage: number };

/** What a failed search is owed: one more search, or the failure the run ends with. */
export type DropVerdict = { readonly kind: "retry" } | { readonly kind: "failed"; readonly failure: NavigationCalculationFailure };

export class HurtingDrops {
  readonly #request: DropRequest;
  /** Whose leave the next searches drop by. */
  #armed: "escape" | "consent" | null = null;
  /** The held failure the consent's armed searches began from. */
  #consentedFrom: NoPath | null = null;
  /** A look under way: the held failure it began from and the feet cell it looks from. */
  #look: { readonly first: NoPath; readonly cell: number } | null = null;
  readonly #lookedFrom = new Set<number>();
  readonly #segments = new Set<string>();
  readonly #landings: Receipt[] = [];

  constructor(request: DropRequest) {
    this.#request = request;
  }

  get landings(): readonly Receipt[] {
    return this.#landings;
  }

  /** Part of a search's identity: an armed or looking search is a new question from the same place. */
  get fingerprint(): string {
    return `${this.#armed !== null}:${this.#look !== null}`;
  }

  /** The body's fall numbers as the executor reads them before takeoff: a consent caps the budget at its damage. */
  get reader(): (() => HurtingDropSnapshot) | undefined {
    const read = this.#request.policy.hurtingDropNow;
    return read && (() => this.#capped(read()));
  }

  /**
   * Whether a route ends in a consent's drop that reached no goal: its search ran out of cells (`queued` 0) with the route
   * not complete. Such a landing is checked for a pit before it is walked. A search cut by its time budget is not one.
   */
  owesLandingCheck(queued: number, plan: RoutePlan): boolean {
    return this.#armed === "consent" && queued === 0 && !plan.complete && plan.steps.some((step) => step.hurtingDrop);
  }

  /** The held failure the consent's armed searches began from; a drop into a pit is judged as that failure. */
  get consentedFrom(): NavigationCalculationFailure {
    return this.#consentedFrom!;
  }

  /** The `hurtingDrop` of the next search's policy: none, a look that refuses every hurting landing, or the budget. */
  forSearch(): MovementPolicy["hurtingDrop"] {
    if (this.#armed === null && this.#look === null) return null;
    const live = this.reader?.();
    if (!live) return null;
    if (this.#look !== null) return { budget: 0, rule: live.rule };
    return live.budget === null ? null : { budget: live.budget, rule: live.rule };
  }

  /**
   * A route was found, so a look under way is over. A consent's route without a drop means the world opened a way: the
   * consent is no longer armed, and arms again only where a walk is held. True when the next search's policy changed.
   */
  routeFound(plan: RoutePlan): boolean {
    const opened = this.#armed === "consent" && !plan.steps.some((step) => step.hurtingDrop);
    const changed = opened || this.#look !== null;
    if (opened) this.#armed = null;
    this.#look = null;
    return changed;
  }

  /** Whether `further`, the drop seen from a landing, could still be taken after the damage of the drop in `plan`. */
  hasWayDown(plan: RoutePlan, further: RefusedDrop | undefined): boolean {
    const live = this.#request.policy.hurtingDropNow?.();
    if (!further || !live) return false;
    const paid = plan.steps.reduce((total, step) => total + (step.hurtingDrop?.damage ?? 0), 0);
    return admissible(further.blocks, live.rule, fallBudget(live.health - paid, live.criticalHealth));
  }

  /** A confirmed landing spends this segment's admission and the caller's consent; every later search reads the new body. */
  landed(receipt: Receipt): void {
    this.#landings.push(receipt);
    const consent = this.#consent();
    if (consent) {
      consent.spent = true;
      consent.taken = receipt;
    }
    this.#armed = null;
  }

  /** Judge one failed search, after the run's ordinary ways out have ended. */
  judge(searched: NavigationCalculationFailure, observation: NavigationObservation): DropVerdict {
    const cell = blockKey(navigationFeet(observation.position, true));
    const look = this.#look;
    this.#look = null;
    if (look?.cell === cell) return { kind: "failed", failure: this.#named(look.first, searched) };
    if (searched.kind !== "no_path") return { kind: "failed", failure: searched };
    const live = this.#request.policy.hurtingDropNow?.();
    if (this.#armed === "escape" && live) {
      const { health, criticalHealth } = live;
      const refusedDrop = searched.search.refusedDrop;
      return { kind: "failed", failure: { ...searched, ...(refusedDrop && { refusedDrop }), health, criticalHealth } };
    }
    if (this.#armed === "consent") {
      this.#armed = null;
      const first = this.#consentedFrom!;
      return searched.search.refusedDrop ? { kind: "failed", failure: this.#named(first, searched) } : this.#lookFrom(first, cell);
    }
    const key = `${cell}|${observation.worldRevision}|${observation.resourceRevision}`;
    return this.#arm(searched, key, live) ? { kind: "retry" } : this.#lookFrom(searched, cell);
  }

  #consent(): DropConsent | undefined {
    const consent = this.#request.escape ? undefined : this.#request.hurtingDrop?.consent;
    return consent?.spent === false ? consent : undefined;
  }

  #capped(live: HurtingDropSnapshot): HurtingDropSnapshot {
    const consent = this.#consent();
    if (!consent || live.budget === null) return live;
    // A fall is admitted strictly below the budget: damage + 1 admits exactly the damage named.
    return { ...live, budget: Math.min(live.budget, consent.damage + 1) };
  }

  /** The caller's word on its costly last resorts, read when one would start. */
  #allowed(failure: NoPath): boolean {
    const retry = this.#request.hurtingDropRetry;
    return typeof retry === "function" ? retry({ held: isHeld(failure) }) : retry !== false;
  }

  /** Arm once from an unchanged physical segment: an escape's own drop, or the consent of a held walk. */
  #arm(failure: NoPath, segment: string, live: HurtingDropSnapshot | undefined): boolean {
    const by = this.#request.escape ? "escape" : this.#consent() && isHeld(failure) ? "consent" : null;
    if (by === null || live?.budget == null || this.#segments.has(segment) || !this.#allowed(failure)) return false;
    this.#segments.add(segment);
    this.#armed = by;
    if (by === "consent") this.#consentedFrom = failure;
    return true;
  }

  /** One look a feet cell: a held walk searches once more, only to name the drop below it. */
  #lookFrom(first: NoPath, cell: number): DropVerdict {
    const { hurtingDrop, escape, policy } = this.#request;
    if (!hurtingDrop || escape || !isHeld(first) || !policy.hurtingDropNow || this.#lookedFrom.has(cell) || !this.#allowed(first))
      return { kind: "failed", failure: first };
    this.#lookedFrom.add(cell);
    this.#look = { first, cell };
    return { kind: "retry" };
  }

  /** `first` with the drop `searched` refused, when it refused one. */
  #named(first: NoPath, searched: NavigationCalculationFailure): NoPath {
    const drop = searched.search.refusedDrop;
    const live = this.#request.policy.hurtingDropNow?.();
    if (!drop || !live) return first;
    const { blocks, damage, landing } = drop;
    const { health, criticalHealth, rule } = live;
    const takeable = admissible(blocks, rule, fallBudget(health, criticalHealth));
    return { ...first, heldDrop: { blocks, damage, landing, health, criticalHealth, takeable } };
  }
}
