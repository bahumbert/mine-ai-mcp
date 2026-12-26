// Drop-table fixtures for the tests of gathering and trade: a wild block's drop, a planted crop's, and wheat's loot.
import type { DropSource } from "../runtime-client.ts";

export const wild = (block: string, chance = 1): DropSource => ({ block, chance, planted: false });
export const planted = (block: string, seed: string): DropSource => ({ block, chance: 1, planted: true, seed });
/** Wheat is planted from wheat_seeds, which a short grass drops; a farm needs the seed fetched. */
export const WHEAT_DROPS: Readonly<Record<string, readonly DropSource[]>> = { wheat: [planted("wheat", "wheat_seeds")], wheat_seeds: [wild("short_grass", 0.125)] };
