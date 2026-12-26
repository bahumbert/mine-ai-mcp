// A one-wide closed box of stone on the shared fake, the size of a dug night shelter.
import { createFakeBot, type FakeCell, type FakeClock } from "./fake-bot/index.js";

export interface StoneRoomOptions {
  /** Cells that differ from the closed box, by "x,y,z". */
  readonly cells?: Record<string, FakeCell>;
  readonly carried?: Record<string, number>;
  readonly clock?: FakeClock;
  /** Where the body stands across its cell, 0.3 (against the west wall) to 0.7. */
  readonly x?: number;
  readonly ticksPerSecond?: number;
  /** The body moves by the game's own engine from the controls set; otherwise it stays where it is. */
  readonly simulatePhysics?: boolean;
}

/** Stone all round the bot's spot (its feet at 0, 62, 0; feet and head cells air). */
export function stoneRoom({ cells = {}, carried = { crafting_table: 1, stone_pickaxe: 1 }, clock, x = 0.5, ticksPerSecond, simulatePhysics }: StoneRoomOptions = {}) {
  const stone: Record<string, FakeCell> = {};
  for (let cx = -3; cx <= 3; cx += 1) for (let z = -3; z <= 3; z += 1) for (let y = 60; y <= 66; y += 1) stone[`${cx},${y},${z}`] = "stone";
  stone["0,62,0"] = "air";
  stone["0,63,0"] = "air";
  const box = { ...stone, ...cells };
  const server = ticksPerSecond === undefined ? {} : { server: { ticksPerSecond } };
  return { box, ...createFakeBot({ cells: box, groundY: null, position: { x, y: 62, z: 0.5 }, carried, clock, simulatePhysics, ...server }) };
}
