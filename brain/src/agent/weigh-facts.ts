// The body's entries of a situation event's Weigh line (spec D5 "The Weigh line"): the gear, the health and the food, read from the snapshot.
import { decimal } from "../condition.ts";
import type { BotSnapshot } from "../runtime-client.ts";

/** The gear the snapshot reports, each part only when known (spec D5 "The Weigh line"), then the risk the gear leaves. */
export function gearFact(snapshot: BotSnapshot): string {
  const parts = [...armourParts(snapshot), ...combatParts(snapshot.combat)];
  return parts.length === 0 ? "gear: unknown" : `gear: ${parts.join(", ")}${riskPart(snapshot)}`;
}

/** The runtime's gear exposure (1 = no gear) as the risk a fight keeps, in percent (spec D2); "" when the runtime sends none. */
function riskPart(snapshot: BotSnapshot): string {
  const exposure = snapshot.combat?.exposure;
  return exposure === undefined ? "" : `; risk with this gear ${Math.round(100 * exposure)}% (100% = no gear)`;
}

/** Null points mean a piece is worn and the server reported no points (view_status contract, `armour`). */
function armourParts(snapshot: BotSnapshot): string[] {
  const points = snapshot.armourPoints;
  if (points === undefined) return [];
  const toughness = (snapshot.armourToughness ?? 0) > 0 ? `, toughness ${snapshot.armourToughness}` : "";
  return [points === null ? `armour worn, points unknown${toughness}` : `armour ${points} points${toughness}`];
}

function combatParts(combat: BotSnapshot["combat"]): string[] {
  if (combat === undefined) return [];
  const parts = [combat.melee === null ? "bare hands" : `melee ${combat.melee}`];
  if (combat.bow !== null) parts.push(combat.arrows > 0 ? `${combat.bow} with ${combat.arrows} arrows` : `${combat.bow}, no arrows`);
  if (combat.shield !== null) parts.push(combat.shield);
  return parts;
}

/** The health entry of the Weigh line: the condition line's one decimal (spec D1). */
export function healthFact(snapshot: BotSnapshot): string {
  return `health ${decimal(snapshot.health)}/20`;
}

/** The food entry of the Weigh line: the hunger glosses (minecraft.wiki "Hunger", unverified here) and the carried food (spec D2). */
export function foodFact(snapshot: BotSnapshot): string {
  const food = snapshot.food;
  const heal = food < 18 ? ", you do not heal by yourself" : "";
  const sprint = food <= 6 ? ", you cannot sprint" : "";
  const carried = snapshot.foods.reduce((sum, entry) => sum + entry.points * entry.count, 0);
  return `food ${food}/20${heal}${sprint}, ${carried > 0 ? `carried food ${carried} points` : "no food carried"}`;
}
