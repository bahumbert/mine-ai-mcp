// A hunt whose goal is kills, not an item (plan 2026-12-14-animal-farm-herd Task e2): `max_kills` of one kind, and with
// `region_id` only the grown animals of one own region, down to a floor the caller chose (`keep_adults`). It shares the
// ordinary hunt's pursuit, fight, pickup and handoff through `HuntMobDependencies`; what it adds is the goal and the floor.
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { EngagementOutcome } from "../../navigation/processes/hunting/hunt-process.js";
import { WaterPursuitAllowance } from "../../navigation/processes/hunting/water-pursuit.js";
import type { ObserveRequest } from "../../session/request.js";
import { HOSTILE_CONTACT_RANGE, type CombatStyle } from "../../survival/index.js";
import { DEFAULT_COMBAT_POLICY } from "../../survival/policy/combat/contract.js";
import { hasInventorySpaceFor } from "../../world/inventory-capacity.js";
import { snapshotEntityIds } from "../../world/item-pickup.js";
import { dropsOfMob } from "../../world/mob-drops.js";
import { isHuntQuarry, isProtectedAnimal } from "../../world/protected-animals.js";
import type { ActionContext } from "../action.js";
import {
  huntMobOutcomes,
  type CullGoal,
  type HuntEvidence,
  type HuntMobRequest,
  type HuntMobResult,
  type HuntTermination,
} from "./contract.js";
import { grownInRegion, isGrownInRegion, ownRegionById } from "./cull-region.js";
import type { HuntMobDependencies } from "./hunt-mob.js";
import { fightStop, pursuitStop, withProtectedAreasAnswer } from "./hunt-stops.js";
import { huntAdmissionChecks, type HuntRefusal } from "./margin-gate.js";
import { positionOf } from "./engage-target.js";
import { compareCollectionTargets } from "./target-selection.js";

type CullEnd = NonNullable<NonNullable<HuntEvidence["cull"]>["end"]>;
type CullAttempt =
  | { readonly status: "succeeded"; readonly termination: HuntTermination; readonly end: CullEnd | null }
  | { readonly status: "partial" | "failed"; readonly error: string; readonly termination: HuntTermination; readonly end: null };

/** The inventory's item counts by name: the baseline of the hunt's gains. */
function carriedByName(bot: Bot): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const item of bot.inventory.items()) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
  return counts;
}

class CullCollection {
  private readonly mob;
  private readonly cull: CullGoal;
  private readonly waterPursuit;
  private readonly before: ReadonlyMap<string, number>;
  /** Animals this bot saw die (its own kills and anyone else's): a corpse stays in `bot.entities` until the server removes it. */
  private readonly dead = new Set<number>();
  private kills = 0;
  private targetsEngaged = 0;
  private attacks = 0;
  private projectileGuards = 0;
  private otherDropsCollected = 0;
  private selectedTargetId: number | null = null;
  private readonly targetChanges: HuntEvidence["targetChanges"] = [];
  private readonly combatStyles = new Set<CombatStyle>();
  private stopTermination: HuntTermination | null = null;
  private phase: { kind: "collecting" } | { kind: "finishing"; result: CullAttempt } = { kind: "collecting" };
  private handedOff = false;
  /** Why the collection ended done, once it settled (the floor, the bound or a full inventory); the checkpoint reads it. */
  private ended: CullEnd | null = null;
  private readonly quarryController = new AbortController();
  private quarryDeclared = false;

  constructor(
    private readonly bot: Bot,
    private readonly request: HuntMobRequest,
    private readonly dependencies: HuntMobDependencies,
    private readonly lifetime: AbortSignal,
    observe: ObserveRequest,
  ) {
    this.cull = request.cull!;
    this.mob = bot.registry.entitiesByName[request.mobName];
    this.before = carriedByName(bot);
    this.waterPursuit = new WaterPursuitAllowance(bot, {
      limit: () => dependencies.combatPolicy().quarry_wait_ticks ?? DEFAULT_COMBAT_POLICY.quarry_wait_ticks,
      requestedGain: () => this.kills,
      signal: lifetime,
    });
    const onDead = (entity: Entity) => { this.dead.add(entity.id); };
    bot.on("entityDead", onDead);
    const release = () => bot.removeListener("entityDead", onDead);
    if (lifetime.aborted) release();
    else lifetime.addEventListener("abort", release, { once: true });
    observe(() => ({
      baseline: { item: "kills", count: 0 },
      goalMet: this.done(),
      checkpoint: {
        phase: this.phase.kind, selectedTargetId: this.selectedTargetId, attacks: this.attacks, targetDeathsObserved: this.kills,
        inventory: 0, gained: this.kills, requested: this.cull.maxKills, observationStartedAt: null, observationUntil: null,
        camp: null,
      },
      completion: {
        kind: "current", observed: this.done() && this.handedOff,
        owes: `${this.cull.maxKills} kills of ${request.mobName}${this.cull.keepAdults === undefined ? "" : `, never below ${this.cull.keepAdults} grown in the area`}, followed by an observed safe handoff.`,
      },
    }));
  }

  /** Resume collecting or the retained terminal handoff, never a finished pursuit. */
  async run(context: ActionContext): Promise<HuntMobResult> {
    try {
      context.signal?.throwIfAborted();
      // One collection is the whole hunt (no observation window to come back to); a resume after a reflex repeats it.
      const settled = this.phase.kind === "finishing" ? this.phase.result : await this.collect(context);
      context.signal?.throwIfAborted();
      this.phase = { kind: "finishing", result: settled };
      this.ended = settled.end;
      return await this.finish(settled, context);
    } catch (cause) {
      if (!context.signal?.aborted) throw cause;
      return this.interrupted(context.signal);
    } finally {
      this.waterPursuit.pause();
    }
  }

  /** Whether the region's rule or the plain hunt's rule makes this entity quarry now; read at each choice, so a region released mid-hunt ends it. */
  private isQuarry = (entity: Entity): boolean => {
    if (entity.entityType !== this.mob?.id) return false;
    const { regionId } = this.cull;
    if (regionId === undefined) return !this.dead.has(entity.id) && isHuntQuarry(this.bot, entity);
    const region = ownRegionById(this.bot, regionId);
    return region !== null && isGrownInRegion(this.bot, region, entity, this.dead);
  };

  /**
   * The grown animals the region holds now; null with no floor to count against. `attacking` is the animal being fought:
   * it counts as grown until its outcome is known, even after its death event, so the fight's own kill is never read
   * as "the floor is already met" and lost as `target_lost` (`run.ts:93` reads the caller's goal before combat says `died`).
   */
  private grownLeft(attacking?: number): number | null {
    const { regionId } = this.cull;
    const region = regionId === undefined || this.mob === undefined ? null : ownRegionById(this.bot, regionId);
    if (region === null || this.mob === undefined) return null;
    const dead = attacking === undefined || !this.dead.has(attacking) ? this.dead : new Set([...this.dead].filter((id) => id !== attacking));
    return grownInRegion(this.bot, region, this.mob.id, dead);
  }

  /** Why the goal holds now, read again before each engagement and each attack: the kill bound, or the floor. */
  private end(attacking?: number): "max_kills" | "keep_adults" | null {
    if (this.kills >= this.cull.maxKills) return "max_kills";
    const { keepAdults } = this.cull;
    const grown = keepAdults === undefined ? null : this.grownLeft(attacking);
    return grown !== null && keepAdults !== undefined && grown <= keepAdults ? "keep_adults" : null;
  }

  /** The goal holds: read now, or settled when the collection ended (a full inventory ends it too). */
  private done(): boolean {
    return this.ended !== null || this.end() !== null;
  }

  /** The target left the quarry's rule alive (walked out of the region): its engagement ends, no verdict on the hunt. A corpse never counts as having left. */
  private escaped = (target: Entity): boolean => target.isValid && !this.dead.has(target.id) && !this.isQuarry(target);

  /** No free slot and no stack of a drop of this kind with room: a kill's drops would stay on the ground. */
  private noRoom(): boolean {
    return !hasInventorySpaceFor(this.bot.inventory, new Set(dropsOfMob(this.request.mobName, this.bot.version).map((drop) => drop.item)));
  }

  private result(termination: HuntTermination, error: string): CullAttempt {
    return { status: this.kills > 0 ? "partial" : "failed", error, termination, end: null };
  }

  private fullInventoryResult(): CullAttempt {
    return this.kills > 0
      ? { status: "succeeded", termination: "inventory_full", end: "inventory_full" }
      : this.result("inventory_full", huntMobOutcomes.inventoryFullAfter(0));
  }

  private async collect(context: ActionContext): Promise<CullAttempt> {
    const { bot, request, dependencies, mob, cull } = this;
    if (!mob) return this.result("invalid_request", huntMobOutcomes.unknownMob(request.mobName));
    if (cull.regionId !== undefined && ownRegionById(bot, cull.regionId) === null)
      return this.result("invalid_request", huntMobOutcomes.regionNotOwn(cull.regionId));
    const reached = this.end();
    if (reached) return { status: "succeeded", termination: "quantity_collected", end: reached };
    const refusalRecord: { current: HuntRefusal | null } = { current: null };
    const checks = huntAdmissionChecks(bot, request, dependencies, () => this.kills, (refusal) => {
      refusalRecord.current = refusal;
      if (refusal) this.quarryController.abort();
    });
    const admission = checks.admit();
    if (admission) return this.result(admission.termination, admission.reason);
    if (!this.quarryDeclared) {
      dependencies.declareQuarry(AbortSignal.any([this.lifetime, this.quarryController.signal]), request.mobName);
      this.quarryDeclared = true;
    }
    if (this.noRoom()) return this.fullInventoryResult();
    const pursuit = await dependencies.pursue({
      waterPursuit: this.waterPursuit,
      preflight: (target) => checks.leg(target)?.reason ?? null,
      matches: this.isQuarry,
      compareTargets: (left, right) => compareCollectionTargets(bot, left, right),
      isSatisfied: () => this.end() !== null,
      contactRange: HOSTILE_CONTACT_RANGE,
      ...(context.signal && { signal: context.signal }),
      onTargetChanged: ({ previous, selected, reason }) => {
        const from = this.selectedTargetId;
        if (from !== null && from !== selected.id) this.targetChanges.push({
          fromTargetId: from, toTargetId: selected.id, position: selected.position,
          distance: Number(selected.distance.toFixed(1)),
          reason: previous ? reason : "The hunt resumed after interruption and selected from current observations.",
        });
        this.selectedTargetId = selected.id;
      },
      engage: (targetId) => this.engage(checks, context, targetId),
    });
    const ended = this.end();
    if (ended) return { status: "succeeded", termination: "quantity_collected", end: ended };
    if (this.stopTermination === "inventory_full") return this.fullInventoryResult();
    if (refusalRecord.current) return this.result(refusalRecord.current.termination, pursuit.reason ?? refusalRecord.current.reason);
    if (cull.regionId !== undefined && ownRegionById(bot, cull.regionId) === null)
      return this.result("no_loaded_targets", huntMobOutcomes.regionReleased(cull.regionId, this.kills));
    if (pursuit.status === "no_targets")
      return this.result("no_loaded_targets", huntMobOutcomes.noLoadedKillTarget(request.mobName, cull.regionId, this.kills, cull.maxKills));
    const termination: HuntTermination = pursuit.status === "unreachable" ? "targets_unreachable"
      : pursuit.status === "capability_blocked" ? "capability_blocked" : (this.stopTermination ?? "execution_failed");
    return this.result(termination, pursuitStop(request, pursuit, this.kills));
  }

  /** The recheck, the admission and the room come before the fight; the floor is read again by the fight itself before each attack. */
  private async engage(checks: ReturnType<typeof huntAdmissionChecks>, context: ActionContext, targetId: number): Promise<EngagementOutcome> {
    const { bot, request, dependencies } = this;
    const target = bot.entities[targetId];
    if (!target?.isValid || !this.isQuarry(target)) return { kind: "target_lost" };
    if (this.end() !== null) return { kind: "defeated" };
    const refusal = checks.leg(target);
    if (refusal) return { kind: "stopped", reason: refusal.reason };
    if (this.noRoom()) {
      this.stopTermination = "inventory_full";
      return { kind: "stopped", reason: huntMobOutcomes.inventoryFullAfter(this.kills) };
    }
    this.targetsEngaged += 1;
    const baseline = snapshotEntityIds(bot);
    using pursuit = this.waterPursuit.start(target.id, "fight");
    const { outcome, deathPosition } = await dependencies.engageTarget(target, context, () => this.end(target.id) !== null || this.escaped(target), pursuit);
    this.attacks += outcome.attacks;
    this.projectileGuards += outcome.projectileGuards;
    for (const style of outcome.stylesUsed) this.combatStyles.add(style);
    if (outcome.kind === "target_lost") return { kind: "target_lost" };
    if (outcome.kind === "unreachable") return { kind: "unreachable", reason: outcome.observation, ...(pursuit.expired && { waterStop: true as const }) };
    if (outcome.kind !== "died") {
      this.stopTermination = outcome.kind === "capability_blocked" ? "capability_blocked" : "execution_failed";
      return { kind: "stopped", reason: fightStop(request.mobName, outcome, context.signal) };
    }
    this.kills += 1;
    this.dead.add(target.id);
    // Every item this kill left near its death: a cull asks for no particular one.
    this.otherDropsCollected += await dependencies.sweepDropsAfterDeath(
      { entityBaseline: baseline, deathPosition: deathPosition ?? positionOf(target) },
      context,
    );
    return { kind: "defeated" };
  }

  /** The loaded quarry, nearest first, as the pursuit would choose among them. */
  private loadedTargets(): HuntEvidence["targets"] {
    const origin = this.bot.entity?.position;
    if (!origin) return [];
    return Object.values(this.bot.entities ?? {})
      .filter((entity) => entity.id !== this.bot.entity.id && this.isQuarry(entity))
      .map((entity) => ({
        species: this.request.mobName, id: entity.id,
        x: Math.floor(entity.position.x), y: Math.floor(entity.position.y), z: Math.floor(entity.position.z),
        distance: Number(entity.position.distanceTo(origin).toFixed(1)),
      }))
      .sort((left, right) => left.distance - right.distance);
  }

  /** The inventory's net gain item by item, kills or not: loose drops lying there count as gained. */
  private gains(): { item: string; count: number }[] {
    const after = carriedByName(this.bot);
    return [...after]
      .map(([item, count]) => ({ item, count: count - (this.before.get(item) ?? 0) }))
      .filter((gain) => gain.count > 0)
      .sort((left, right) => left.item.localeCompare(right.item));
  }

  private evidence(end: CullEnd | null): HuntEvidence {
    const { bot, request, cull, mob } = this;
    const total = (counts: ReadonlyMap<string, number>) => [...counts.values()].reduce((sum, count) => sum + count, 0);
    return {
      mob: request.mobName,
      drop: "",
      kills: this.kills,
      skippedInRegions: mob === undefined ? 0 : this.skippedInRegions(mob.id),
      cull: { maxKills: cull.maxKills, regionId: cull.regionId ?? null, keepAdults: cull.keepAdults ?? null, end, grownLeft: this.grownLeft(), gains: this.gains() },
      requested: cull.maxKills,
      inventoryBefore: total(this.before),
      inventoryAfter: total(carriedByName(bot)),
      gained: this.kills,
      targetsEngaged: this.targetsEngaged,
      retargets: this.targetChanges.length,
      targetChanges: [...this.targetChanges],
      targetDeathsObserved: this.kills,
      attacks: this.attacks,
      combatStyles: [...this.combatStyles],
      projectileGuards: this.projectileGuards,
      otherDropsCollected: this.otherDropsCollected,
      targets: this.loadedTargets(),
      drops: [],
    };
  }

  /** Live animals of the kind inside protected areas that this hunt does not take: other regions', the own region's young; never a corpse still listed. */
  private skippedInRegions(entityType: number): number {
    return Object.values(this.bot.entities ?? {})
      .filter((entity) => entity.entityType === entityType && entity.isValid && !this.dead.has(entity.id)
        && isProtectedAnimal(this.bot, entity) && !this.isQuarry(entity)).length;
  }

  private async finish(result: CullAttempt, context: ActionContext): Promise<HuntMobResult> {
    this.handedOff = false;
    this.waterPursuit.pause();
    const handoff = await this.dependencies.finish(context.signal ?? this.lifetime);
    this.handedOff = handoff.kind === "safe" && result.status === "succeeded";
    const hunt = this.evidence(result.end);
    const settled = result.status === "succeeded"
      ? { status: "succeeded" as const, termination: result.termination, hunt }
      // Its own region's answer names what is left there; "never hunted, look elsewhere" is the ordinary hunt's, and false in a cull.
      : { ...(this.mob && this.cull.regionId === undefined ? withProtectedAreasAnswer(result, this.request.mobName, hunt.skippedInRegions ?? 0) : result), hunt };
    if (handoff.kind !== "unsafe") return { ...settled, handoff } as HuntMobResult;
    // A met goal stays met: the unsafe body is told in `afterGoal`, the next action runs from it.
    if (!("error" in settled)) return { ...settled, handoff, afterGoal: `[HUNT_UNSAFE_HANDOFF] ${handoff.reason}` };
    return {
      ...settled, handoff,
      status: this.kills > 0 ? "partial" : "failed",
      error: `${settled.error} [HUNT_UNSAFE_HANDOFF] ${handoff.reason}`,
    } as HuntMobResult;
  }

  private interrupted(signal: AbortSignal): HuntMobResult {
    const reason: unknown = signal.reason;
    const interruption = reason instanceof Error ? reason.message : String(reason);
    const phase = this.phase;
    // The goal was met before the interruption (the kill bound, the floor, or the collection ended full): it stays met.
    if (this.done()) return {
      status: "succeeded", termination: this.ended === "inventory_full" ? "inventory_full" : "quantity_collected", hunt: this.evidence(this.ended ?? this.end()),
      afterGoal: `[HUNT_HANDOFF_INTERRUPTED] ${interruption}`, handoff: { kind: "interrupted", reason: interruption },
    };
    const message = phase.kind === "finishing" && phase.result.status !== "succeeded"
      ? `${phase.result.error} [HUNT_HANDOFF_INTERRUPTED] ${interruption}` : interruption;
    return {
      status: this.kills > 0 ? "partial" : "failed",
      error: message,
      termination: phase.kind === "finishing" ? phase.result.termination : "interrupted",
      hunt: this.evidence(null),
      handoff: { kind: "interrupted", reason: message },
    };
  }
}

/** The runner of a hunt whose goal is kills: the same shape as `beginHuntMob`'s, for `HuntMobRequest.cull`. */
export function beginCullHunt(bot: Bot, request: HuntMobRequest, dependencies: HuntMobDependencies, lifetime: AbortSignal, observe: ObserveRequest) {
  const collection = new CullCollection(bot, request, dependencies, lifetime, observe);
  return (context: ActionContext) => collection.run(context);
}
