/** What a settled route reports beside its result: the rules it set aside, the drops it took, and the doorways it left open. */
import type { NavigationResult } from "../../navigation/index.js";
import type { NavigationEvidence } from "./contract.js";
import { describeEscape } from "./describe-escape.js";

/** Copy what the route reports into the action's evidence. */
export function noteRouteEvidence(evidence: NavigationEvidence, route: NavigationResult): void {
  if (route.escapeRelaxed?.length) evidence.escapeRelaxed = [...route.escapeRelaxed];
  if (route.hurtingDrops?.length) evidence.hurtingDrops = [...route.hurtingDrops];
  if (route.status === "completed" && route.openDoorways) evidence.openDoorways = route.openDoorways;
  if (route.status === "completed" && route.steppedOut) evidence.steppedOut = true;
}

/** The navigate result's lines for what the route set aside, dropped, and left open, and for an end afloat at the target. */
export function describeRouteEvidence(navigation: NavigationEvidence): string[] {
  return [
    ...(navigation.escapeRelaxed?.length || navigation.hurtingDrops?.length || navigation.farmlandLandings
      ? [describeEscape(navigation.escapeRelaxed ?? [], navigation.hurtingDrops, navigation.farmlandLandings)]
      : []),
    ...(navigation.openDoorways ? [`- Left open: ${navigation.openDoorways}`] : []),
    ...(navigation.afloat ? [`- Arrived, on the water at ${Math.floor(navigation.end.x)} ${Math.floor(navigation.end.z)}: no ground to stand on there`] : []),
  ];
}
