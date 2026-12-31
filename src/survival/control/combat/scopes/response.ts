import type { Bot } from "mineflayer";
import { familyIndexOf, type ItemFamily } from "../../../../world/item-families.js";
import type { SurvivalPolicy } from "../../../policy/contract.js";
import { recoveryHealth } from "../../../policy/combat/health.js";
import { responsePermissions } from "../../../policy/combat/permissions.js";
import type { AnsweredEntry, AnsweredScope, Facts } from "../../../state/answered.js";
import type { SurvivalResources } from "../../../state/resources.js";
import { protectiveHoldScope, recoveryScope } from "./recovery.js";

export type CombatResponse = "fight" | "hide" | "evade" | "deflect";

/**
 * A start answer is retained apart from the answer of a cell a flight settled in: the reflex's claim gate reads the
 * settled capability alone, so a decision that reads a start answer as absent (`answeredFor`) can still claim.
 */
function startCapability(capability: string): string {
  return `${capability}_start`;
}

/**
 * The cell an evade starts in, built at the claim: its scope, with the threats it was claimed against as facts. A threat
 * gone ends the answer there; a threat that only moves keeps it, since its id is the fact and not its position. What it
 * stores at settlement is the cell's facts as they then read, with the threats of the claim (`remembered`): a block the
 * flight placed or dug does not reopen its start cell, and a threat gone during the flight still ends it.
 */
export function evadeStartScope(bot: Bot, base: AnsweredScope, threatIds: readonly number[]): AnsweredScope {
  const present = (ids: readonly number[]) => ids.filter((id) => bot.entities[id]?.isValid === true);
  const claimed = present([...new Set(threatIds)]);
  const withThreats = (threats: readonly number[]) => ({ ...(base.facts() as { readonly [name: string]: Facts }), threats });
  return { ...base, capability: startCapability(base.capability), facts: () => withThreats(present(claimed)),
    remembered: () => withThreats(claimed) };
}

/** The threats a start answer was claimed against (`evadeStartScope` put them in its facts). */
function claimedThreats(start: AnsweredEntry): readonly number[] {
  return (start.facts as { readonly threats: readonly number[] }).threats;
}

/**
 * The threats the start answer of `scope` already names. A new flight from that cell claims them with its own, so
 * attackers that take turns do not drop one another and restart failed flights.
 */
export function startThreatIds(survival: SurvivalResources, scope: AnsweredScope): readonly number[] {
  const start = survival.answered.find(startCapability(scope.capability), scope.scope);
  return start ? claimedThreats(start) : [];
}

/**
 * The entry that answers `scope` for the contacts a decision sees: the settled one, else the start answer while every
 * contact is among the threats it was claimed against. One more attacker reads it as absent and it stays retained, so it
 * holds again once that one is gone (review 2026-12-27 B1). Compared here, never in `facts`: every receipt reads those.
 * With no contacts at hand the start answer is not read; `observeCombatDecision` adds it with the contacts it sees.
 */
export function answeredFor(survival: SurvivalResources, scope: AnsweredScope, contactIds?: readonly number[]): AnsweredEntry | null {
  const settled = survival.answered.find(scope.capability, scope.scope);
  if (settled || contactIds === undefined) return settled;
  const start = survival.answered.find(startCapability(scope.capability), scope.scope);
  if (!start) return null;
  const threats = claimedThreats(start);
  return contactIds.every((id) => threats.includes(id)) ? start : null;
}

/** The families a fight's answered-response record lists: what the bot can hit, shoot or guard with. */
const FIGHT_TRACE_FAMILIES: readonly ItemFamily[] = ["bow", "crossbow", "arrow", "sword", "axe", "shield"];

export function responseScope(
  bot: Bot,
  policy: () => Readonly<Pick<SurvivalPolicy, "combat" | "food">>,
  kind: CombatResponse,
  targetId?: number,
): AnsweredScope {
  const origin = bot.entity.position.floored();
  return {
    capability: `combat.${kind}`,
    response: kind,
    scope: kind === "fight" || kind === "deflect" ? `target:${targetId}` : `cell:${origin}`,
    permissions: () => ({
      ...responsePermissions(policy().combat, kind),
      ...((kind === "fight" || kind === "hide") && { rawFood: { ...policy().food.raw } }),
    }),
    facts: (): Facts => {
      const items = bot.inventory.items();
      if (kind === "deflect") return {};
      if (kind === "fight") {
        const index = familyIndexOf(bot);
        return {
          weapons: items
            .filter((item) => index.itemFamilies(item.name).some((family) => FIGHT_TRACE_FAMILIES.includes(family)))
            .map((item) => ({ name: item.name, available: item.count > 0 }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        };
      }
      const cells: (number | null)[] = [];
      for (let x = -1; x <= 1; x++)
        for (let z = -1; z <= 1; z++)
          for (let y = -3; y <= 2; y++) cells.push(bot.blockAt(origin.offset(x, y, z))?.stateId ?? null);
      return {
        cells,
        target: targetId === undefined ? null : (bot.entities[targetId]?.position.floored().toString() ?? null),
        weapons: [],
        material:
          kind === "hide"
            ? items
                .filter((item) => bot.registry.blocksByName[item.name])
                .map((item) => ({ name: item.name, count: item.count }))
                .sort((a, b) => a.name.localeCompare(b.name))
            : [],
      };
    },
  };
}

/**
 * The second flight (P4-26 D5): the same evade response in the same cell with the same permissions and facts, answered
 * under its own capability so the first flight's failure does not hide it and it is admitted once. Admission and the
 * answered reader both build it here.
 */
export function secondFlightScope(bot: Bot, policy: () => Readonly<Pick<SurvivalPolicy, "combat" | "food">>): AnsweredScope {
  return { ...responseScope(bot, policy, "evade"), capability: "combat.evade_second" };
}

/** Why the first flight of this cell was answered (its failure kind), or null while it is not. */
export function answeredEvadeKind(
  bot: Bot,
  policy: () => Readonly<Pick<SurvivalPolicy, "combat" | "food">>,
  survival: SurvivalResources,
  contactIds?: readonly number[],
): string | null {
  return answeredFor(survival, responseScope(bot, policy, "evade"), contactIds)?.failure.kind ?? null;
}

/** The responses answered in this cell; `contactIds` as `answeredFor` reads them. */
export function answeredResponses(
  bot: Bot,
  policy: () => Readonly<Pick<SurvivalPolicy, "combat" | "food">>,
  survival: SurvivalResources,
  contactIds?: readonly number[],
): Set<string> {
  const blocked = new Set<string>();
  for (const kind of ["hide", "evade"] as const)
    if (answeredFor(survival, responseScope(bot, policy, kind), contactIds)) blocked.add(kind);
  if (answeredFor(survival, secondFlightScope(bot, policy), contactIds)) blocked.add("evade_second");
  const recovery = recoveryScope(bot, policy, recoveryHealth(policy().combat));
  if (survival.answered.find(recovery.capability, recovery.scope)) blocked.add("recovery");
  // A spent protective hold of this cell: no protective cover is chosen again here (plan 2026-12-27-fix-hurt-no-food task 2).
  const hold = protectiveHoldScope(bot, policy);
  if (survival.answered.find(hold.capability, hold.scope)) blocked.add("protective_hold");
  return blocked;
}
