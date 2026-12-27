// The owner's side of the chest board's asks: what is left of a loan in its chat call, and the reports of its chests it
// writes (plan 2026-12-23-collab-s2a-chests Task 11b). The asker's side runs through `agent-relations.test.ts`.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import { plotRow } from "../village/village-fixtures.test.ts";
import { ChestAsks } from "./chest-asks.ts";
import { ChestBoard, type ChestReport } from "./chest-board.ts";

const THREE_BREAD = [{ item: "bread", count: 3 }];

/** Theo's side of a chest board where Ayla may ask him: what his chat call is told, and what he writes of his chests. */
function ownerOf() {
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  chestBoard.join("Ayla");
  chestBoard.join("Theo");
  const runtime = new FakeRuntime();
  const logs: string[] = [];
  const time = { at: 1_000_000 };
  const chests = new ChestAsks({ self: "Theo", board: chestBoard, runtime, grantMinutes: 10, now: () => time.at, isOnline: () => true, score: async () => {}, log: (line) => logs.push(line), freeOf: () => () => ({ free: Infinity }) });
  const lentOpen = async () => (await chests.shown("Ayla", runtime.snapshot)).facts?.lentOpen?.list;
  return { chestBoard, runtime, logs, time, chests, lentOpen };
}

test("the owner's open-grant line lists what is left of the loan, and there is none once it is all taken", async () => {
  const h = ownerOf();
  h.chestBoard.post({ owner: "Theo", asker: "Ayla", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
  h.chestBoard.answer("Theo", "Ayla", { lend: "yes", places: [] }, h.time.at);
  assert.deepEqual(await h.lentOpen(), THREE_BREAD);
  const loan = h.chestBoard.loansTo("Ayla")[0]!;
  h.chestBoard.took(loan, [{ item: "bread", count: 2 }]);
  assert.deepEqual(await h.lentOpen(), [{ item: "bread", count: 1 }]);
  h.chestBoard.took(loan, [{ item: "bread", count: 1 }]);
  assert.equal((await h.chests.shown("Ayla", h.runtime.snapshot)).facts, undefined);
});

/** A chest of Theo's knowledge at x=`x`, holding `bread`. */
const breadChest = (x: number, bread: number) => ({ x, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "bread", count: bread }] });

test("the warehouse's chests are not the owner's to lend; with the protected areas not read whole the ask is not shown", async () => {
  const h = ownerOf();
  h.runtime.containers = [breadChest(5, 10), breadChest(-30, 2)];
  h.runtime.areas.push(plotRow(60, "warehouse", { x: 5, y: 64, z: 0 }, "Theo", { village: true }));
  h.chestBoard.post({ owner: "Theo", asker: "Ayla", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
  const held = async () => (await h.chests.shown("Ayla", h.runtime.snapshot)).facts?.asked?.held;
  assert.deepEqual(await held(), [{ item: "bread", count: 2 }]);
  h.runtime.readProtectedRegions = async () => ({ values: [], complete: false });
  assert.equal(await held(), undefined, "no chest is then sure to be no warehouse's");
  assert.equal(h.logs.filter((line) => line.includes("could not read my chests")).length, 1);
});

/** What Ayla saw in Theo's chest at x=`x`, `bread` of it left at `observedAt`. */
const sighting = (x: number, bread: number, observedAt = "2026-12-25T10:00:00.000Z"): ChestReport => ({
  by: "Ayla", dimension: "overworld", position: { x, y: 64, z: -3 }, blockName: "chest", slotCount: 27, contents: [{ slot: 0, item: "bread", count: bread }], observedAt,
});
const written = (report: ChestReport) => ({ operation: "report" as const, ...report });

test("the owner's next look writes what the asker saw; a send that throws is tried every 5 s until taken, logged once", async () => {
  const h = ownerOf();
  h.runtime.chestAccessFails.push("[RUNTIME_EXITED] gone", "[RUNTIME_EXITED] gone");
  h.chestBoard.report("Theo", sighting(10, 71));
  const sends = async (after: number) => { h.time.at += after; await h.chests.settle(); return h.runtime.chestAccesses.length; };
  assert.equal(await sends(0), 1);
  assert.equal(await sends(4_999), 1, "no second try inside 5 s");
  assert.equal(await sends(1), 2);
  assert.equal(await sends(5_000), 3, "taken");
  assert.equal(await sends(60_000), 3, "written once");
  assert.deepEqual(h.runtime.chestAccesses.at(-1), written(sighting(10, 71)));
  assert.equal(h.logs.filter((line) => line.includes("[RUNTIME_EXITED] gone")).length, 1);
});

test("a report the runtime refuses is logged and dropped", async () => {
  const h = ownerOf();
  h.runtime.chestAccessRefusal = "[ACTION_FAILED] no store";
  h.chestBoard.report("Theo", sighting(10, 71));
  await h.chests.settle();
  h.time.at += 60_000;
  await h.chests.settle();
  assert.equal(h.runtime.chestAccesses.length, 1);
  assert.equal(h.logs.filter((line) => line.includes("[ACTION_FAILED] no store")).length, 1);
});

test("a newer report of a chest replaces the one still unsent; another chest's is sent beside it", async () => {
  const h = ownerOf();
  h.runtime.chestAccessFails.push("[RUNTIME_EXITED] gone");
  h.chestBoard.report("Theo", sighting(10, 71));
  await h.chests.settle();
  const newer = sighting(10, 68, "2026-12-25T10:00:05.000Z");
  h.chestBoard.report("Theo", newer);
  h.chestBoard.report("Theo", sighting(20, 5));
  h.time.at += 5_000;
  await h.chests.settle();
  assert.deepEqual(h.runtime.chestAccesses, [written(sighting(10, 71)), written(newer), written(sighting(20, 5))]);
});

test("a report seen before the one still unsent, handed over after it, does not replace it", async () => {
  const h = ownerOf();
  h.runtime.chestAccessFails.push("[RUNTIME_EXITED] gone");
  const newer = sighting(10, 68, "2026-12-25T10:00:05.000Z");
  h.chestBoard.report("Theo", newer);
  await h.chests.settle();
  h.chestBoard.report("Theo", sighting(10, 71));
  h.time.at += 5_000;
  await h.chests.settle();
  assert.deepEqual(h.runtime.chestAccesses, [written(newer), written(newer)]);
});
