// A leveling margin and a member's house as the brain writes it: no cut, no refusal (plan 2026-12-28 Task 9g).
import assert from "node:assert/strict";
import test from "node:test";
import { LEVELING_LABEL } from "../protected-areas.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { writeHouses, type HouseSeen } from "./land.ts";

const HOST_DOOR = { x: 0, y: 64, z: 0 };
/** An open house 14 east of the host's: its area claim reaches x 6..24, over the host's plot (to x 10). */
const DIRKS: HouseSeen = { owner: "Dirk", door: { x: 14, y: 64, z: 0 }, min: { x: 6, y: 55, z: -9 }, max: { x: 24, y: 73, z: 9 } };

/** A host with its home plot and a leveling margin left behind, from `minX` east, by `holder`'s bot (absent: its own). */
async function hostWithMargin(minX: number, holder?: string) {
  const runtime = new FakeRuntime();
  runtime.seedLand({ home: HOST_DOOR });
  const margin: ProtectedArea = {
    regionId: 900, label: `${LEVELING_LABEL}9x9`, owner: holder ?? "self", min: { x: minX, y: 56, z: -12 }, max: { x: 30, y: 72, z: 12 },
    ...(holder !== undefined && { holder }),
  };
  runtime.areas.push(margin);
  const notes: string[] = [];
  const writer = { runtime, areas: [...runtime.areas], self: "self", dimension: "minecraft:overworld", log: (line: string) => notes.push(line) };
  const stored = () => writer.areas.filter((area) => area.owner === "Dirk").map((area) => [area.plot?.kind ?? "box", area.min.x, area.max.x]);
  return { writer, notes, stored };
}

test("writeHouses: a leveling margin over a member's door neither cuts their box nor refuses their house", async () => {
  const { writer, notes, stored } = await hostWithMargin(13);
  assert.deepEqual((await writeHouses(writer, [DIRKS])).map((entry) => entry.written), ["box"], notes.join("\n"));
  assert.deepEqual(stored(), [["box", 11, 24]], "cut clear of the host's plot only");
});

test("writeHouses: another bot's leveling margin over a member's plot leaves them their home plot", async () => {
  const { writer, notes, stored } = await hostWithMargin(20, "Una");
  const beyond: HouseSeen = { owner: "Dirk", door: { x: 21, y: 64, z: 0 }, min: { x: 20, y: 64, z: -1 }, max: { x: 22, y: 67, z: 1 } };
  assert.deepEqual((await writeHouses(writer, [beyond])).map((entry) => entry.written), ["plot"], notes.join("\n"));
  assert.deepEqual(stored(), [["home", 11, 31]]);
});
