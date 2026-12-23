import { isLocationOwnedContainer } from "../world/containers.js";
import type { FamilyIndex } from "../world/item-families.js";
import { observedWriteGuardOf, settleObservedWrite } from "./observed-write.js";
import { forgetContainerOp, recordContainerOp, recordPlacedContainerOp } from "./operations/places.js";
import type { SqlBotData } from "./sql-bot-data.js";

export interface ContainerLocation {
  readonly dimension: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface ContainerContent {
  readonly slot: number;
  readonly item: string;
  readonly count: number;
}

export interface ContainerObservation extends ContainerLocation {
  readonly blockName: string;
  readonly slotCount: number;
  readonly contents: readonly ContainerContent[];
  readonly observedByBotId: string;
  readonly observedAt: string;
}

export function containerKey(location: ContainerLocation): string {
  return `${location.dimension}|${location.x}|${location.y}|${location.z}`;
}

/**
 * Replace one location's memory with one complete observation. The write is posted: it lands in call order, and a
 * failure is logged by the store, not thrown to the caller.
 */
export function recordContainerObservation(data: SqlBotData, observation: ContainerObservation): void {
  data.post(recordContainerOp, { key: containerKey(observation), observation });
}

/** What a placer needs of the bot that put a block down. */
export interface PlacingBot {
  readonly username: string;
  readonly game: { readonly dimension: string };
}

/** The block read back at the cell a placement went to. */
export interface PlacedBlock {
  readonly name: string;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
}

/**
 * Remember that this bot itself placed a container at that cell (a placement the world confirmed). Anything that is
 * not a location-owned container (block family `container` of `families`) is ignored. The write is run and guarded: a
 * locked or closed store loses the record, logged once, and never ends the placement that already happened.
 */
export function recordPlacedContainer(
  data: SqlBotData,
  bot: PlacingBot,
  block: PlacedBlock,
  families: FamilyIndex,
  placedAt: string = new Date().toISOString(),
): void {
  if (!isLocationOwnedContainer(families, block.name)) return;
  const location = { dimension: bot.game.dimension, ...block.position };
  settleObservedWrite(observedWriteGuardOf(data, "placed-containers"), data.run(recordPlacedContainerOp, {
    key: containerKey(location),
    location,
    blockName: block.name,
    botId: bot.username,
    placedAt,
  }));
}

/** Forget a location only after the loaded world directly shows it is no longer a supported container. */
export function forgetContainerObservation(data: SqlBotData, location: ContainerLocation): void {
  data.post(forgetContainerOp, { key: containerKey(location) });
}
