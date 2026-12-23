// What a collection hunt observed so far and the evidence it answers with (moved out of hunt-mob.ts: over its size limit).
import type { Bot } from "mineflayer";
import type { CombatStyle } from "../../survival/index.js";
import { entityHealth } from "../../world/end-fight.js";
import { hasItemFamily } from "../../world/item-families.js";
import { isHuntQuarry, protectedAnimalCount } from "../../world/protected-animals.js";
import type { HuntEvidence, HuntMobRequest, HuntTargetSighting, HuntTermination } from "./contract.js";
import { observeHuntDrops } from "./drop-accounting.js";

export interface HuntObservation {
  stopReason: HuntTermination;
  readonly drops: ReturnType<typeof observeHuntDrops>;
  readonly mob: string;
  readonly drop: string;
  readonly arrowHunt: boolean;
  readonly requested: number;
  readonly inventoryBefore: number;
  inventoryAfter: number;
  targetsEngaged: number;
  selectedTargetId: number | null;
  readonly targetChanges: HuntEvidence["targetChanges"];
  targetDeathsObserved: number;
  attacks: number;
  readonly combatStyles: Set<CombatStyle>;
  projectileGuards: number;
  otherDropsCollected: number;
  /** The matching mobs the client holds right now, nearest first. */
  readonly loadedTargets: () => HuntTargetSighting[];
  /** The loaded animals of the quarry's kind inside protected areas right now: left alone, never hunted. */
  readonly skippedInRegions: () => number;
}

export function huntEvidence(observation: HuntObservation): HuntEvidence {
  return {
    mob: observation.mob,
    drop: observation.drop,
    ...(observation.arrowHunt && { arrowHunt: true }),
    requested: observation.requested,
    inventoryBefore: observation.inventoryBefore,
    inventoryAfter: observation.inventoryAfter,
    gained: Math.max(0, observation.inventoryAfter - observation.inventoryBefore),
    targetsEngaged: observation.targetsEngaged,
    retargets: observation.targetChanges.length,
    targetChanges: [...observation.targetChanges],
    kills: observation.targetDeathsObserved,
    skippedInRegions: observation.skippedInRegions(),
    targetDeathsObserved: observation.targetDeathsObserved,
    attacks: observation.attacks,
    combatStyles: [...observation.combatStyles],
    projectileGuards: observation.projectileGuards,
    otherDropsCollected: observation.otherDropsCollected,
    targets: observation.loadedTargets(),
    // Only what is still lying there is something the caller can go and pick up.
    drops: observation.drops().filter((drop) => drop.state === "loaded"),
  };
}

/** The hunt's evidence before its first step: nothing engaged, the drop count at the start. (moved out of `hunt-mob.ts`: over its size limit) */
export function startHuntObservation(
  bot: Bot,
  request: HuntMobRequest,
  lifetime: AbortSignal,
  inventoryBefore: number,
  mobEntityType: number | undefined,
  dead: ReadonlySet<number>,
): HuntObservation {
  return {
    stopReason: "execution_failed",
    drops: observeHuntDrops(bot, request.dropName, lifetime),
    mob: request.mobName,
    drop: request.dropName,
    arrowHunt: hasItemFamily(bot, request.dropName, "arrow"),
    requested: request.count,
    inventoryBefore,
    inventoryAfter: inventoryBefore,
    targetsEngaged: 0,
    selectedTargetId: null,
    targetChanges: [],
    targetDeathsObserved: 0,
    attacks: 0,
    combatStyles: new Set(),
    projectileGuards: 0,
    otherDropsCollected: 0,
    loadedTargets: () => loadedTargets(bot, request.mobName, mobEntityType, dead),
    skippedInRegions: () => (mobEntityType === undefined ? 0 : protectedAnimalCount(bot, mobEntityType)),
  };
}

/**
 * The ids this bot saw die, whoever killed them (its own hunt or the hostile reflex), until `lifetime` ends; a corpse stays in `bot.entities`
 * until the server removes it (as in `cull-hunt.ts` `dead`). A corpse that was already there when the watch began is seeded from its health
 * metadata 0 (a death before the request, s5 S1); an entity with no health metadata is not dead.
 */
export function watchDeaths(bot: Bot, lifetime: AbortSignal): Set<number> {
  const dead = new Set<number>(Object.values(bot.entities ?? {}).filter((entity) => entityHealth(bot, entity) === 0).map((entity) => entity.id));
  const onDead = (entity: Bot["entities"][number]) => { dead.add(entity.id); };
  bot.on("entityDead", onDead);
  const release = () => bot.removeListener("entityDead", onDead);
  if (lifetime.aborted) release();
  else lifetime.addEventListener("abort", release, { once: true });
  return dead;
}

/** A quarry the hunt may take now: `isHuntQuarry`, and not seen dying. */
export function isLiveQuarry(bot: Bot, entity: Bot["entities"][number], dead: ReadonlySet<number>): boolean {
  return !dead.has(entity.id) && isHuntQuarry(bot, entity);
}

/** The quarry census as it stands when evidence is taken, not as the pursuit once scanned it. */
export function loadedTargets(bot: Bot, species: string, entityType: number | undefined, dead: ReadonlySet<number>): HuntTargetSighting[] {
  const origin = bot.entity?.position;
  if (!origin || entityType === undefined) return [];
  return Object.values(bot.entities ?? {})
    .filter((entity) => entity.id !== bot.entity.id && entity.entityType === entityType && isLiveQuarry(bot, entity, dead))
    .map((entity) => ({
      species,
      id: entity.id,
      x: Math.floor(entity.position.x),
      y: Math.floor(entity.position.y),
      z: Math.floor(entity.position.z),
      distance: Number(entity.position.distanceTo(origin).toFixed(1)),
    }))
    .sort((left, right) => left.distance - right.distance);
}
