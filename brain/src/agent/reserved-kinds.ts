// What of the bag no automatic use spends, and the small home's hung door as a read found it: shared by a step and the shut-in's offer (split out of step-runner.ts).
import type { AgentOptions } from "../agent.ts";
import { houseBillItems } from "../building/house-facts.ts";
import { caringWeight } from "../caring.ts";
import { neededItems } from "../inventory-room.ts";
import { heldKinds, type OwedItem } from "../relations/items.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { markHomeHung, ownHousesOf } from "../skills/set-home.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { Work } from "./work.ts";

/** What {@link reservedKinds} reads; with no work, only what is needed whatever the bot does. */
export interface ReservedSources {
  readonly memory: AgentMemory;
  readonly persona: AgentOptions["persona"];
  readonly work?: Pick<Work, "wanted" | "objective">;
  readonly owed?: readonly OwedItem[];
}

/** Whether a small home's door hangs, as a read found it, written in what the agent knows (`markHomeHung`). */
export function writeHomeHung(memory: AgentMemory, door: Position, dimension: string, hung: boolean): void {
  markHomeHung({ home: () => memory.home, setHome: (home) => memory.setHome(home), ownHouses: () => ownHousesOf(memory.places, memory.home), remember: (place) => memory.learnPlace(place) }, door, dimension, hung);
}

/**
 * The carried kinds no automatic use spends: the ones the work needs (tools, armour, stations, foods, the unfinished
 * house's bill and what the objective is out to get) and the owed ones with no spare. A step's needed set and the small
 * home's shut-in (its offer and the door line) read it, so they count the same blocks.
 */
export function reservedKinds(snapshot: Pick<BotSnapshot, "inventory" | "foods">, { memory, persona, work, owed = [] }: ReservedSources): Set<string> {
  const needed = neededItems(snapshot, { houseBill: houseBillItems(memory.building.unfinished), wanted: new Set(work?.wanted.keys()), objective: work?.objective.text, lightBlock: memory.lightBlockKept(caringWeight(persona)) ?? undefined });
  return new Set([...needed, ...heldKinds(owed, snapshot.inventory)]);
}
