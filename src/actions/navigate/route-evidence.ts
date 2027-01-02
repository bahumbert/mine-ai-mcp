/** What a settled route reports beside its result: the rules it set aside, the drops it took, and the doorways it left open. */
import type { Bot } from "mineflayer";
import type { NavigationResult } from "../../navigation/index.js";
import { buildingBlockFacts } from "../../session/pinned-escape.js";
import type { NavigateResult, NavigationEvidence } from "./contract.js";
import { describeBesideLava, describeEscape, describeHeldDrop } from "./describe-escape.js";

/** Copy what the route reports into the action's evidence; a held drop is named with the block carried, the bot's feet and the number sent. */
export function noteRouteEvidence(evidence: NavigationEvidence, route: NavigationResult, bot: Bot, sentDamage?: number): void {
  if (route.escapeRelaxed?.length) evidence.escapeRelaxed = [...route.escapeRelaxed];
  if (route.hurtingDrops?.length) evidence.hurtingDrops = [...route.hurtingDrops];
  if (route.status === "stopped" && route.heldDrop) {
    const { blocks, damage, health, criticalHealth, takeable, risk, landing, stepDown, orLava, goFirst, goByLanding } = route.heldDrop;
    const { x, y, z } = bot.entity.position;
    evidence.heldDrop = {
      blocks,
      damage,
      health,
      criticalHealth,
      takeable,
      carried: buildingBlockFacts(bot),
      at: { x, y, z },
      ...(sentDamage !== undefined && { acceptedDamage: sentDamage }),
      ...(goByLanding && { goByLanding: { x: goByLanding.x, y: goByLanding.y, z: goByLanding.z } }),
      ...(risk && { risk: {
        kind: risk, landing: { x: landing.x, y: landing.y, z: landing.z }, ...(route.held && { held: true as const }),
        ...(stepDown !== undefined && { stepDown }), ...(orLava && { orLava }), ...(goFirst && { goFirst }),
      } }),
    };
  }
  if (route.status === "completed" && route.openDoorways) evidence.openDoorways = route.openDoorways;
  if (route.status === "completed" && route.steppedOut) evidence.steppedOut = true;
}

/**
 * The call's result, without a held drop that is no longer true: a further leg (a walk into the water, a boat ride, a
 * climb) carries the held leg's evidence on, but the bot may have arrived, or left the place the drop was named at.
 */
export function dropPassedHeldDrop(result: NavigateResult, bot: Bot): NavigateResult {
  const { heldDrop, ...navigation } = result.navigation;
  if (heldDrop === undefined) return result;
  const { x, y, z } = bot.entity.position;
  const stillThere = Math.floor(x) === Math.floor(heldDrop.at.x) && Math.floor(y) === Math.floor(heldDrop.at.y) && Math.floor(z) === Math.floor(heldDrop.at.z);
  return stillThere && result.status !== "succeeded" ? result : { ...result, navigation };
}

/** The drop named to the model: once the call took a drop or a jump, the number it sent is spent, so the one left waits for a new request. */
function leftToTake(heldDrop: NonNullable<NavigationEvidence["heldDrop"]>, { hurtingDrops, tookRisk }: NavigationEvidence): typeof heldDrop {
  if (!hurtingDrops?.length && !tookRisk) return heldDrop;
  const { acceptedDamage: _spent, ...left } = heldDrop;
  return left;
}

/** The navigate result's lines for what the route set aside, dropped, and left open, and for an end afloat at the target. */
export function describeRouteEvidence(navigation: NavigationEvidence): string[] {
  return [
    ...(navigation.escapeRelaxed?.length || navigation.hurtingDrops?.length || navigation.farmlandLandings
      ? [describeEscape(navigation.escapeRelaxed ?? [], navigation.hurtingDrops, navigation.farmlandLandings)]
      : []),
    ...(navigation.besideLava ? [describeBesideLava(navigation.besideLava)] : []),
    ...(navigation.heldDrop ? [describeHeldDrop(leftToTake(navigation.heldDrop, navigation))] : []),
    ...(navigation.openDoorways ? [`- Left open: ${navigation.openDoorways}`] : []),
    ...(navigation.afloat ? [`- Arrived, on the water at ${Math.floor(navigation.end.x)} ${Math.floor(navigation.end.z)}: no ground to stand on there`] : []),
  ];
}
