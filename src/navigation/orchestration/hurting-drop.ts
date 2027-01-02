// A run's hurting drop or jump: an escape's retry, the look at a held walk's drop, the proof that a refused jump is the
// only way on, and the caller's consent to take one drop or jump.
import { admissible, fallBudget, fallDamage } from "../../world/fall-damage.js";
import type { CutRoutePlan } from "../search/route-plan.js";
import type { RouteExecutionRequest } from "../execution/route-execution-contract.js";
import { type PlannedStep, type RefusedDrop, type RoutePlan, stepDownOf } from "../movements/movement.js";
import type { HarmKind } from "../movements/step-harm.js";
import type { HurtingDropSnapshot, MovementPolicy } from "../movements/policy.js";
import { navigationFeet } from "../world/block-geometry.js";
import { blockKey, type BlockPosition, type NavigationObservation } from "../world/world.js";
import type { NavigationRequest } from "./navigator.js";
import { isHeld, jumpLeftBy, type NavigationCalculationFailure } from "./process-events.js";

/**
 * One `navigate` call's leave to take one drop or jump that costs at most `damage`; spent at a drop's first confirmed
 * landing, or at a jump's takeoff. `taken` is that landing and `tookRisk` that takeoff: a run a reflex aborts returns
 * no result, so the caller reads both from here.
 */
export interface DropConsent {
  readonly damage: number;
  spent: boolean;
  taken?: { readonly blocks: number; readonly damage: number };
  tookRisk?: true;
}

/** On a request: a held walk looks for its drop. With a consent, it may take one. */
export interface HurtingDropOption {
  readonly consent?: DropConsent;
}

/** The least harmful dry landing below a held walk, or the jump that is the only way on, with the body's numbers when it was found. */
export interface HeldDrop {
  /** Set for a jump a miss of which could hurt (`damage` is what the miss costs); absent for a certain drop. */
  readonly risk?: HarmKind;
  readonly blocks: number;
  readonly damage: number;
  readonly landing: BlockPosition;
  readonly health: number;
  readonly criticalHealth: number;
  /** The drop leaves health strictly above the danger line. */
  readonly takeable: boolean;
  /** A jump or step that is not a jump: the blocks the move itself goes down (0: level or up). Absent for a jump. */
  readonly stepDown?: number;
  /** A fall whose `damage` is what a lava touch costs: the miss can end in either. */
  readonly orLava?: true;
  /** The goal lies past one search's reach, so the request that sends a number cannot take this jump: go to `landing` first. */
  readonly goFirst?: true;
  /** A certain drop that was tried and led nowhere: the landing of the jump left, to walk to first to go by it. */
  readonly goByLanding?: BlockPosition;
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
  /** The failure a proof search began from: it accepts every risk, to see whether a jump is the way on. */
  #proof: NoPath | null = null;
  /** Proofs dropped: the plain search after one is a new question, though it reads like the run's first. */
  #droppedProofs = 0;
  /** The consented drop led nowhere in this run, so the takeable drop it names no longer stands in for a jump. */
  #consentedDropFailed = false;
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
    return `${this.#armed !== null}:${this.#look !== null}:${this.#proof !== null}:${this.#droppedProofs}`;
  }

  /** The damage of a jump or drop miss the next search accepts: all of it for a proof, else the unspent consent's. */
  get accepted(): number {
    return this.#proof ? Number.POSITIVE_INFINITY : this.#consent()?.damage ?? 0;
  }

  /** Whether the next search is a proof: it pays no lava price, so that a price cannot hide the way. */
  get proving(): boolean {
    return this.#proof !== null;
  }

  /** What the route executor reads and reports of this run's drops and risky jumps; `landed` hears a confirmed landing after the drops. */
  executorHooks(landed: () => void): Pick<RouteExecutionRequest, "hurtingDropNow" | "hurtingDropLanded" | "riskTaken" | "riskAccepted"> {
    return {
      hurtingDropNow: this.reader,
      hurtingDropLanded: (receipt) => {
        this.landed(receipt);
        landed();
      },
      riskTaken: () => this.riskTaken(),
      riskAccepted: () => this.accepted,
    };
  }

  /** The jump left the ground: the consent that let it is spent, whatever comes of it. */
  riskTaken(): void {
    const consent = this.#consent();
    if (!consent) return;
    consent.spent = true;
    consent.tookRisk = true;
    this.#armed = null;
  }

  /** Whether `steps` hold a jump or drop this call has no consent left to take; such a route is planned again. */
  unconsented(steps: readonly PlannedStep[]): boolean {
    return !this.#request.escape && !this.#consent() && steps.some((step) => step.risk?.needsAccepted || step.hurtingDrop);
  }

  /**
   * The route of a proof search: the failure the run ends with, naming the worst jump it uses, or null when it is walked
   * (no proof under way, or a way with no jump opened). A route cut short of the goal names the jump it was cut before.
   */
  provenFailure(plan: CutRoutePlan): NavigationCalculationFailure | null {
    const proof = this.#proof;
    if (!proof) return null;
    this.#proof = null;
    if (!plan.complete) return this.#namingJump(proof, plan.cutBefore, true);
    const jump = worstConsentStep(plan.steps);
    return jump ? this.#namingJump(proof, jump, false) : null;
  }

  /**
   * The walk was asked something else (its goal, its start or its world changed), so the proof under way judges a question
   * no one asks: drop it and search plainly again. Returns `reason` for the caller's next search.
   */
  dropProofIfChanged<Reason extends string>(reason: Reason): Reason {
    if (this.#proof && (reason === "goal_revised" || reason === "start_changed" || reason === "world_changed")) {
      this.#proof = null;
      this.#droppedProofs += 1;
    }
    return reason;
  }

  /** The policy of the pit check from a drop's landing: no drop admitted, and the body as the drop leaves it. */
  pitPolicy(policy: MovementPolicy, plan: RoutePlan): MovementPolicy {
    const harm = policy.bodyHarm;
    return Object.freeze({
      ...policy,
      hurtingDrop: { budget: 0, rule: policy.hurtingDrop!.rule },
      ...(harm && { bodyHarm: { ...harm, margin: harm.margin - paidBy(plan), accepted: 0 } }),
    });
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
    return admissible(further.blocks, live.rule, fallBudget(live.health - paidBy(plan), live.criticalHealth));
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
    const proof = this.#proof;
    if (proof) {
      this.#proof = null;
      // A proof cut short may have a way past its jump; one that ran out of places has none to claim.
      return { kind: "failed", failure: searched.kind === "search_limit" ? this.#namingJump(proof, searched.cutBefore, true) : proof };
    }
    const verdict = this.#judgeDrop(searched, observation);
    return verdict.kind === "retry" ? verdict : this.#proveJump(this.#markLedNowhere(verdict.failure));
  }

  /**
   * `failure` saying that the run tried its consented drop and it led nowhere. Only when the number sent covers the named
   * drop: below it the drop was never tried, and sending its number is still the next step.
   */
  #markLedNowhere(failure: NavigationCalculationFailure): NavigationCalculationFailure {
    if (!this.#consentedDropFailed || failure.kind !== "no_path" || !failure.heldDrop) return failure;
    if (failure.heldDrop.damage > (this.#consent()?.damage ?? 0)) return failure;
    const left = jumpLeftBy(failure);
    return { ...failure, dropLedNowhere: true, heldDrop: { ...failure.heldDrop, ...(left && { goByLanding: left.landing }) } };
  }

  /**
   * The last word on a walk that failed for a refused jump, once the drops had theirs: one search with every risk
   * accepted shows whether a jump is the way on. A takeable drop the run has not just refused is named instead.
   */
  #proveJump(failure: NavigationCalculationFailure): DropVerdict {
    const { hurtingDrop, escape } = this.#request;
    if (!hurtingDrop || escape || failure.kind !== "no_path") return { kind: "failed", failure };
    const dropStands = failure.heldDrop?.takeable && !this.#consentedDropFailed;
    if (!failure.search.refusedRisk || dropStands || !this.#allowed(failure)) return { kind: "failed", failure };
    this.#proof = failure;
    return { kind: "retry" };
  }

  /**
   * `failure` naming the jump of `step`, the only way found; without a step or a body to weigh it, `failure` as it was, so
   * its text still says which jump was left. `goFirst`: the jump is short of the goal, so only a walk to its landing takes it.
   */
  #namingJump(failure: NoPath, step: PlannedStep | undefined, goFirst: boolean): NoPath {
    const live = this.#request.policy.hurtingDropNow?.();
    if (!step?.risk || !live) return failure;
    const { blocks, damage, kind } = step.risk;
    const { health, criticalHealth, rule } = live;
    const stepDown = stepDownOf(step);
    // A fall's own damage falls short of the lava touch that shares the miss; one block of margin for a ragged floor.
    const orLava = kind === "fall" && damage > fallDamage(blocks + 1, rule);
    return { ...failure, acceptsRisk: true, heldDrop: {
      risk: kind, blocks, damage: Math.ceil(damage), landing: step.to, health, criticalHealth, takeable: true,
      ...(stepDown !== undefined && { stepDown }), ...(orLava && { orLava: true as const }), ...(goFirst && { goFirst: true as const }),
    } };
  }

  /** What the drops make of one failed search: an escape's or a consent's drop, and the look that names one. */
  #judgeDrop(searched: NavigationCalculationFailure, observation: NavigationObservation): DropVerdict {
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
      this.#consentedDropFailed = true;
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

/** The health the route's certain drops take. */
function paidBy(plan: RoutePlan): number {
  return plan.steps.reduce((total, step) => total + (step.hurtingDrop?.damage ?? 0), 0);
}

type ConsentStep = PlannedStep & { readonly risk: NonNullable<PlannedStep["risk"]> };

/** The step needing the consent whose miss costs most, or undefined. */
function worstConsentStep(steps: readonly PlannedStep[]): ConsentStep | undefined {
  return steps.filter((step): step is ConsentStep => step.risk?.needsAccepted === true)
    .sort((a, b) => b.risk.damage - a.risk.damage)[0];
}
