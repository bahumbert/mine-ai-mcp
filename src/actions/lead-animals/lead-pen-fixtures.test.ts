/**
 * The pen scene of the `lead_animals` pen tests (moved from `lead-pen.test.ts` for plan 2026-12-14-animal-farm-capture-a3 task b5b, so the walk in and the way out share
 * it): a 5x5 inside with its two gates side by side in the middle of the south side, the fences round it, the bot outside on the real physics engine, the cows behind it.
 */
import { Vec3 } from "vec3";
import { type FakeCell } from "../../test-support/fake-bot/index.js";
import { leadAnimalsInputSchema } from "./contract.js";
import { cow, lead } from "./lead-fixtures.test.js";

/** A 5x5 inside (x 0..4, z 10..14) with its gates side by side in the middle of the south side (z 9): the first at x 2, the second at x 3. */
export const BOX = { min: { x: 0, y: 64, z: 10 }, max: { x: 4, y: 64, z: 14 } };
export const GATES = [{ x: 2, y: 64, z: 9 }, { x: 3, y: 64, z: 9 }];
const CLOSED = { name: "oak_fence_gate", properties: { facing: "south", open: false, powered: false, in_wall: false } } as const;

/** The pen's fences all round its ring, its gates (`gates`: both, or the first only; on any side, `facing` along the side) shut. */
export function penCells(gates: readonly { x: number; y: number; z: number }[] = GATES, facing: "south" | "east" = "south"): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let x = -1; x <= 5; x += 1) for (const z of [9, 15]) cells[`${x},64,${z}`] = "oak_fence";
  for (let z = 10; z <= 14; z += 1) for (const x of [-1, 5]) cells[`${x},64,${z}`] = "oak_fence";
  for (const gate of gates) cells[`${gate.x},64,${gate.z}`] = { ...CLOSED, properties: { ...CLOSED.properties, facing } };
  return cells;
}

/**
 * The pen with its gates on each of the other three sides (the south side is `GATES`), the bot starting 5 blocks off the gate's outside cell on the doorway axis with two cows
 * 2 blocks beside it: the exit's target and the frame's axes mirrored. `past` says the feet are outside the gate cell's outer face by at least the body's half width.
 */
export const SIDES = {
  north: { gates: [{ x: 2, y: 64, z: 15 }, { x: 3, y: 64, z: 15 }], facing: "south", start: [2.5, 20.5], past: (feet: Vec3) => feet.z > 16.3 },
  west: { gates: [{ x: -1, y: 64, z: 12 }, { x: -1, y: 64, z: 13 }], facing: "east", start: [-5.5, 12.5], past: (feet: Vec3) => feet.x < -1.3 },
  east: { gates: [{ x: 5, y: 64, z: 12 }, { x: 5, y: 64, z: 13 }], facing: "east", start: [10.5, 12.5], past: (feet: Vec3) => feet.x > 6.3 },
} as const;

/** With a pen `to` is the inside's centre; the sequence leads to the first gate's outside cell and walks in from there, whatever `to` is. */
export const PEN_INPUT = { animal: "cow", to: { x: 2, y: 64, z: 12 }, gates: GATES, box: BOX };
export const penRequest = (input: Record<string, unknown> = {}) => leadAnimalsInputSchema.parse({ ...PEN_INPUT, ...input });

/** The pen scene: the bot at the pen's south, the cows behind it, the fences and two shut gates, the real physics engine. */
export const penYard = (tps: number, extra: Record<string, unknown> = {}) => lead({ tps, simulatePhysics: true, blockUses: true, cells: penCells(), ...extra });

export const insideBox = (f: ReturnType<typeof lead>, id: number) => {
  const { x, z } = cow(f, id).position;
  return x >= BOX.min.x && x < BOX.max.x + 1 && z >= BOX.min.z && z < BOX.max.z + 1;
};
export const gateOpen = (f: ReturnType<typeof lead>, gate: { x: number; y: number; z: number }) => f.harness.bot.blockAt(new Vec3(gate.x, gate.y, gate.z))!.getProperties().open;
