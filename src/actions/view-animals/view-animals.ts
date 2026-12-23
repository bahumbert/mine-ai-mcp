/** Reads the farm animals inside and near a box, and whether the box is loaded, for the herd census. */
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { chunkCoordinate } from "../../world/chunks.js";
import { observeMobAge } from "../../world/mob-age.js";
import { FENCE_HALF_BLOCK, insideFenceLine } from "../../world/pen-inside.js";
import { isFarmAnimalName } from "../../world/protected-animals.js";
import { defineAction, type ActionContext } from "../action.js";
import {
  type AnimalAge,
  VIEW_ANIMALS,
  VIEW_ANIMALS_DESCRIPTION,
  VIEW_ANIMALS_REACH,
  type ViewAnimalsGroup,
  type ViewAnimalsRequest,
  type ViewAnimalsResult,
  parseViewAnimalsRequest,
  viewAnimalsAnnotations,
  viewAnimalsInputSchema,
  viewAnimalsResultSchema,
} from "./contract.js";

export type ViewAnimalsSuccess = Extract<ViewAnimalsResult, { status: "succeeded" }>;

interface Cell {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

const AGE_RANK: Record<AnimalAge, number> = { adult: 0, young: 1, unknown: 2 };

/** A baby is `young`; an adult is `adult`; a kind with no age flag, or a flag holding no boolean, is `unknown`. A flag not arrived yet reads as `adult` (`observeMobAge`: the game omits the default false). */
function animalAgeOf(bot: Bot, entity: Entity): AnimalAge {
  const age = observeMobAge(bot, entity);
  if (age === "adult") return "adult";
  if (age === "baby") return "young";
  return "unknown";
}

/** Inclusive on every axis: the cell the feet stand in, against corners of cells. */
function cellWithin(cell: Cell, lowest: Cell, highest: Cell): boolean {
  return (["x", "y", "z"] as const).every((axis) => cell[axis] >= lowest[axis] && cell[axis] <= highest[axis]);
}

/**
 * Every chunk of the cells `low..high` is loaded (inclusive), and the farthest corner of the world edges `edgeLow..edgeHigh` lies within
 * the tracking reach of the bot.
 */
function boxIsLoaded(bot: Bot, low: Cell, high: Cell, edgeLow: Cell, edgeHigh: Cell): boolean {
  if (!bot.entity) return false;
  const feet = bot.entity.position;
  // The corner furthest from the feet on each axis.
  const farthest = (axis: "x" | "y" | "z") => Math.max(Math.abs(edgeLow[axis] - feet[axis]), Math.abs(edgeHigh[axis] - feet[axis]));
  const reach = farthest("x") ** 2 + farthest("y") ** 2 + farthest("z") ** 2;
  if (reach > VIEW_ANIMALS_REACH ** 2) return false;
  for (let chunkX = chunkCoordinate(low.x); chunkX <= chunkCoordinate(high.x); chunkX += 1) {
    for (let chunkZ = chunkCoordinate(low.z); chunkZ <= chunkCoordinate(high.z); chunkZ += 1) {
      if (!bot.world.getColumn(chunkX, chunkZ)) return false;
    }
  }
  return true;
}

/**
 * The animals inside the box (its fence line, `insideFenceLine`) or whose feet stand in the margin, grouped by name and age;
 * `loaded` tells whether that is the whole herd.
 */
export function readAnimalBox(bot: Bot, request: ViewAnimalsRequest): { loaded: boolean; groups: ViewAnimalsGroup[] } {
  const { min, max, margin } = request;
  const lowest = { x: min.x - margin, y: min.y - margin, z: min.z - margin };
  const highest = { x: max.x + margin, y: max.y + margin, z: max.z + margin };
  // The fence band (`insideFenceLine`) reaches half a block past the box on x and z: its cells and its far edges count for loaded too.
  const cellLow = { x: Math.min(lowest.x, Math.floor(min.x - FENCE_HALF_BLOCK)), y: lowest.y, z: Math.min(lowest.z, Math.floor(min.z - FENCE_HALF_BLOCK)) };
  const cellHigh = { x: Math.max(highest.x, Math.floor(max.x + 1 + FENCE_HALF_BLOCK)), y: highest.y, z: Math.max(highest.z, Math.floor(max.z + 1 + FENCE_HALF_BLOCK)) };
  const edgeLow = { x: Math.min(lowest.x, min.x - FENCE_HALF_BLOCK), y: lowest.y, z: Math.min(lowest.z, min.z - FENCE_HALF_BLOCK) };
  const edgeHigh = { x: Math.max(highest.x + 1, max.x + 1 + FENCE_HALF_BLOCK), y: highest.y + 1, z: Math.max(highest.z + 1, max.z + 1 + FENCE_HALF_BLOCK) };
  const groups = new Map<string, ViewAnimalsGroup>();
  for (const entity of Object.values(bot.entities ?? {})) {
    if (!entity?.isValid || !entity.position) continue;
    const registered = bot.registry.entities[entity.entityType ?? -1];
    if (!registered || !isFarmAnimalName(bot, registered.name)) continue;
    const inside = insideFenceLine(entity.position, { min, max });
    const cell = { x: Math.floor(entity.position.x), y: Math.floor(entity.position.y), z: Math.floor(entity.position.z) };
    if (!inside && !cellWithin(cell, lowest, highest)) continue;
    const age = animalAgeOf(bot, entity);
    const key = `${registered.name}|${age}`;
    const group = groups.get(key) ?? { name: registered.name, age, inside: 0, near: 0 };
    if (inside) group.inside += 1;
    else group.near += 1;
    groups.set(key, group);
  }
  const sorted = [...groups.values()].sort((left, right) => left.name.localeCompare(right.name) || AGE_RANK[left.age] - AGE_RANK[right.age]);
  return { loaded: boxIsLoaded(bot, cellLow, cellHigh, edgeLow, edgeHigh), groups: sorted };
}

export async function viewAnimals(bot: Bot, request: ViewAnimalsRequest, context: ActionContext): Promise<ViewAnimalsSuccess> {
  context.signal?.throwIfAborted();
  return { status: "succeeded", ...readAnimalBox(bot, request) };
}

export function formatViewAnimalsResult(result: ViewAnimalsResult): string {
  if (result.status !== "succeeded") return `Not read: ${result.error}`;
  const herd = result.groups.map((group) => `${group.name} ${group.age}: ${group.inside} inside, ${group.near} near`).join("; ");
  return `${result.loaded ? "Loaded" : "Not fully loaded"}: ${herd || "no animals"}.`;
}

export function createViewAnimalsAction(bot: Bot) {
  return defineAction({
    name: VIEW_ANIMALS,
    description: VIEW_ANIMALS_DESCRIPTION,
    inputSchema: viewAnimalsInputSchema,
    resultSchema: viewAnimalsResultSchema,
    formatResult: formatViewAnimalsResult,
    execution: { kind: "information" },
    annotations: viewAnimalsAnnotations,
    parse: parseViewAnimalsRequest,
    execute: (request, context) => viewAnimals(bot, request, context),
  });
}
