import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMemory } from "../agent/agent-memory.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { VillageBoard } from "./board.ts";
import { DIM, plotRow } from "./village-fixtures.test.ts";
import { VillageRows } from "./rows.ts";

// The memory the rows read is its land rows and claims; the stores the release does not read are stubs.
function rowsOver(areas: ProtectedArea[], runtime: FakeRuntime): VillageRows {
  const memory: Pick<AgentMemory, "areas" | "claims" | "home" | "places" | "memorize" | "rememberOwnOutcome"> = {
    areas,
    claims: [],
    home: null,
    places: [],
    memorize: async () => true,
    rememberOwnOutcome: () => undefined,
  };
  return new VillageRows({ self: "Dirk", board: new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined }), runtime, memory, log: () => undefined });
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
