// The fetch answer names what the bot learned a use gives: a `get_items` or `hunt` answer for an item an `animal_use` note
// gained, while the used item is carried, ends with the fact (plan 2026-12-14-animal-farm-shearing f5). No list of items
// is in the code: the clause comes from the notes alone.
import assert from "node:assert/strict";
import test from "node:test";
import { runStep } from "../skills.ts";
import type { AnimalUse } from "../memory.ts";
import type { SkillContext } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const SHEARED: AnimalUse = { animal: "sheep", item: "shears", gained: [{ item: "white_wool", count: 3 }] };
const CLAUSE = " (shears: use_on takes white_wool without a kill)";

/** A bot carrying these items, near a sheep that drops white_wool (and a cow that drops beef). */
function sheepWorld(carrying: readonly { name: string; count: number }[]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.mobDrops = {
    white_wool: [{ mob: "sheep", chance: 1, hostile: false, loaded: 1 }],
    beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 1 }],
  };
  runtime.snapshot = { ...runtime.snapshot, inventory: [...carrying] };
  return runtime;
}

const shears = [{ name: "shears", count: 1 }];
const fetchWool = { skill: "get_items" as const, items: [{ item: "white_wool", count: 3 }] };
const huntWool = { skill: "hunt" as const, mob: "sheep", drop: "white_wool", count: 3 };
const detailOf = (result: { status: string; detail?: string }) => result.detail ?? "";
const knowing = (...uses: AnimalUse[]) => ({ animalUseNotes: () => uses });

test("a wool fetch with shears carried and the note ends with the clause", async () => {
  const result = await runStep(fetchWool, contextFor(sheepWorld(shears), knowing(SHEARED)));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(detailOf(result).endsWith(CLAUSE), detailOf(result));
});

test("a hunt for the item, done or failed, ends with the clause", async () => {
  const done = await runStep(huntWool, contextFor(sheepWorld(shears), knowing(SHEARED)));
  assert.equal(done.status, "done", JSON.stringify(done));
  assert.ok(detailOf(done).endsWith(CLAUSE), detailOf(done));
  const runtime = sheepWorld(shears);
  runtime.failures.collect_mob_drop = "[HUNT_TARGET_NOT_LOADED] No loaded sheep to hunt in sight.";
  const failed = await runStep(huntWool, contextFor(runtime, knowing(SHEARED)));
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.ok(detailOf(failed).endsWith(CLAUSE), detailOf(failed));
  assert.match(detailOf(failed), /^\[HUNT_TARGET_NOT_LOADED\] No loaded sheep to hunt in sight\./u, "the refusal text still leads");
});

const fetchBeef = { skill: "get_items" as const, items: [{ item: "beef", count: 2 }] };
const noClauseCases: readonly { readonly name: string; readonly step: typeof fetchWool | typeof huntWool | typeof fetchBeef; readonly carrying: readonly { name: string; count: number }[]; readonly extra: Partial<SkillContext> }[] = [
  { name: "no notes known to the context", step: fetchWool, carrying: shears, extra: {} },
  { name: "no note", step: fetchWool, carrying: shears, extra: knowing() },
  { name: "a note that gained nothing", step: fetchWool, carrying: shears, extra: knowing({ ...SHEARED, gained: [] }) },
  { name: "the used item not carried", step: fetchWool, carrying: [], extra: knowing(SHEARED) },
  { name: "the used item at count 0 (the bound of carried > 0)", step: fetchWool, carrying: [{ name: "shears", count: 0 }], extra: knowing(SHEARED) },
  { name: "a hunt without the used item", step: huntWool, carrying: [], extra: knowing(SHEARED) },
  { name: "another item than the note gained", step: fetchBeef, carrying: shears, extra: knowing(SHEARED) },
];

for (const { name, step, carrying, extra } of noClauseCases) test(`no clause: ${name}`, async () => {
  const result = await runStep(step, contextFor(sheepWorld(carrying), extra));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.doesNotMatch(detailOf(result), /use_on takes/u, detailOf(result));
});

test("each asked item that a note gained gets its clause, the same pair once; a stopped step gets none", async () => {
  const milked: AnimalUse = { animal: "cow", item: "bucket", gained: [{ item: "milk_bucket", count: 1 }] };
  const runtime = sheepWorld([...shears, { name: "bucket", count: 1 }]);
  runtime.mobDrops = { ...runtime.mobDrops, milk_bucket: [{ mob: "cow", chance: 1, hostile: false, loaded: 1 }] };
  const items = [{ item: "white_wool", count: 3 }, { item: "milk_bucket", count: 1 }];
  const twiceSheared: AnimalUse = { ...SHEARED, gained: [{ item: "white_wool", count: 1 }] };
  const result = await runStep({ skill: "get_items", items }, contextFor(runtime, knowing(SHEARED, twiceSheared, milked)));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(detailOf(result).endsWith(`${CLAUSE} (bucket: use_on takes milk_bucket without a kill)`), detailOf(result));
  assert.equal(detailOf(result).split("use_on takes white_wool").length, 2, "the pair is told once");
  const controller = new AbortController();
  controller.abort();
  const stopped = await runStep(fetchWool, contextFor(sheepWorld(shears), { signal: controller.signal, ...knowing(SHEARED) }));
  assert.deepEqual(stopped, { status: "stopped" });
});
