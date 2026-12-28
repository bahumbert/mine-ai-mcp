import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Worker } from "node:worker_threads";
import { MAX_LANDS } from "../world/plots.js";
import { commitGate, persistentBotData, temporaryBotData, tmpfsDirectory } from "../test-support/bot-data.js";
import { captureStderr } from "../test-support/stderr.js";
import { ProtectedRegionStore, type PlotRegionRequest, type RegionRequest } from "./protected-regions.js";
import { BotDataWorkerLost, SqlBotData } from "./sql-bot-data.js";

const house: RegionRequest = {
  dimension: "overworld", min: { x: -6, y: 63, z: -3 }, max: { x: 0, y: 70, z: 3 },
  owner: "Ayla", label: "small medieval house", reason: "My own house.", createdBy: "Ayla",
};

const homePlot: PlotRegionRequest = {
  dimension: "overworld", kind: "home", centre: { x: 0, y: 64, z: 0 },
  owner: "Ayla", label: "Ayla's home", reason: "My own home.", createdBy: "Ayla",
};

/** A box `index` x 100 blocks away from the origin, the same size as `house`: a land of its own. */
const farBox = (index: number): RegionRequest => ({
  ...house, min: { ...house.min, x: index * 100 }, max: { ...house.max, x: index * 100 },
});

test("protecting stores a region once; the same box for the same owner returns it", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }), "Ayla");
  const first = await store.protect(house);
  assert.equal(first.kind, "created");
  assert.deepEqual(first.kind === "created" && first.region, {
    regionId: 1, dimension: "overworld", min: house.min, max: house.max, owner: "Ayla", label: "small medieval house",
    landId: null,
    heldBy: "Ayla", peer: false,
  });
  const again = await store.protect({ ...house, owner: "ayla", label: "renamed" });
  assert.equal(again.kind, "existing");
  assert.equal(store.list().length, 1);
  assert.equal((await store.protect({ ...house, owner: "Tom" })).kind, "created", "another owner is another region");
});

test("a region over the side limit or past the land limit is refused", async (t) => {
  const store = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }), "Ayla");
  assert.deepEqual(await store.protect({ ...house, max: { x: 64, y: 70, z: 3 } }), { kind: "too_large", side: 71 });
  for (let index = 0; index < MAX_LANDS; index += 1) {
    assert.equal((await store.protect(farBox(index))).kind, "created");
  }
  assert.deepEqual(await store.protect(house), { kind: "limit_reached" });
});

test("protect answers with the region read in the same operation", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data);
  const calls: string[] = [];
  const run = data.run.bind(data);
  const query = data.query.bind(data);
  const read = data.read.bind(data);
  const transaction = data.transaction.bind(data);
  data.run = ((operation, args) => { calls.push(operation.name); return run(operation, args); }) as SqlBotData["run"];
  data.query = (sql, ...parameters) => { calls.push("query"); return query(sql, ...parameters); };
  data.read = (sql, ...parameters) => { calls.push("read"); return read(sql, ...parameters); };
  data.transaction = (operation, context) => { calls.push("transaction"); return transaction(operation, context); };
  const outcome = await store.protect(house);
  assert.equal(outcome.kind, "created");
  assert.deepEqual(calls, ["protect-region"]);
  calls.length = 0;
  const removed = await store.unprotect(outcome.region.regionId);
  assert.equal(removed.kind === "removed" && removed.region.regionId, outcome.region.regionId);
  assert.deepEqual(calls, ["unprotect-region"]);
});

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

test("reload reads the regions another store on the same file wrote", async (t) => {
  // tmpfs (test-writing T3): the subject is what a second connection sees, not durability
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  using writer = storage.open("regions-reload");
  using reader = storage.open("regions-reload");
  const written = await ProtectedRegionStore.open(writer);
  const read = await ProtectedRegionStore.open(reader);
  await written.protect(house);
  assert.deepEqual(read.list(), []);
  await read.reload();
  assert.deepEqual(read.list().map((region) => region.label), ["small medieval house"]);
});

test("regions persist with bot data and are removed by id", async (t) => {
  // real persistence (test-writing T3): the subject is a reopen from disk, so the root is the default temp folder
  const storage = persistentBotData(t);
  {
    using data = storage.open("regions-test");
    const store = await ProtectedRegionStore.open(data, "Ayla");
    await store.protect(house);
    await store.protect({ ...house, owner: "Tom", label: "Tom's place" });
  }
  using reopened = storage.open("regions-test");
  const store = await ProtectedRegionStore.open(reopened, "Ayla");
  assert.deepEqual(store.list().map((region) => region.label), ["small medieval house", "Tom's place"]);
  const removed = await store.unprotect(1);
  assert.equal(removed.kind === "removed" && removed.region.label, "small medieval house");
  assert.deepEqual(await store.unprotect(1), { kind: "not_found" });
  assert.deepEqual(store.list().map((region) => region.regionId), [2]);
  assert.equal(reopened.read("SELECT created_by_bot_id FROM protected_regions")[0]?.created_by_bot_id, "Ayla");
});

test("a region write lost with its store worker reads the list again before it fails: it may have committed", async (t) => {
  captureStderr(t);
  const storage = persistentBotData(t, { directory: tmpfsDirectory() });
  const gate = commitGate();
  const workers: Worker[] = [];
  const data = await SqlBotData.open({
    storage: { kind: "persistent", root: storage.root },
    identity: { worldId: "regions-lost", scope: { kind: "shared" } },
    commitHold: gate.commitHold,
    onWorker: (worker) => workers.push(worker),
  });
  t.after(() => data.close());
  const store = await ProtectedRegionStore.open(data);
  // A row another connection wrote stands for one this store committed whose answer died with the worker.
  using other = storage.open("regions-lost");
  await (await ProtectedRegionStore.open(other)).protect(house);
  const loseWrite = async (write: () => Promise<unknown>) => {
    gate.arm();
    const lost = assert.rejects(write(), BotDataWorkerLost);
    await gate.killHeld(workers.at(-1)!);
    await lost;
  };

  assert.deepEqual(store.list(), []);
  await loseWrite(() => store.protect(farBox(2)));
  assert.deepEqual(store.list().map((region) => region.label), [house.label]);
  // The second death stops the store: the write still fails as lost, and the list stays as it was.
  await loseWrite(() => store.protect(farBox(3)));
  assert.deepEqual(store.list().map((region) => region.label), [house.label]);
});

test("shared scope: a region another host wrote is a peer's after refresh(), and refresh() otherwise does not reload", async (t) => {
  const storage = persistentBotData(t);
  const ayla = await ProtectedRegionStore.open(storage.open("shared-world"), "Ayla");
  const tom = await ProtectedRegionStore.open(storage.open("shared-world"), "Tom");
  await ayla.refresh(); // opening Tom's connection wrote the file's metadata: start from a settled version
  await ayla.protect(house);
  const before = ayla.list();
  assert.equal(await ayla.refresh(), false, "its own write does not count as a change from elsewhere");
  assert.equal(ayla.list(), before);

  await tom.protect({ ...house, owner: "Tom", label: "Tom's place", createdBy: "Tom" });
  assert.equal(ayla.list(), before, "nothing is seen before the refresh");
  assert.equal(await ayla.refresh(), true);
  const after = ayla.list();
  assert.deepEqual(after.map((region) => [region.label, region.heldBy, region.peer]), [
    ["small medieval house", "Ayla", false],
    ["Tom's place", "Tom", true],
  ]);
  assert.equal(await ayla.refresh(), false);
  assert.equal(ayla.list(), after);
});

test("unprotect of a region held by another bot returns not_held and keeps it", async (t) => {
  const storage = persistentBotData(t);
  const ayla = await ProtectedRegionStore.open(storage.open("shared-world"), "Ayla");
  const tom = await ProtectedRegionStore.open(storage.open("shared-world"), "Tom");
  await tom.protect({ ...house, owner: "Tom", createdBy: "Tom" });
  await ayla.refresh();
  const outcome = await ayla.unprotect(1);
  assert.equal(outcome.kind, "not_held");
  assert.equal(outcome.kind === "not_held" && outcome.region.heldBy, "Tom");
  assert.equal(ayla.list().length, 1);
  await tom.refresh();
  assert.equal(tom.list().length, 1, "the region is still stored");
  assert.equal((await tom.unprotect(1)).kind, "removed");
});

/** Sets a stored row's seen flag the way the zone pass will (no protect call writes it in this task). */
function markSeen(data: SqlBotData, regionId: number, seen: 0 | 1 = 1): void {
  data.transaction(
    (database) => database.prepare("UPDATE protected_regions SET seen = ? WHERE region_id = ?").run(seen, regionId),
    { name: "mark-seen" },
  );
}

test("a seen plot and a seen plain box read back flagged; a built box and another bot's row never do", async (t) => {
  const data = temporaryBotData({ closeAfter: t, botId: "Ayla" });
  const store = await ProtectedRegionStore.open(data, "Ayla");
  await store.protectPlot(homePlot);
  await store.protect({ ...farBox(1), label: "a free house" });
  await store.protect({ ...house, land: 1 });
  await store.protect({ ...farBox(2), owner: "Tom", createdBy: "Tom" });
  for (const regionId of [1, 2, 3, 4]) markSeen(data, regionId);
  const reopened = await ProtectedRegionStore.open(data, "Ayla");
  assert.deepEqual(reopened.list().map((region) => [region.regionId, region.seen, region.peer]), [
    [1, true, false],
    [2, true, false],
    [3, undefined, false],
    [4, undefined, true],
  ]);
});

test("removeSeen drops a row only while it is seen; a seen land's first plot re-points the land's other rows, with no release", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data);
  await store.protectPlot(homePlot);
  await store.protect({ ...house, land: 1 });
  await store.protectPlot({ ...homePlot, kind: "farm", centre: { x: 17, y: 64, z: 0 }, label: "farm" });
  markSeen(data, 1, 0);
  assert.equal(await store.removeSeen(1), false);
  assert.equal(store.list().length, 3, "the row that is no longer seen is kept");
  assert.equal(await store.removeSeen(99), false);
  markSeen(data, 1);
  assert.equal(await store.removeSeen(1), true);
  const byId = (regionId: number) => store.list().find((region) => region.regionId === regionId);
  assert.equal(byId(1), undefined, "the removed row is gone");
  assert.equal(byId(3)?.landId, null, "the farm, a plot, is the land's root");
  assert.equal(byId(2)?.landId, 3, "the built box points to the new root");
  assert.deepEqual(await store.released(), [], "a drop is not a release");
});

test("unprotect of a seen plot records its release for the next pass; an unseen plot records none", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data);
  await store.protectPlot(homePlot);
  await store.protectPlot({ ...homePlot, kind: "farm", centre: { x: 17, y: 64, z: 0 }, label: "farm" });
  markSeen(data, 1);
  assert.equal((await store.unprotect(1)).kind, "removed");
  assert.deepEqual(await store.released(), [
    { dimension: "overworld", kind: "home", centre: { x: 0, y: 64, z: 0 }, owner: "Ayla" },
  ]);
  assert.equal((await store.unprotect(2)).kind, "removed");
  assert.equal((await store.released()).length, 1, "the unseen farm records nothing");
});

test("removeSeen keeps a seen row another bot stored, even before this store has read it", async (t) => {
  const storage = persistentBotData(t);
  const aylaData = storage.open("shared-world");
  const ayla = await ProtectedRegionStore.open(aylaData, "Ayla");
  const tom = await ProtectedRegionStore.open(storage.open("shared-world"), "Tom");
  await tom.protect({ ...farBox(1), owner: "Tom", createdBy: "Tom" });
  markSeen(aylaData, 1); // Ayla's list was read before Tom's row: the row is not in her memory
  assert.equal(await ayla.removeSeen(1), false, "a row another bot stored is not removed here");
  const reopened = await ProtectedRegionStore.open(storage.open("shared-world"), "Tom");
  assert.equal(reopened.list().length, 1, "Tom's row is still stored");
});

test("unprotect of a row another bot stored, not yet read here, returns not_held and releases nothing", async (t) => {
  const storage = persistentBotData(t);
  const aylaData = storage.open("shared-world");
  const ayla = await ProtectedRegionStore.open(aylaData, "Ayla");
  const tom = await ProtectedRegionStore.open(storage.open("shared-world"), "Tom");
  await tom.protect({ ...farBox(1), owner: "Tom", createdBy: "Tom" });
  markSeen(aylaData, 1);
  const outcome = await ayla.unprotect(1);
  assert.equal(outcome.kind, "not_held");
  assert.equal(outcome.kind === "not_held" && outcome.region.heldBy, "Tom");
  assert.deepEqual(await ayla.released(), [], "nothing is released for another bot's row");
  const reopened = await ProtectedRegionStore.open(storage.open("shared-world"), "Tom");
  assert.equal(reopened.list().length, 1, "Tom's row is still stored");
});

test("unprotect of a seen plain box with no door removes it and records no release", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data);
  await store.protect({ ...farBox(1), label: "a free house" });
  markSeen(data, 1);
  assert.equal((await store.unprotect(1)).kind, "removed");
  assert.deepEqual(store.list(), []);
  assert.deepEqual(await store.released(), []);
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

/** A seen plain box of Ayla's (`house`), stored by another bot (Tom's zone pass), with its door on its centre block. */
const seenBoxWithDoor: RegionRequest = { ...house, owner: "Ayla", createdBy: "Tom", seen: true, door: { x: 0, y: 64, z: 0 } };

test("unprotect of a seen plain box records its release under its door, and a second store reads the same", async (t) => {
  const storage = persistentBotData(t);
  const store = await ProtectedRegionStore.open(storage.open("seen-box-door"));
  await store.protect(seenBoxWithDoor);
  assert.deepEqual(store.list().map((region) => [region.regionId, region.seen, region.plot]), [[1, true, undefined]]);
  assert.equal((await store.unprotect(1)).kind, "removed");
  assert.deepEqual(store.list(), []);
  const released = [{ dimension: "overworld", kind: null, centre: { x: 0, y: 64, z: 0 }, owner: "Ayla" }];
  assert.deepEqual(await store.released(), released);
  const reopened = await ProtectedRegionStore.open(storage.open("seen-box-door"));
  assert.deepEqual(await reopened.released(), released);
});

test("a seen plain box reads its door back, after reload too; a box with no door, not seen, or a peer's has none", async (t) => {
  const storage = persistentBotData(t);
  const store = await ProtectedRegionStore.open(storage.open("seen-box-read"), "Tom");
  const stored = await store.protect(seenBoxWithDoor);
  assert.equal(stored.kind, "created");
  const readDoor = () => store.list().map((region) => ["door" in region ? region.door : "no door", region.plot]);
  assert.deepEqual(readDoor(), [[{ x: 0, y: 64, z: 0 }, undefined]]);
  await store.reload();
  assert.deepEqual(readDoor(), [[{ x: 0, y: 64, z: 0 }, undefined]]);
  await store.protect({ ...farBox(1), owner: "Ayla", createdBy: "Tom", seen: true });
  await store.protect({ ...farBox(2), door: { x: 0, y: 64, z: 0 } });
  assert.deepEqual(store.list().slice(1).map((region) => "door" in region), [false, false]);
  const rival = await ProtectedRegionStore.open(storage.open("seen-box-read"), "Rival");
  assert.deepEqual(rival.list().map((region) => [region.peer, "door" in region]), [[true, false], [true, false], [true, false]]);
});

test("removeSeen of a seen plain box with a door records no release", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data);
  await store.protect(seenBoxWithDoor);
  assert.equal(await store.removeSeen(1), true);
  assert.deepEqual(store.list(), []);
  assert.deepEqual(await store.released(), []);
});

test("a plain box asked with a door and no seen stores no door: its unprotect records nothing", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data, "Ayla");
  await store.protect({ ...house, door: { x: 0, y: 64, z: 0 } });
  assert.equal((await store.unprotect(1)).kind, "removed");
  assert.deepEqual(await store.released(), []);
});

test("a release record with no kind (a plain box) reads back with kind null; the same record twice is kept once", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data);
  data.transaction(
    (database) => {
      const insert = database.prepare(
        "INSERT INTO released_seen (dimension, plot_kind, centre_x, centre_y, centre_z, owner) VALUES ('overworld', NULL, 0, 64, 0, 'Ayla') ON CONFLICT DO NOTHING",
      );
      insert.run();
      insert.run();
    },
    { name: "release-record-no-kind" },
  );
  assert.deepEqual(await store.released(), [
    { dimension: "overworld", kind: null, centre: { x: 0, y: 64, z: 0 }, owner: "Ayla" },
  ]);
});

test("a told farm one block off another bot's seen farm answers plot_overlap; the seen rows stay B's and seen", async (t) => {
  const storage = persistentBotData(t);
  const bStore = await ProtectedRegionStore.open(storage.open("shared-zone"), "B");
  await bStore.protectPlot({ ...homePlot, owner: "Ayla", createdBy: "B", seen: true });
  await bStore.protectPlot({ ...homePlot, owner: "Ayla", createdBy: "B", kind: "farm", centre: { x: 17, y: 64, z: 0 }, label: "farm", seen: true });
  const aStore = await ProtectedRegionStore.open(storage.open("shared-zone"), "A");
  const told = await aStore.protectPlot({ ...homePlot, owner: "Ayla", createdBy: "A", kind: "farm", centre: { x: 17, y: 64, z: 1 }, label: "card farm" });
  assert.equal(told.kind, "plot_overlap");
  assert.equal(told.kind === "plot_overlap" && told.region.heldBy, "B", "the overlapping row is B's");
  const same = await aStore.protectPlot({ ...homePlot, owner: "Ayla", createdBy: "A", kind: "farm", centre: { x: 17, y: 64, z: 0 }, label: "farm" });
  assert.equal(same.kind, "existing", "the same plot of B's stays existing");
  assert.equal((await aStore.protect({ ...house, owner: "Tom", createdBy: "A" })).kind, "created", "a box ask replaces no row of another bot");
  const reopened = await ProtectedRegionStore.open(storage.open("shared-zone"), "B");
  assert.deepEqual(reopened.list().map((region) => [region.regionId, region.seen, region.heldBy]), [
    [1, true, "B"],
    [2, true, "B"],
    [3, undefined, "A"],
  ]);
});

/** Ayla's store with a seen home of Tom's on 0 64 0 and, when `farm`, a seen farm of Tom's on 17 64 0 (touching it). */
async function storeWithSeenZone(t: TestContext, farm: boolean) {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data, "Ayla");
  await store.protectPlot({ ...homePlot, owner: "Tom", label: "Tom's home", seen: true });
  if (farm) await store.protectPlot({ ...homePlot, owner: "Tom", kind: "farm", centre: { x: 17, y: 64, z: 0 }, label: "farm", seen: true });
  return { data, store };
}

/** [regionId, seen, landId] of each stored row, in id order. */
const shape = (store: ProtectedRegionStore) => store.list().map((region) => [region.regionId, region.seen, region.landId]);

test("a told farm one block off a seen farm replaces it: one farm row, not seen", async (t) => {
  const { store } = await storeWithSeenZone(t, true);
  const told = await store.protectPlot({ ...homePlot, owner: "Tom", kind: "farm", centre: { x: 17, y: 64, z: 1 }, label: "card farm" });
  assert.equal(told.kind, "created");
  // The table has no AUTOINCREMENT: the deleted farm's id 2 is reused by the told farm (ids are max + 1).
  assert.deepEqual(shape(store), [[1, true, null], [2, undefined, 1]], "the seen farm is gone; the told farm joins the home's land");
});

test("a told small home replaces no seen row outside its own 9 x 9, though its 21 x 21 would reach it", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data, "Ayla");
  // The farm's 13 x 13 starts at x 8: past the small home's x 4, inside a full home plot's x 10.
  await store.protectPlot({ ...homePlot, owner: "Tom", kind: "farm", centre: { x: 14, y: 64, z: 0 }, label: "farm", seen: true });
  assert.equal((await store.protectPlot({ ...homePlot, owner: "Tom", label: "Tom's home", small: true })).kind, "created");
  assert.deepEqual(store.list().map((region) => region.seen), [true, undefined]);
});

test("a told plot on the centre of Tom's seen plot of its kind is the same row, not seen (a farm, a home)", async (t) => {
  // Case 1: a seen farm beside a seen home. Case 2: only a seen home.
  const cases = [
    { farm: true, plot: { kind: "farm" as const, centre: { x: 17, y: 64, z: 0 }, label: "farm" }, expected: [[1, true, null], [2, undefined, 1]] },
    { farm: false, plot: { kind: "home" as const, centre: { x: 0, y: 64, z: 0 }, label: "Tom's home" }, expected: [[1, undefined, null]] },
  ];
  for (const sameCentre of cases) {
    const { store } = await storeWithSeenZone(t, sameCentre.farm);
    assert.equal((await store.protectPlot({ ...homePlot, ...sameCentre.plot, owner: "Tom" })).kind, "existing");
    assert.deepEqual(shape(store), sameCentre.expected);
  }
});

test("a told home one block off a seen home takes its place, and joins the land of the farm it touches", async (t) => {
  const { store } = await storeWithSeenZone(t, true);
  // The seen home (id 1) is a farm's land root: told one block north (z), the home replaces it and touches the farm (id 2).
  const told = await store.protectPlot({ ...homePlot, owner: "Tom", centre: { x: 0, y: 64, z: 1 }, label: "Tom's home" });
  assert.equal(told.kind, "created");
  assert.deepEqual(shape(store), [[2, true, null], [3, undefined, 2]], "one land: the farm is the root and the told home joins it");
});

test("a told house, plot or claim's box, takes the seen home it overlaps and no seen farm or pen", async (t) => {
  const pen = { ...homePlot, owner: "Sam", kind: "pen" as const, centre: { x: -3, y: 64, z: 8 }, label: "pen", seen: true };
  const tom = { owner: "Tom", createdBy: "Ayla", village: true };
  for (const [name, told] of [
    ["plot", (store: ProtectedRegionStore) => store.protectPlot({ ...homePlot, ...tom, centre: { x: 0, y: 64, z: 1 } })],
    ["box", (store: ProtectedRegionStore) => store.protect({ ...house, ...tom })],
  ] as const) {
    const { store } = await storeWithSeenZone(t, false);
    assert.equal((await store.protectPlot(pen)).kind, "created", name);
    assert.equal((await told(store)).kind, "created", name);
    assert.deepEqual(store.list().map((region) => [region.owner, region.seen]), [["Sam", true], ["Tom", undefined]], name);
  }
});

test("a told farm or pen takes no seen home it overlaps", async (t) => {
  for (const [kind, centre] of [["pen", { x: -3, y: 64, z: 8 }], ["farm", { x: 4, y: 64, z: -4 }]] as const) {
    const { store } = await storeWithSeenZone(t, false);
    assert.equal((await store.protectPlot({ ...homePlot, owner: "Tom", kind, centre, village: true })).kind, "created", kind);
    assert.ok(store.list().some((region) => region.plot?.kind === "home" && region.seen === true), kind);
  }
});

test("an own home sharing a side with a seen row is created", async (t) => {
  const { store } = await storeWithSeenZone(t, false);
  const own = await store.protectPlot({ ...homePlot, centre: { x: 21, y: 64, z: 0 }, label: "Ayla's home" });
  assert.equal(own.kind, "created");
  assert.deepEqual(shape(store), [[1, true, null], [2, undefined, null]]);
});

test("a seen ask for the bot's own owner is refused, and nothing is stored", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data, "Ayla");
  await assert.rejects(store.protectPlot({ ...homePlot, seen: true }));
  await assert.rejects(store.protect({ ...house, seen: true }));
  assert.deepEqual(store.list(), []);
});

const openAyla = (t: TestContext) => ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }), "Ayla");

/** A seen plain box of Tom's, at `house`, stored by Ayla's zone pass. */
const seenTomBox: RegionRequest = { ...house, owner: "Tom", createdBy: "Ayla", seen: true };

/** Fills the store with `count` lands of Ayla's: plain boxes 100 blocks apart (`farBox`). */
async function fillLands(store: ProtectedRegionStore, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) assert.equal((await store.protect(farBox(index))).kind, "created");
}

test("a seen row counts no land: with 64 own lands a seen box and a seen plot are still created", async (t) => {
  const store = await openAyla(t);
  await fillLands(store, MAX_LANDS);
  assert.equal((await store.protect({ ...farBox(MAX_LANDS), owner: "Tom", seen: true })).kind, "created", "a seen box");
  assert.equal(
    (await store.protectPlot({ ...homePlot, owner: "Tom", centre: { x: 6500, y: 64, z: 0 }, seen: true })).kind,
    "created",
    "a seen plot",
  );
  assert.deepEqual(await store.protect(farBox(MAX_LANDS + 2)), { kind: "limit_reached" }, "a told box still takes a land");
});

test("64 seen rows count no land: an own box is still created", async (t) => {
  const store = await openAyla(t);
  for (let index = 0; index < MAX_LANDS; index += 1) {
    assert.equal((await store.protect({ ...farBox(index), owner: "Tom", seen: true })).kind, "created");
  }
  assert.equal((await store.protect(farBox(-1))).kind, "created");
  assert.equal(store.list().filter((region) => region.seen).length, MAX_LANDS);
});

test("a told box replaces the seen box it overlaps; a told box that shares no block in y leaves it beside", async (t) => {
  const overlapping = await openAyla(t);
  await overlapping.protect(seenTomBox);
  assert.equal((await overlapping.protect({ ...house, owner: "Tom", min: { ...house.min, x: -2 }, max: { ...house.max, x: 2 } })).kind, "created");
  assert.deepEqual(overlapping.list().map((region) => region.seen), [undefined], "one row, not seen");
  // The seen box spans y 63 to 70: a told box from y 70 shares that row, one from y 71 shares none.
  for (const [minY, rows] of [[70, 1], [71, 2]] as const) {
    const store = await openAyla(t);
    await store.protect(seenTomBox);
    await store.protect({ ...house, owner: "Tom", min: { ...house.min, y: minY }, max: { ...house.max, y: minY + 9 } });
    assert.equal(store.list().length, rows, `a told box from y ${minY}`);
  }
});

test("a seen box replaces no row: an overlapping seen box is stored beside it", async (t) => {
  const store = await openAyla(t);
  await store.protect(seenTomBox);
  assert.equal((await store.protect({ ...seenTomBox, min: { ...house.min, x: -2 }, max: { ...house.max, x: 2 } })).kind, "created");
  assert.equal(store.list().length, 2);
});

test("a seen plot replaces no row: one that overlaps a seen plot answers plot_overlap", async (t) => {
  const { store } = await storeWithSeenZone(t, false);
  assert.equal((await store.protectPlot({ ...homePlot, owner: "Tom", centre: { x: 1, y: 64, z: 0 }, seen: true })).kind, "plot_overlap");
  assert.deepEqual(shape(store), [[1, true, null]]);
});

test("the same seen row asked again stays seen: a plot and a plain box", async (t) => {
  const { store } = await storeWithSeenZone(t, false);
  assert.equal((await store.protectPlot({ ...homePlot, owner: "Tom", label: "Tom's home", seen: true })).kind, "existing");
  assert.deepEqual(shape(store), [[1, true, null]]);
  const box = await openAyla(t);
  await box.protect(seenTomBox);
  assert.equal((await box.protect(seenTomBox)).kind, "existing");
  assert.deepEqual(box.list().map((region) => region.seen), [true]);
});

test("a told plot in another dimension replaces no seen row of this one", async (t) => {
  const { store } = await storeWithSeenZone(t, false);
  assert.equal((await store.protectPlot({ ...homePlot, owner: "Tom", dimension: "nether", label: "nether home" })).kind, "created");
  assert.deepEqual(shape(store), [[1, true, null], [2, undefined, null]]);
});

test("an own plot over another bot's seen plot answers plot_overlap, and the seen row stays", async (t) => {
  const { store } = await storeWithSeenZone(t, false);
  assert.equal((await store.protectPlot({ ...homePlot, centre: { x: 5, y: 64, z: 0 } })).kind, "plot_overlap");
  assert.deepEqual(shape(store), [[1, true, null]]);
});

test("an own box over a seen farm is stored beside it: the seen farm is not replaced", async (t) => {
  const { store } = await storeWithSeenZone(t, true);
  const beside = { ...house, min: { ...house.min, x: 17 }, max: { ...house.max, x: 17 } };
  assert.equal((await store.protect(beside)).kind, "created");
  assert.deepEqual(shape(store), [[1, true, null], [2, true, 1], [3, undefined, null]]);
});

test("a told box of Tom's in a seen plot of its land is created inside it, and the plot turns told", async (t) => {
  const { store } = await storeWithSeenZone(t, false);
  assert.equal((await store.protect({ ...house, owner: "Tom", label: "Tom's house", land: 1 })).kind, "created");
  assert.deepEqual(shape(store), [[1, undefined, null], [2, undefined, 1]]);
});

test("a told village box over a seen box of this bot's is flagged village and told", async (t) => {
  const store = await openAyla(t);
  await store.protect(seenTomBox);
  assert.equal((await store.protect({ ...seenTomBox, seen: false, village: true })).kind, "existing");
  assert.deepEqual(store.list().map((region) => [region.seen, region.village]), [[undefined, true]]);
});

test("a told box of another owner replaces no seen row it misses: beside in x, beside in z, below in y, or in another dimension", async (t) => {
  // Each seen row misses the told box in one axis only (the house box: x -6..0, y 63..70, z -3..3, overworld).
  const misses: Array<[string, RegionRequest]> = [
    ["beside in x", { ...seenTomBox, min: { ...house.min, x: 1 }, max: { ...house.max, x: 7 } }],
    ["beside in z", { ...seenTomBox, min: { ...house.min, z: 4 }, max: { ...house.max, z: 10 } }],
    ["below in y", { ...seenTomBox, min: { ...house.min, y: 50 }, max: { ...house.max, y: 62 } }],
    ["in another dimension", { ...seenTomBox, dimension: "nether" }],
  ];
  for (const [name, seenRow] of misses) {
    const store = await openAyla(t);
    await store.protect(seenRow);
    // A told box of Bo's (another owner than the seen row's Tom) over the same place: it replaces no row it misses.
    assert.equal((await store.protect({ ...house, owner: "Bo" })).kind, "created", name);
    assert.deepEqual(store.list().map((region) => [region.owner, region.seen]), [["Tom", true], ["Bo", undefined]], name);
  }
});

test("a told box with no village flag over a seen box of the same corners is not a village row", async (t) => {
  const store = await openAyla(t);
  await store.protect(seenTomBox);
  assert.equal((await store.protect({ ...seenTomBox, seen: false })).kind, "existing");
  assert.deepEqual(store.list().map((region) => [region.seen, region.village === true]), [[undefined, false]]);
});

test("a told village box over an already told box of the same corners leaves that row unchanged", async (t) => {
  const store = await openAyla(t);
  assert.equal((await store.protect({ ...seenTomBox, seen: false })).kind, "created");
  assert.equal((await store.protect({ ...seenTomBox, seen: false, village: true })).kind, "existing");
  assert.deepEqual(store.list().map((region) => [region.seen, region.village === true]), [[undefined, false]]);
});

test("a seen plain box told by an ask for the same box loses its door: its centre is NULL and no release is made", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data);
  await store.protect(seenBoxWithDoor);
  assert.equal((await store.protect({ ...seenBoxWithDoor, seen: false })).kind, "existing");
  assert.deepEqual(data.read("SELECT seen, plot_kind, centre_x, centre_y, centre_z FROM protected_regions"), [
    { seen: 0, plot_kind: null, centre_x: null, centre_y: null, centre_z: null },
  ]);
  assert.equal((await store.unprotect(1)).kind, "removed");
  assert.deepEqual(await store.released(), []);
});
