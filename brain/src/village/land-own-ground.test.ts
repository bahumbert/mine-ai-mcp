// A member's house box beside, over or under the host's own ground, as `writeHouses` keeps it (second review 2026-12-28 F1, F3).
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import { writeHouses, type HouseSeen } from "./land.ts";

const HOST_DOOR = { x: 0, y: 64, z: 0 };

/** A host with its home plot (x -10..10, rows 60..74), and a writer over its rows as they stand at each call. */
function host() {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const notes: string[] = [];
  const writer = () => ({ runtime, areas: [...runtime.areas], self: "self", dimension: "minecraft:overworld", log: (line: string) => notes.push(line) });
  /** Writes the house: what was written, then the x span of each box its owner holds. */
  const written = async (house: HouseSeen) => {
    const over = writer();
    const [outcome] = await writeHouses(over, [house]);
    return [outcome?.written, ...over.areas.filter((area) => area.owner === house.owner).map((area) => `${area.min.x} ${area.max.x}`)];
  };
  return { runtime, notes, written };
}

test("writeHouses: a house over or under the host's own plot, sharing no block or some rows, is kept as a box clear of it (review 2026-12-28 F1)", async () => {
  // `rows`: the heights kept, none cut from the columns.
  const cases = [
    { name: "on a hill", door: { x: 6, y: 90, z: 0 }, min: { x: 2, y: 89, z: -4 }, max: { x: 10, y: 95, z: 4 }, rows: [89, 95] },
    { name: "partly at the plot's heights", door: { x: 6, y: 76, z: 0 }, min: { x: 2, y: 72, z: -4 }, max: { x: 10, y: 81, z: 4 }, rows: [75, 81] },
    { name: "under it", door: { x: 6, y: 56, z: 0 }, min: { x: 2, y: 55, z: -4 }, max: { x: 10, y: 62, z: 4 }, rows: [55, 59] },
  ];
  for (const { name, rows, ...house } of cases) {
    const { runtime, notes, written } = host();
    assert.deepEqual(await written({ owner: "Dirk", ...house }), ["box", "2 10"], `${name}: ${notes.join("\n")}`);
    const stored = runtime.areas.find((area) => area.owner === "Dirk")!;
    assert.deepEqual([stored.min.y, stored.max.y], rows, name);
    assert.deepEqual(await written({ owner: "Dirk", ...house }), ["kept", "2 10"], name);
  }
});

test("writeHouses: a box of the bot's own cuts a member's house box stored after it, and one stored later only a write after the box is rewritten (review 2026-12-28 F3)", async () => {
  const { runtime, written } = host();
  const house: HouseSeen = { owner: "Dirk", door: { x: 14, y: 64, z: 0 }, min: { x: 11, y: 63, z: -4 }, max: { x: 18, y: 68, z: 4 } };
  const grown: HouseSeen = { ...house, max: { x: 19, y: 68, z: 4 } };
  assert.deepEqual(await written(house), ["box", "11 18"]);
  await runtime.protectRegion({ min: { x: 16, y: 60, z: -2 }, max: { x: 20, y: 96, z: 2 }, label: "stone wall", reason: "test" });
  assert.deepEqual(await written(house), ["kept", "11 18"]);
  // The room grew: the new box is cut by what was older than the row it replaces. Its row is younger than the wall, so the
  // next write cuts it (known limit, `land-plots.md`).
  assert.deepEqual(await written(grown), ["box", "11 19"]);
  assert.deepEqual(await written(grown), ["box", "11 15"]);
  // A house not stored yet is cut by every box of the bot's own.
  assert.deepEqual(await written({ ...house, owner: "Mia", door: { x: 14, y: 92, z: 0 }, min: { x: 11, y: 91, z: -4 }, max: { x: 18, y: 95, z: 4 } }), ["box", "11 15"]);
});
