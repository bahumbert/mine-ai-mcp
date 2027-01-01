// The protected-region store's plots and lands: overlap, the built boxes of a land, its root, what a plot must touch.
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_LANDS } from "../world/plots.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { farBox, homePlot, house } from "../test-support/region-requests.js";
import { ProtectedRegionStore } from "./protected-regions.js";

test("a plot is stored with its kind, centre and land", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  const outcome = await store.protectPlot(homePlot);
  assert.deepEqual(outcome, {
    kind: "created",
    region: {
      regionId: 1, dimension: "overworld", min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 74, z: 10 },
      owner: "Ayla", label: "Ayla's home", plot: { kind: "home", centre: { x: 0, y: 64, z: 0 } }, landId: null,
      heldBy: "Ayla", peer: false,
    },
  });
  assert.deepEqual(await store.protectPlot(homePlot), { kind: "existing", region: outcome.kind === "created" ? outcome.region : null });
});

test("two overlapping plots posted together: one created, one plot_overlap", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  // Both requests are sent before either answer is awaited: the decision and the write are one operation, so the
  // second sees the first's row and refuses it (review 2026-12-22 SF6, spec D2).
  const [first, second] = await Promise.all([
    store.protectPlot(homePlot),
    store.protectPlot({ ...homePlot, centre: { x: 1, y: 64, z: 0 }, label: "next door" }),
  ]);
  assert.deepEqual([first.kind, second.kind].sort(), ["created", "plot_overlap"]);
  const refused = first.kind === "plot_overlap" ? first : second;
  assert.equal(refused.kind === "plot_overlap" && refused.region.regionId, 1);
  assert.equal(store.list().length, 1, "the refused plot is not stored");
});

test("a built box joins its plot's land and counts no land", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  await store.protectPlot(homePlot);
  const built = await store.protect({ ...house, land: 1 });
  assert.equal(built.kind, "created");
  assert.equal(built.kind === "created" && built.region.landId, 1);
  assert.equal(built.kind === "created" && built.region.plot, undefined, "a built box is no plot");
  const inside = { ...house, min: { ...house.min, x: -2 }, max: { ...house.max, x: 2 } };
  assert.equal((await store.protect({ ...inside, land: 1 })).kind, "created", "a second built box joins too");
  for (let index = 1; index < MAX_LANDS; index += 1) {
    assert.equal((await store.protect(farBox(index))).kind, "created", "the home is the first of the 64 lands");
  }
  assert.deepEqual(await store.protect(farBox(MAX_LANDS)), { kind: "limit_reached" }, "the built boxes took no land");
  assert.equal((await store.protect({ ...inside, owner: "Tom", land: 1 })).kind, "land_not_plot", "Tom has no plot here");
});

test("a built box outside its plot is refused", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  await store.protectPlot(homePlot);
  const outside = { ...house, min: { ...house.min, x: 20 }, max: { ...house.max, x: 25 }, land: 1 };
  assert.deepEqual(await store.protect(outside), { kind: "built_box_outside_plot", regionId: 1 });
  assert.equal(store.list().length, 1, "the refused box is not stored");
});

test("a land with no plot left keeps its built box: a plot is made again, the box goes by its id, and it is no plot", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  const home = await store.protectPlot(homePlot);
  assert.equal(home.kind === "created" && home.region.regionId, 1);
  const box = await store.protect({ ...house, land: 1 });
  assert.equal(box.kind === "created" && box.region.regionId, 2);
  await store.unprotect(1);
  assert.deepEqual(store.list().map((region) => region.regionId), [2], "the box is still listed and protected");
  assert.equal(store.list()[0]?.landId, null, "the box is the land's first row now and counts one land");
  const again = await store.protectPlot(homePlot);
  assert.equal(again.kind === "created" && again.region.regionId, 3, "a home plot at the same centre is created again");
  assert.deepEqual(await store.protect({ ...farBox(3), land: 2 }), { kind: "land_not_plot", regionId: 2 }, "a box is no plot to name as land");
  await store.unprotect(2);
  assert.deepEqual(store.list().map((region) => region.regionId), [3], "the box goes by its id, the plot stays");
});

test("a built box may be taller than its plot: only its columns must lie in the plot", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  await store.protectPlot(homePlot);
  // The home plot's rows are 60 to 74; this box reaches 40 to 90 and stands in the plot's columns.
  const tall = { ...house, min: { ...house.min, y: 40 }, max: { ...house.max, y: 90 }, land: 1 };
  const built = await store.protect(tall);
  assert.equal(built.kind === "created" && built.region.landId, 1, "the tall box joins the home's land");
  const wide = { ...house, min: { ...house.min, x: 8 }, max: { ...house.max, x: 14 }, land: 1 };
  assert.deepEqual(await store.protect(wide), { kind: "built_box_outside_plot", regionId: 1 }, "a box past the plot's columns is refused");
});

test("deleting a land's first plot makes its first plot the root and re-points the rest; a later member changes nothing", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  await store.protectPlot(homePlot);
  // The built box gets the smaller id, so a plain lowest-id successor would pick it over the farm.
  assert.equal((await store.protect({ ...house, land: 1 })).kind, "created");
  const farm = await store.protectPlot({ ...homePlot, kind: "farm", centre: { x: 17, y: 64, z: 0 }, label: "farm" });
  assert.equal(farm.kind === "created" && farm.region.regionId, 3);
  const byId = (regionId: number) => store.list().find((region) => region.regionId === regionId);
  await store.unprotect(1);
  assert.equal(byId(3)?.landId, null, "the farm, a plot, is the land's root");
  assert.equal(byId(2)?.landId, 3, "the built box points to the new root");
  await store.unprotect(2);
  assert.equal(byId(3)?.landId, null, "removing a later member changes nothing");
  assert.equal(store.list().length, 1);
});

test("deleting a land's first plot re-points the rest", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  await store.protectPlot(homePlot);
  const farm = await store.protectPlot({ ...homePlot, kind: "farm", centre: { x: 17, y: 64, z: 0 }, label: "farm" });
  assert.equal(farm.kind === "created" && farm.region.landId, 1, "a farm sharing 13 blocks of a side joins the home's land");
  await store.unprotect(1);
  assert.equal(store.list()[0]?.landId, null, "the farm is the land's first plot now");
  await store.unprotect(2);
  const reused = await store.protect(farBox(1));
  assert.equal(reused.kind === "created" && reused.region.regionId, 1, "the id 1 is reused by a new row");
  assert.equal(reused.kind === "created" && reused.region.landId, null, "and starts its own land");
  assert.deepEqual(await store.protect({ ...house, land: 1 }), { kind: "land_not_plot", regionId: 1 }, "no plot of the land is left to build in");
});

test("a farm or pen plot must share PLOT_CONTACT blocks of a side with its land", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  await store.protectPlot(homePlot);
  assert.deepEqual(await store.protectPlot({ ...homePlot, kind: "pen", centre: { x: 40, y: 64, z: 0 }, label: "pen" }), { kind: "not_touching", plotKind: "pen" });
  assert.equal((await store.protectPlot({ ...homePlot, kind: "pen", centre: { x: 18, y: 64, z: 0 }, label: "pen" })).kind, "created", "a pen beside the home's east side, sharing 15 blocks of it");
});
