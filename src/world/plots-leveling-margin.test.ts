// A leveling job's margin is the bot's own row and no ground of its own, shown over the real store (plan 2026-12-28 Task 9g).
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ProtectedRegionStore, type PlotRegionRequest, type RegionRequest } from "../bot-data/protected-regions.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { MAX_LANDS } from "./plots.js";
import { protectedRegionAt, regionChangeRefusal, routeRefusingRegion, setProtectedRegionsProvider } from "./protected-regions.js";

/** Dirk's leveling margin, x -4..12, as `level_area` stores it: its own box, no plot, no land. */
const margin: RegionRequest = {
  dimension: "overworld", min: { x: -4, y: 56, z: -8 }, max: { x: 12, y: 72, z: 8 },
  owner: "Dirk", label: "leveling 9x9", reason: "Keep my own digging for fill away from the zone I am leveling.", createdBy: "Dirk",
};
/** A wall of Dirk's own inside that margin. */
const wall: RegionRequest = { ...margin, min: { x: 6, y: 64, z: -2 }, max: { x: 10, y: 66, z: 2 }, label: "stone wall", reason: "my wall" };
/** Ayla's home plot (x 6..26), as Dirk's village writer stores a neighbour who settles. */
const aylaHome: PlotRegionRequest = {
  dimension: "overworld", kind: "home", centre: { x: 16, y: 64, z: 0 },
  owner: "Ayla", label: "Ayla's home", reason: "a house on the village land", createdBy: "Dirk", village: true,
};
const inMargin = { x: 8, y: 64, z: 0 };

/** Dirk's store, closed with the test. */
const dirksStore = (t: TestContext) => ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));

/** What refuses Dirk at `cell`, by each reader that gives a village row way to own ground: its label, or null. */
function refusing(store: ProtectedRegionStore, cell: { x: number; y: number; z: number }) {
  const { bot } = createFakeBot({ username: "Dirk", dimension: "overworld" });
  setProtectedRegionsProvider(bot, () => store.list());
  return {
    build: protectedRegionAt(store.list(), "overworld", cell.x, cell.y, cell.z, "Dirk")?.label ?? null,
    dig: regionChangeRefusal(bot, cell, "dig") === null ? null : "refused",
    route: routeRefusingRegion(bot, store.list(), cell, "Dirk", false)?.label ?? null,
  };
}

const REFUSED = { build: "Ayla's home", dig: "refused", route: "Ayla's home" };
const OPEN = { build: null, dig: null, route: null };

/** The order the rows are stored in, and what then refuses Dirk inside the margin. */
const ORDERS = [
  {
    name: "a neighbour's house stays refused inside a margin stored before it, a margin left behind too",
    store: async (store: ProtectedRegionStore) => { await store.protect(margin); await store.protectPlot(aylaHome); },
    expected: REFUSED,
  },
  {
    name: "a neighbour's row written anew while a leveling runs keeps its ground inside the margin",
    store: async (store: ProtectedRegionStore) => {
      const first = await store.protectPlot(aylaHome);
      await store.protect(margin);
      assert.equal(first.kind === "created" && (await store.unprotect(first.region.regionId)).kind, "removed");
      await store.protectPlot(aylaHome);
    },
    expected: REFUSED,
  },
  {
    name: "a box the bot built keeps a later village row away, with a margin over the same cell",
    store: async (store: ProtectedRegionStore) => { await store.protect(wall); await store.protect(margin); await store.protectPlot(aylaHome); },
    expected: OPEN,
  },
];

for (const { name, store: arrange, expected } of ORDERS) test(name, async (t) => {
  const store = await dirksStore(t);
  await arrange(store);
  assert.deepEqual(refusing(store, inMargin), expected);
});

test("a leveling margin refuses no plot and counts no land", async (t) => {
  const store = await dirksStore(t);
  await store.protect(margin);
  const { village: _told, ...asked } = aylaHome; // a `protect_area` or a seen ask, not the village's card
  assert.equal((await store.protectPlot(asked)).kind, "created");
  // Lands up to one short of the limit, the margin the row that would fill it.
  const far = (index: number): RegionRequest => ({ ...wall, min: { x: index * 100, y: 64, z: 500 }, max: { x: index * 100, y: 66, z: 500 } });
  for (let index = 1; index < MAX_LANDS - 1; index += 1) assert.equal((await store.protect(far(index))).kind, "created", `land ${index}`);
  assert.equal((await store.protectPlot({ ...aylaHome, centre: { x: 0, y: 64, z: 900 }, owner: "Tom" })).kind, "created");
});
