// What a step's skill reads from and keeps in the agent's memory.
import type { SkillContext } from "../skills.ts";
import { ownHousesOf } from "../skills/set-home.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { herdsOf } from "./herd-store.ts";

type MemoryContextKey =
  | "homeLightStale" | "noFreeCellKept" | "remember" | "ownHouse" | "ownHouses" | "home" | "setHome" | "farms" | "nearMinutes"
  | "rememberFarm" | "pens" | "herds" | "rememberAnimalUse" | "animalUseNotes" | "rememberShelter" | "shelter" | "building"
  | "saveUnfinished" | "saveBuilding" | "places" | "areas" | "claims";

/** The memory part of a skill's context: homes, houses, farms, herds, the shelter, places, areas and claims. */
export function memoryContext(memory: AgentMemory): Pick<SkillContext, MemoryContextKey> {
  return {
    homeLightStale: () => memory.markHomeLightStale(),
    noFreeCellKept: (chests) => memory.noFreeCellKept(chests),
    remember: (place) => memory.learnPlace(place),
    ownHouse: () => memory.houseToImprove(),
    ownHouses: () => ownHousesOf(memory.places, memory.home),
    home: () => memory.home,
    setHome: (home) => memory.setHome(home),
    farms: memory.farms,
    nearMinutes: (farm) => memory.nearMinutes(farm),
    rememberFarm: (farm) => memory.learnFarm(farm),
    pens: () => memory.pens,
    herds: () => herdsOf(memory),
    rememberAnimalUse: (use) => memory.learnAnimalUse(use),
    animalUseNotes: () => memory.animalUses,
    rememberShelter: (hole) => memory.rememberShelter(hole),
    shelter: () => memory.shelter,
    building: memory.building,
    saveUnfinished: () => memory.memorizeUnfinishedHouse(),
    saveBuilding: () => memory.memorizeUnfinishedHouse(),
    places: () => memory.places,
    areas: memory.areas,
    claims: memory.claims,
  };
}
