import assert from "node:assert/strict";
import test from "node:test";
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

test("unprotect of a seen plain box removes it and records no release (its door is not stored yet)", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const store = await ProtectedRegionStore.open(data);
  await store.protect({ ...farBox(1), label: "a free house" });
  markSeen(data, 1);
  assert.equal((await store.unprotect(1)).kind, "removed");
  assert.deepEqual(store.list(), []);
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
