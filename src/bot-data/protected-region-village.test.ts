// The protected-region store's village flag: on a plot the village told, and on a seen row.
import assert from "node:assert/strict";
import test from "node:test";
import { persistentBotData, temporaryBotData, tmpfsDirectory } from "../test-support/bot-data.js";
import { farBox, homePlot, markSeen } from "../test-support/region-requests.js";
import { ProtectedRegionStore, type PlotRegionRequest } from "./protected-regions.js";

test("a village plot is stored flagged, and the same call on an existing unflagged plot of the same centre sets the flag", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  const dirkHome: PlotRegionRequest = { ...homePlot, owner: "Dirk", label: "Dirk's home", reason: "My own home.", createdBy: "Dirk" };
  const dirkFarm: PlotRegionRequest = {
    dimension: "overworld", kind: "farm", centre: { x: 17, y: 64, z: 0 }, owner: "Dirk", label: "Dirk's farm", reason: "food", createdBy: "Dirk",
  };
  await store.protectPlot(dirkHome);
  assert.equal((await store.protectPlot(dirkFarm)).kind, "created");
  assert.deepEqual(store.list().map((region) => region.village === true), [false, false]);
  assert.equal((await store.protectPlot({ ...dirkFarm, village: true })).kind, "existing");
  assert.deepEqual(store.list().map((region) => region.village === true), [false, true]);
  assert.equal(store.list()[1]?.plot?.kind, "farm", "the flag is set on the same plot, not a new one");
});

test("the host's store takes a village farm of Dirk that touches only its own home, on that home's land", async (t) => {
  // Ayla's store: her home is her own row; Dirk's farm arrives as a village plot, owner Dirk, created by Ayla.
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  await store.protectPlot(homePlot);
  const outcome = await store.protectPlot({
    dimension: "overworld", kind: "farm", centre: { x: 17, y: 64, z: 0 }, owner: "Dirk", label: "Dirk's farm", reason: "food",
    createdBy: "Ayla", village: true,
  });
  assert.equal(outcome.kind, "created");
  assert.deepEqual(store.list()[1], {
    regionId: 2, dimension: "overworld", min: { x: 11, y: 60, z: -6 }, max: { x: 23, y: 74, z: 6 }, owner: "Dirk", label: "Dirk's farm",
    plot: { kind: "farm", centre: { x: 17, y: 64, z: 0 } }, landId: 1, heldBy: "Ayla", peer: false, village: true,
  });
});

test("the store takes a farm the village told over this bot's own loose box, keeps the box, and refuses the same ask that is not told", async (t) => {
  // Dirk's store (village run H5): Ayla's told home, a wall Dirk built and protected, then Ayla's farm over part of it.
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  const ofAyla = { dimension: "overworld", owner: "Ayla", reason: "told", createdBy: "Dirk" };
  await store.protectPlot({ ...ofAyla, kind: "home", centre: { x: 0, y: 64, z: 0 }, label: "Ayla's home", village: true });
  const wall = await store.protect({
    dimension: "overworld", min: { x: -2, y: 64, z: -23 }, max: { x: 8, y: 66, z: -21 }, owner: "Dirk", label: "stone wall", reason: "my wall", createdBy: "Dirk",
  });
  assert.equal(wall.kind, "created");
  const farm: PlotRegionRequest = { ...ofAyla, kind: "farm", centre: { x: 4, y: 64, z: -17 }, label: "Ayla's farm" };
  assert.equal((await store.protectPlot(farm)).kind, "plot_overlap", "not told by the village");
  assert.equal((await store.protectPlot({ ...farm, village: true })).kind, "created");
  assert.equal((await store.protectPlot({ ...farm, village: true })).kind, "existing");
  assert.deepEqual(store.list().map((region) => region.label), ["Ayla's home", "stone wall", "Ayla's farm"]);
});

test("shared scope: a village ask never flags a plot another host stored, and a peer's row is never village", async (t) => {
  // tmpfs (test-writing T3): the subject is what two hosts of one file see, not durability
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  using aylaData = storage.open("shared-village");
  using dirkData = storage.open("shared-village");
  const ayla = await ProtectedRegionStore.open(aylaData, "Ayla");
  const dirk = await ProtectedRegionStore.open(dirkData, "Dirk");
  await dirk.protectPlot({ ...homePlot, owner: "Dirk", label: "Dirk's home", createdBy: "Dirk" });
  await ayla.refresh();
  assert.equal((await ayla.protectPlot({ ...homePlot, owner: "Dirk", village: true })).kind, "existing");
  await dirk.refresh();
  assert.equal(dirk.list()[0]?.village, undefined, "Dirk's own row is not rewritten by Ayla's village ask");
  await ayla.protectPlot({ ...homePlot, centre: { x: 100, y: 64, z: 0 } });
  assert.equal((await ayla.protectPlot({
    ...homePlot, kind: "farm", centre: { x: 117, y: 64, z: 0 }, owner: "Tom", label: "Tom's farm", village: true,
  })).kind, "created");
  await dirk.refresh();
  assert.equal(dirk.list().find((region) => region.owner === "Tom")?.village, undefined, "a peer's row is never village");
});

test("setSeenVillage flags a seen row as a village row and clears the flag again; the flag survives a reload", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data, "Ayla");
  await store.protectPlot({ ...homePlot, owner: "Tom", seen: true });
  assert.equal(await store.setSeenVillage(1, true), true);
  assert.deepEqual(store.list().map((region) => [region.village, region.seen]), [[true, true]]);
  await store.reload();
  assert.deepEqual(store.list().map((region) => [region.village, region.seen]), [[true, true]], "after a reload too");
  assert.equal(await store.setSeenVillage(1, false), true);
  assert.equal(store.list()[0]?.village, undefined, "no village key once cleared");
  assert.equal(store.list()[0]?.seen, true);
});

test("setSeenVillage on a row that is not seen, or another bot's, or unknown, writes nothing", async (t) => {
  const storage = persistentBotData(t);
  const aylaData = storage.open("shared-world");
  const ayla = await ProtectedRegionStore.open(aylaData, "Ayla");
  await ayla.protectPlot({ ...homePlot, village: true });
  assert.equal(await ayla.setSeenVillage(1, false), false, "a told row is not changed");
  assert.equal(ayla.list()[0]?.village, true, "the told row keeps its flag");
  assert.equal(await ayla.setSeenVillage(99, true), false, "an unknown id");
  const tom = await ProtectedRegionStore.open(storage.open("shared-world"), "Tom");
  await tom.protect({ ...farBox(1), owner: "Tom", createdBy: "Tom", seen: false, village: false });
  markSeen(aylaData, 2);
  assert.equal(await ayla.setSeenVillage(2, true), false, "a row another bot stored is not flagged here");
  const reopened = await ProtectedRegionStore.open(storage.open("shared-world"), "Tom");
  assert.equal(reopened.list().find((region) => region.regionId === 2)?.village, undefined, "Tom's row is unchanged");
});
