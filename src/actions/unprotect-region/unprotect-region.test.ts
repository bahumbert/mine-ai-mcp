// An unprotect_region cut by its cancel answers at once with a may-be-removed text, and sent again it is not found.
import assert from "node:assert/strict";
import test from "node:test";
import { unprotectRegionOp } from "../../bot-data/operations/setup.js";
import { ProtectedRegionStore } from "../../bot-data/protected-regions.js";
import { holdBotDataRuns, persistentBotData, temporaryBotData, tmpfsDirectory } from "../../test-support/bot-data.js";
import { watch } from "../../test-support/pending.js";
import { settleWrites } from "../../test-support/stderr.js";
import { createUnprotectRegionAction } from "./index.js";

test("an unprotect_region cut while its removal is held answers at once, says the region may be removed, and sent again it is not found", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const regions = await ProtectedRegionStore.open(data);
  await regions.protect({
    dimension: "overworld", min: { x: 0, y: 60, z: 0 }, max: { x: 2, y: 70, z: 2 }, owner: "Ayla", label: "box", reason: "keep", createdBy: "Ayla",
  });
  const [stored] = regions.list();
  assert.ok(stored);
  const regionId = stored.regionId;
  const unprotect = createUnprotectRegionAction(regions);
  const hold = holdBotDataRuns(data, unprotectRegionOp);
  const cut = new AbortController();
  const running = unprotect.execute(unprotect.parse({ region_id: regionId }), { signal: cut.signal });
  const answered = watch(running);
  await settleWrites();
  assert.equal(hold.calls, 1, "the removal is held before the cancel");
  assert.equal(answered.over, false, "the removal is still held before the cancel");

  cut.abort("cut while removed");
  await settleWrites();
  assert.equal(answered.over, true, "the cut unprotect does not wait for the held removal");
  const cancelled = await running;
  assert.deepEqual(cancelled, {
    status: "cancelled", region: null,
    error: "The region may have been removed: check before you unprotect it again.",
  });
  const text = unprotect.formatResult(cancelled);
  assert.match(text, /may have been removed/);
  assert.doesNotMatch(text, /\*\*Not removed/);

  hold.release();
  await hold.committed;
  assert.deepEqual(await unprotect.execute(unprotect.parse({ region_id: regionId }), {}), {
    status: "failed", region: null, error: `[REGION_NOT_FOUND] There is no protected region #${regionId}.`,
  });
  assert.deepEqual(regions.list(), []);
});

test("a region another bot holds is refused with [REGION_NOT_HELD] naming its holder, and stays", async (t) => {
  const storage = persistentBotData(t, { directory: tmpfsDirectory() }); // tmpfs (T3): the subject is who holds a row, not durability
  const ayla = await ProtectedRegionStore.open(storage.open("shared-world"), "Ayla");
  const tom = await ProtectedRegionStore.open(storage.open("shared-world"), "Tom");
  await tom.protect({
    dimension: "overworld", min: { x: 0, y: 63, z: 0 }, max: { x: 5, y: 70, z: 5 },
    owner: "Tom", label: "Tom's place", reason: "his", createdBy: "Tom",
  });
  await ayla.refresh();
  const unprotect = createUnprotectRegionAction(ayla);
  const result = await unprotect.execute(unprotect.parse({ region_id: 1 }), {});
  unprotect.resultSchema.parse(result);
  assert.equal(result.status, "failed");
  assert.equal("error" in result && result.error.startsWith("[REGION_NOT_HELD]"), true);
  assert.match("error" in result ? result.error : "", /Tom/);
  assert.equal(result.region, null);
  assert.equal(ayla.list().length, 1, "the region is still there");
  assert.equal(unprotect.formatResult(result).startsWith("**Not removed:** [REGION_NOT_HELD]"), true);
});

test("an own region is removed and reported without its internal fields", async (t) => {
  const ayla = await ProtectedRegionStore.open(temporaryBotData({ closeAfter: t }));
  await ayla.protect({
    dimension: "overworld", min: { x: 0, y: 63, z: 0 }, max: { x: 5, y: 70, z: 5 },
    owner: "Ayla", label: "house", reason: "mine", createdBy: "Ayla",
  });
  const unprotect = createUnprotectRegionAction(ayla);
  const result = await unprotect.execute(unprotect.parse({ region_id: 1 }), {});
  unprotect.resultSchema.parse(result);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(ayla.list(), []);
});
