// Whether a cell read now still holds the block the bot placed there for a wall (the village_built note).
import minecraftData from "minecraft-data";
import { tagsOf } from "../../../src/world/block-tags.js";
import { TEMPLATE_REGISTRY_VERSION } from "../building/support.ts";

/** The soil a block is: the item it is dug as, for a block the game tags as dirt; undefined for any other. */
function soilOf(block: string): number | undefined {
  if (!tagsOf(block, TEMPLATE_REGISTRY_VERSION).includes("dirt")) return undefined;
  const drop = minecraftData(TEMPLATE_REGISTRY_VERSION).blocksByName[block]?.drops?.[0];
  return typeof drop === "number" ? drop : undefined;
}

/**
 * Whether a cell reading `seen` still holds the noted block: the same one, or the same soil (dirt with grass grown over
 * it, or the grass gone again: both tagged dirt and dug as the same item). What the game does to a placed dirt cell is
 * from its data, not measured in a scene **(unverified)**.
 */
export function holdsNoted(noted: string, seen: string | undefined): boolean {
  if (seen === noted) return true;
  const soil = seen === undefined ? undefined : soilOf(noted);
  return soil !== undefined && soilOf(seen!) === soil;
}
