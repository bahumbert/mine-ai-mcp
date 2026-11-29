// Live short-scan strikes and the existing low perch approach geometry.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { liveBlockReader, navigationFeet, standsOnDryGround, type Goal } from "../../../navigation/index.js";
import { cloudExposure, dragonExposure, incomingDragonFireballs, observeDragonEscape, perchedDragonContact, readDragonBreathHazards } from "../../../world/dragon-hazards.js";
import { dragonPhase, entityHealth, perchAttackCell, perchedDragonBodyParts, perchedDragonHead } from "../../../world/end-fight.js";
import { nearestBodyPoint } from "../../../world/entity-geometry.js";
import type { PerchObservation } from "../../perception/combat/perch.js";
import type { CombatPolicy } from "../../policy/combat/contract.js";
import { MELEE_RANGE, permittedMeleeLoadout } from "../../weapons/equipment.js";
import { canMeleeTarget, distanceToBody, hasSweepBystander, meleeDistance, sweepsOnSwing } from "../../weapons/melee.js";
import { attackAndRestart, swingReadiness } from "../../weapons/swing-readiness.js";

export const ALTERNATE_PERCH_STOP = "Reachable sitting dragon part supersedes head travel";
type Part = Parameters<Bot["attack"]>[0];

/** Pure eligibility read, shared by admission, the route watch and the final swing boundary. */
export function selectPerchAlternate(bot: Bot, options: {
  observation: PerchObservation; signal: AbortSignal; footingNeeded: boolean; policy: Readonly<CombatPolicy>; danger: boolean;
}) {
  const { observation, signal, footingNeeded, policy, danger } = options;
  const dragon = observation.target, held = bot.heldItem;
  if (signal.aborted || observation.ended || observation.died || bot.health <= 0 ||
      bot.game.dimension !== observation.dimension || !dragon?.isValid || bot.entities[observation.targetId] !== dragon ||
      entityHealth(bot, dragon) === 0 || dragonPhase(bot, dragon) !== 6 || !bot.entity.onGround || footingNeeded || danger) return null;
  const head = perchedDragonHead(bot, dragon), feet = navigationFeet(bot.entity.position, true), blocks = liveBlockReader(bot);
  if (!head || bot.entity.position.y > head.position.y - 2.8 || meleeDistance(bot, head) <= MELEE_RANGE ||
      ![0, 1, -1].every(dy => blocks(feet.x, feet.y + dy, feet.z).kind === "loaded") || !standsOnDryGround(blocks, feet) ||
      dragonExposure(bot, bot.entity.position) !== 0 || perchedDragonContact(bot, bot.entity.position) || incomingDragonFireballs(bot).length) return null;
  const loadout = permittedMeleeLoadout(bot, held ? [held] : [], policy);
  if (!policy.melee || !held || loadout.weapon !== held || !swingReadiness(bot).ready(loadout.cooldownTicks)) return null;
  const part = perchedDragonBodyParts(bot, dragon).filter(part => canMeleeTarget(bot, part) &&
    !(sweepsOnSwing(bot, held) && hasSweepBystander(bot, part)))
    .sort((a, b) => meleeDistance(bot, a) - meleeDistance(bot, b) || a.id - b.id)[0];
  return part ? { part, held, cooldownTicks: loadout.cooldownTicks,
    aim: nearestBodyPoint(bot.entity.position.offset(0, 1.62, 0), part) } : null;
}

/** Aim first, then revalidate synchronously inside the owned swing effect. */
export async function swingPerchAlternate(bot: Bot, options: {
  selected: NonNullable<ReturnType<typeof selectPerchAlternate>>; select: () => ReturnType<typeof selectPerchAlternate>;
  observation: PerchObservation; signal: AbortSignal;
  effect: (send: () => Promise<boolean>) => Promise<boolean>; onSwing: () => void;
}): Promise<boolean> {
  const { selected, select, observation, signal } = options;
  await bot.lookAt(selected.aim, true);
  return options.effect(async () => {
    signal.throwIfAborted();
    observation.refresh();
    const live = select();
    if (!live || live.part.id !== selected.part.id || live.held !== selected.held || !live.aim.equals(selected.aim)) return false;
    observation.stage = "attacking";
    observation.blockedBy = null;
    options.onSwing();
    attackAndRestart(bot, live.part);
    observation.swung(live.cooldownTicks);
    return true;
  });
}

/** Preserve the old x/z/y candidate ordering without nesting its rejection census. */
function* perchStancePositions(part: Part) {
  const stance = perchAttackCell(part.position), radius = Math.ceil(part.width / 2 + 3);
  for (let x = stance.x - radius; x <= stance.x + radius; x++)
    for (let z = stance.z - radius; z <= stance.z + radius; z++)
      for (let y = Math.floor(part.position.y) - 5; y <= Math.floor(part.position.y); y++) yield new Vec3(x + 0.5, y, z + 0.5);
}

/** Retain the existing geometric census, including the first usable low endpoint. */
export function scanPerchStances(parts: readonly Part[], maximumStrikeY: number,
  clouds: ReturnType<typeof readDragonBreathHazards>, contact: ReturnType<typeof observeDragonEscape>) {
  const candidates = { scanned: 0, tooHigh: 0, outOfReach: 0, cloudBlocked: 0, contactBlocked: 0, usable: 0 };
  let firstUsable: { x: number; y: number; z: number } | null = null;
  for (const part of parts) {
    for (const p of perchStancePositions(part)) {
      candidates.scanned++;
      if (p.y > maximumStrikeY) candidates.tooHigh++;
      else if (distanceToBody(p, part) > 2.95) candidates.outOfReach++;
      else if (clouds.some(cloud => cloudExposure(cloud, p) > 0)) candidates.cloudBlocked++;
      else if (contact.contactAt(p)) candidates.contactBlocked++;
      else { candidates.usable++; firstUsable = { x: p.x, y: p.y, z: p.z }; break; }
    }
    if (firstUsable) break;
  }
  return { candidates, firstUsable };
}

/** Plan the same union of low, hazard-free endpoints, preserving the partial-route score. */
export function perchApproachGoal(parts: readonly Part[], maximumStrikeY: number, safe: (p: Vec3) => boolean, revision: string): Goal {
  return { resolve: () => ({ kind: "active", revision,
    heuristic: ({ feet }) => Math.min(...parts.map(part =>
      Math.max(0, distanceToBody({ x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }, part) - 2.95, feet.y - maximumStrikeY))) * 4,
    isSatisfied: ({ feet }) => {
      const p = new Vec3(feet.x + 0.5, feet.y, feet.z + 0.5);
      return safe(p) && parts.some(part => distanceToBody(p, part) <= 2.95);
    },
  }) };
}
