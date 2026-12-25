import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMemory } from "../agent/agent-memory.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { VillageBoard } from "./board.ts";
import { DIM, plotRow } from "./village-fixtures.test.ts";
import { VillageRows } from "./rows.ts";

// The memory the rows read is its land rows and claims; the stores the release does not read are stubs.
function rowsOver(areas: ProtectedArea[], runtime: FakeRuntime, board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined })): VillageRows {
  const memory: Pick<AgentMemory, "areas" | "claims" | "home" | "places" | "memorize" | "rememberOwnOutcome"> = {
    areas,
    claims: [],
    home: null,
    places: [],
    memorize: async () => true,
    rememberOwnOutcome: () => undefined,
  };
  return new VillageRows({ self: "Dirk", board, runtime, memory, log: () => undefined });
}

test("a dropped move releases a told village farm of Ayla and keeps a seen village farm of hers", async () => {
  const runtime = new FakeRuntime();
  const told = plotRow(1, "farm", { x: 20, y: 64, z: 0 }, "Ayla", { village: true });
  const seen: ProtectedArea = { ...plotRow(2, "farm", { x: 40, y: 64, z: 0 }, "Ayla", { village: true }), seen: true };
  const areas = [told, seen];
  runtime.areas.push(...areas);
  const rows = rowsOver(areas, runtime);
  rows.releaseMove(DIM);
  await rows.writeCards(DIM, () => ({ owners: [], moveTo: null }));
  assert.deepEqual(areas.map((area) => area.regionId), [2], "the told farm is released, the seen farm stays");
});

test("an untold farm and pen of Ayla are released; her told farm, seen farm, home plot and non-village farm, Dirk's farm and a farm of another dimension stay", async () => {
  const runtime = new FakeRuntime();
  const told = plotRow(1, "farm", { x: 20, y: 64, z: 0 }, "Ayla", { village: true });
  const untoldFarm = plotRow(2, "farm", { x: 40, y: 64, z: 0 }, "Ayla", { village: true });
  const untoldPen = plotRow(3, "pen", { x: 60, y: 64, z: 0 }, "Ayla", { village: true });
  const seen: ProtectedArea = { ...plotRow(4, "farm", { x: 80, y: 64, z: 0 }, "Ayla", { village: true }), seen: true };
  const home = plotRow(5, "home", { x: 100, y: 64, z: 0 }, "Ayla", { village: true });
  const dirks = plotRow(6, "farm", { x: 120, y: 64, z: 0 }, "Dirk", { village: true });
  const nether = { ...plotRow(7, "farm", { x: 140, y: 64, z: 0 }, "Ayla", { village: true }), dimension: "nether" };
  const notVillage = plotRow(8, "farm", { x: 160, y: 64, z: 0 }, "Ayla");
  const areas = [told, untoldFarm, untoldPen, seen, home, dirks, nether, notVillage];
  runtime.areas.push(...areas);
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  board.tell("Ayla", "Dirk", { owner: "Ayla", dimension: DIM, door: null, temporary: false, houses: [], plots: [{ kind: "farm", centre: told.plot!.centre, owner: "Ayla" }] });
  const rows = rowsOver(areas, runtime, board);
  await rows.writeCards(DIM, () => ({ owners: ["Ayla"], moveTo: null }));
  assert.deepEqual(areas.map((area) => area.regionId), [1, 4, 5, 6, 7, 8], "the untold farm (2) and pen (3) are released, the rest stay");
});

test("a village warehouse of Ayla stays when a card that lists no plot is told: a card carries farms and pens only", async () => {
  const runtime = new FakeRuntime();
  const warehouse = plotRow(1, "warehouse", { x: 20, y: 64, z: 0 }, "Ayla", { village: true });
  const areas = [warehouse];
  runtime.areas.push(...areas);
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  board.tell("Ayla", "Dirk", { owner: "Ayla", dimension: DIM, door: null, temporary: false, houses: [], plots: [] });
  const rows = rowsOver(areas, runtime, board);
  await rows.writeCards(DIM, () => ({ owners: ["Ayla"], moveTo: null }));
  assert.deepEqual(areas.map((area) => area.regionId), [1], "the warehouse (1) is not a farm or pen the card left out, so it stays");
});
