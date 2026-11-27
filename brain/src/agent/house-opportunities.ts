// The things a character could do now, with the facts about a house of its own that the goal tier needs to choose among them.
import type { Activity } from "../activities.ts";
import { BUILD_ROLES, shortfall } from "../building/blueprint.ts";
import { improvement, temporaryRoles } from "../building/materials.ts";
import { chooseSite, planHouse, styleOrDefault } from "../building/plan.ts";
import { ARROWS_LOW, caringNeeds, rangedSources, type WeightedNeed } from "../caring.ts";
import type { CombatStanceView } from "../combat-stances.ts";
import { findOpportunities, type Opportunity, type OpportunityFacts, type Shortfall } from "../opportunities.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { GameFacts } from "./game-facts.ts";

/** Carried full blocks named to the goal tier as materials a house could use. */
const MAX_CARRIED_BLOCKS = 5;

/** What the opportunities are worked out from: what the agent knows, the game facts, the runtime, the persona's style. */
export interface OpportunitySource {
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  readonly runtime: BotRuntime;
  readonly style: string | undefined;
  readonly log: (line: string) => void;
}

/** Things that could use doing now (the tasks a character looks for); the goal tier decides what to make of them. */
export async function caringFor(source: OpportunitySource, snapshot: BotSnapshot, weight: number, combatStance?: CombatStanceView): Promise<{ readonly needs: WeightedNeed[]; readonly houseFacts: HouseFacts }> {
  const { memory } = source;
  const ownHome = memory.places.some((place) => place.own === true);
  const unfinished = memory.building.unfinished;
  let houseShortfallFacts: Shortfall[] = [];
  let smallHouse: OpportunityFacts["smallHouse"] = [];
  let carriedBlockFacts: OpportunityFacts["carriedBlocks"] = [];
  let temporaryHouse: OpportunityFacts["temporaryHouse"] = null;
  try {
    if (!ownHome && unfinished === null) {
      houseShortfallFacts = await houseShortfall(source, snapshot);
      smallHouse = smallHouseRoles(source, snapshot);
      carriedBlockFacts = await carriedBlocks(source, snapshot);
    }
    temporaryHouse = await temporaryHouseFacts(source);
  } catch (error) {
    source.log(`could not work out what a house of its own needs: ${String(error)}`);
  }
  const houseFacts = { houseShortfall: houseShortfallFacts, smallHouse, carriedBlocks: carriedBlockFacts, temporaryHouse };
  const prefersRanged = combatStance?.configured?.prefer_ranged === true;
  const combat = snapshot.combat;
  const ranged = prefersRanged && combat && (combat.bow === null || combat.arrows < ARROWS_LOW) ? await rangedSources(source.runtime, snapshot) : null;
  return { needs: caringNeeds({ snapshot, ownHome, unfinished: unfinished !== null, smallHouse, carriedBlocks: carriedBlockFacts, ranged, prefersRanged }, weight), houseFacts };
}

type HouseFacts = Pick<OpportunityFacts, "houseShortfall" | "smallHouse" | "carriedBlocks" | "temporaryHouse">;

/** Reuse the house and caring facts gathered before the activity draw. */
export function opportunitiesFor(source: OpportunitySource, snapshot: BotSnapshot, drawn: readonly Activity[], caring: { readonly needs: readonly WeightedNeed[]; readonly houseFacts: HouseFacts }): Opportunity[] {
  const { memory } = source;
  return findOpportunities({ now: Date.now(), snapshot, farms: memory.farms, nearMinutes: (farm) => memory.nearMinutes(farm), unfinished: memory.building.unfinished, ownHome: memory.places.some((place) => place.own === true), ...caring.houseFacts }, drawn, caring.needs);
}

/** What the style's small house is made of: its cells per role (air excluded), in the order of the roles. */
function smallHouseRoles(source: OpportunitySource, snapshot: BotSnapshot): OpportunityFacts["smallHouse"] {
  const cells = planHouse(styleOrDefault(source.style), "small", chooseSite(snapshot.position, null)).cells;
  return BUILD_ROLES.map((role) => ({ role, count: cells.filter((cell) => cell.role === role && cell.block !== "air").length })).filter((entry) => entry.count > 0);
}

/** The most carried blocks that fill a whole cell (what `build` may use for a wall, floor or roof), at most five. */
async function carriedBlocks(source: OpportunitySource, snapshot: BotSnapshot): Promise<OpportunityFacts["carriedBlocks"]> {
  const kinds = await source.facts.kindsOf(snapshot.inventory.map((stack) => stack.name));
  const counts = new Map<string, number>();
  for (const stack of snapshot.inventory) if (kinds.get(stack.name)?.fullCube === true) counts.set(stack.name, (counts.get(stack.name) ?? 0) + stack.count);
  return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, MAX_CARRIED_BLOCKS);
}

/** Its temporary own house, which roles are temporary, and what improving them needs beyond what it carries. */
async function temporaryHouseFacts(source: OpportunitySource): Promise<OpportunityFacts["temporaryHouse"]> {
  const place = source.memory.temporaryHouse();
  const house = place?.house;
  if (house === undefined) return null;
  const style = styleOrDefault(house.style);
  const roles = temporaryRoles(house.materials, style);
  const missing = shortfall(improvement(style, house, roles).bill, (await source.runtime.status()).inventory);
  return {
    door: house.door,
    roles: roles.map((role) => ({ role, block: house.materials[role]!, style: style.palette[role] })),
    shortfall: await source.facts.withActivities(missing),
  };
}

/** What a small house in its own style needs beyond what it carries, each with the work that gets it. */
async function houseShortfall(source: OpportunitySource, snapshot: BotSnapshot): Promise<Shortfall[]> {
  const bill = planHouse(styleOrDefault(source.style), "small", chooseSite(snapshot.position, null)).bill;
  return source.facts.withActivities(shortfall(bill, snapshot.inventory));
}
