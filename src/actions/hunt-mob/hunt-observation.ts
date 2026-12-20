// What a collection hunt observed so far and the evidence it answers with (moved out of hunt-mob.ts: over its size limit).
import type { Bot } from "mineflayer";
import type { CombatStyle } from "../../survival/index.js";
import { isHuntQuarry } from "../../world/protected-animals.js";
import type { HuntEvidence, HuntTargetSighting, HuntTermination } from "./contract.js";
import type { observeHuntDrops } from "./drop-accounting.js";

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

/** The quarry census as it stands when evidence is taken, not as the pursuit once scanned it. */
export function loadedTargets(bot: Bot, species: string, entityType: number | undefined): HuntTargetSighting[] {
  const origin = bot.entity?.position;
  if (!origin || entityType === undefined) return [];
  return Object.values(bot.entities ?? {})
    .filter((entity) => entity.id !== bot.entity.id && entity.entityType === entityType && isHuntQuarry(bot, entity))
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
