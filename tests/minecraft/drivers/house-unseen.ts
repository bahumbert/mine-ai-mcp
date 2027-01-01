// How the brain judges a house part after `build_structure` left cells covered: `readHouse` over the real server's answer.
import { readBlockBox } from "#brain/building/read-block-box.ts";
import { readHouse } from "#brain/building/house-read.ts";
import type { ScenarioContext } from "../scenario.ts";

type Cell = { readonly x: number; readonly y: number; readonly z: number };

/**
 * Null when every one of `cells`, planned to hold `block`, counts as holding it and exactly `count` of them do so though
 * nobody sees what they hold: the part is built. Else what was read.
 */
export async function checkHouseUnseen(context: ScenarioContext, { block, cells, count }: { readonly block: string; readonly cells: readonly Cell[]; readonly count: number }): Promise<string | null> {
  const blocksIn = (min: Cell, max: Cell) => readBlockBox(async (input) => ({ result: (await context.call("view_blocks", input)).result }), min, max);
  const read = await readHouse({ blocksIn }, cells.map((cell) => ({ ...cell, block })));
  if (read === null) return "The house could not be read";
  const wrong = cells.filter(({ x, y, z }) => read.world.get(`${x},${y},${z}`) !== block);
  if (wrong.length === 0 && read.unseen.length === count) return null;
  return `${wrong.length} cells do not count as ${block} (${wrong.map(({ x, y, z }) => `${x} ${y} ${z}`).join(", ")}); ${read.unseen.length} unseen, wants ${count}`;
}
