/**
 * The WORLD_SURFACE heightmap of a chunk packet, as the game sends it: 37 longs, seven nine-bit values per long, low bits
 * first, each value the column's first-air y minus the world's `minY` (measured on the 1.21.4 server, contract check
 * `tests/minecraft/contract/checks/heightmap-in-chunk-packet.ts`; decoded by `src/world/height-hints.ts`). The shared fake
 * sends no heightmap by itself: a test that needs the hint emits it here, and the hint is the parameter of `columnGround`.
 */
import type { FakeBot } from "./fake-bot.js";
import { watchHeightHints } from "../../world/height-hints.js";

/** A WORLD_SURFACE packet's 37 longs for one chunk (`[high, low]` pairs), each column's first air minus `minY`. */
export function heightWords(firstAirAt: (x: number, z: number) => number, minY: number): [number, number][] {
  const longs = Array.from({ length: 37 }, () => 0n);
  for (let z = 0; z < 16; z += 1)
    for (let x = 0; x < 16; x += 1) {
      const index = z * 16 + x;
      longs[Math.floor(index / 7)]! |= BigInt(firstAirAt(x, z) - minY) << BigInt((index % 7) * 9);
    }
  return longs.map((word) => [Number(word >> 32n), Number(word & 0xffffffffn)]);
}

/** Watches the bot's heights, then emits each loaded chunk's heightmap in its own `map_chunk` (the game sends one with every chunk). `firstAirAt` takes world x and z. */
export function emitHeightHints(bot: FakeBot, loaded: [number, number][], firstAirAt: (x: number, z: number) => number): void {
  watchHeightHints(bot);
  const minY = (bot.game as typeof bot.game & { minY: number }).minY;
  for (const [cx, cz] of loaded) {
    const heights = heightWords((x, z) => firstAirAt(cx * 16 + x, cz * 16 + z), minY);
    bot._client.emit("map_chunk", { x: cx, z: cz, heightmaps: { type: "compound", value: { WORLD_SURFACE: { type: "longArray", value: heights } } } });
  }
}
