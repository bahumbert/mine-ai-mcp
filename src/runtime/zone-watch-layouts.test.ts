/**
 * Random village layouts through the bot's own store (plan 2026-12-27-collab-live-finds Task 9): signed houses, farms
 * and pens at random places round a chain, passes and cards in random order. No farm or pen the world shows is left
 * without a row once a pass has run, none loses its row again, and two passes in a row write nothing new.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { doors, farmAt, p, tellPlot, zoneScene, type Point, type Zone } from "../test-support/zone-watch-scene.js";
import type { FakeCell } from "../test-support/fake-bot/fake-world.js";
import { PLOT_CONTACT, plotBox, plotGap, sharedSide } from "../world/plots.js";

/** Seed 7 is the first that fails when a told house pushes a pen out. */
const SEEDS = 8;

/** A seeded generator (mulberry32): whole numbers from `low` to `high`. */
function dice(seed: number): (low: number, high: number) => number {
  let state = seed;
  return (low, high) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return low + Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * (high - low + 1));
  };
}

type Field = { readonly kind: "farm" | "pen"; readonly centre: Point };
type House = readonly [owner: string, door: Point];

/** A 5 x 5 fence ring round its middle, a gate on its north side. */
function penAt({ x, y, z }: Point): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  for (let dx = -2; dx <= 2; dx++) {
    for (let dz = -2; dz <= 2; dz++) if (Math.abs(dx) === 2 || Math.abs(dz) === 2) cells[`${x + dx},${y},${z + dz}`] = "oak_fence";
  }
  cells[`${x},${y},${z - 2}`] = "oak_fence_gate";
  return cells;
}

/** Ayla's house at the middle, one or two more whose squares may lie over it, and up to three farms and pens on them. */
function layout(roll: ReturnType<typeof dice>): { houses: House[]; fields: Field[] } {
  const houses: House[] = [["Ayla", p(0, 64, 0)], ["Bo", p(roll(8, 30), 64, roll(-24, 24))]];
  if (roll(0, 1) === 1) houses.push(["Cy", p(roll(-30, -8), 64, roll(-24, 24))]);
  const fields: Field[] = [];
  const wanted = roll(1, 3);
  for (let attempt = 0; attempt < 200 && fields.length < wanted; attempt++) {
    const kind = roll(0, 1) === 1 ? "pen" : "farm";
    const centre = p(roll(-30, 30), kind === "pen" ? 64 : 63, roll(-30, 30));
    const box = plotBox(kind, centre);
    // The world's farms and pens lie clear of each other and of the doors, and each on or beside a house's square.
    const clear = fields.every((other) => plotGap(box, plotBox(other.kind, other.centre)) !== -1)
      && houses.every(([, door]) => Math.abs(door.x - centre.x) > 4 || Math.abs(door.z - centre.z) > 4);
    const onLand = houses.some(([, door]) => plotGap(box, plotBox("home", door)) === -1 || sharedSide(box, plotBox("home", door)) >= PLOT_CONTACT);
    if (clear && onLand) fields.push({ kind, centre });
  }
  return { houses, fields };
}

const isRowOf = (zone: Zone, { kind, centre }: Field): boolean =>
  zone.store.list().some((row) => row.plot?.kind === kind && row.plot.centre.x === centre.x && row.plot.centre.z === centre.z);

/** A card of some of the village, houses first: a plot the store refuses is left, as the brain leaves it. */
async function card(zone: Zone, roll: ReturnType<typeof dice>, houses: readonly House[], fields: readonly Field[]): Promise<void> {
  for (const [owner, door] of houses) if (roll(0, 1) === 1) await tellPlot(zone.store, owner, "home", door);
  for (const { kind, centre } of fields) if (roll(0, 1) === 1) await tellPlot(zone.store, "Ayla", kind, centre);
}

test("random layouts: passes and cards in any order push out no farm or pen, and the rows settle", async (t) => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const roll = dice(seed);
    const { houses, fields } = layout(roll);
    const cells = Object.assign(doors(...houses.map(([, door]) => door)), ...fields.map(({ kind, centre }) => (kind === "pen" ? penAt(centre) : farmAt(centre))));
    const zone = await zoneScene(t, { cells });
    for (const [owner, door] of houses) await zone.sign(owner, door);
    const passFirst = roll(0, 1) === 1;
    const stored = new Set<Field>();
    for (const step of passFirst ? ["pass", "card", "pass", "card", "pass"] : ["card", "pass", "card", "pass"]) {
      await (step === "pass" ? zone.zones.passNow() : card(zone, roll, houses, fields));
      for (const field of fields) {
        if (isRowOf(zone, field)) stored.add(field);
        else assert.ok(!stored.has(field), `seed ${seed}: the ${field.kind} at ${field.centre.x} ${field.centre.z} lost its row after a ${step}`);
      }
    }
    const without = fields.filter((field) => !isRowOf(zone, field));
    assert.deepEqual(without, [], `seed ${seed}: no farm or pen without a row, ${zone.rows().join(", ")}`);
    const rows = zone.rows();
    for (const again of ["second", "third"]) {
      await zone.zones.passNow();
      assert.deepEqual(zone.rows(), rows, `seed ${seed}: the ${again} pass`);
    }
  }
});
