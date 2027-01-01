// The protected-region store's seen rows (another bot's sighting): what they read back, what a told ask replaces, what an
// unprotect of one records, and that they count no land.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { MAX_LANDS } from "../world/plots.js";
import { persistentBotData, temporaryBotData } from "../test-support/bot-data.js";
import { farBox, homePlot, house, markSeen } from "../test-support/region-requests.js";
import { ProtectedRegionStore, type RegionRequest } from "./protected-regions.js";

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
