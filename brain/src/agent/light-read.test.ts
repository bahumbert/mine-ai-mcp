// Tests of the unlit note a light read saves: each list at most 128 entries, the first ones kept (plan 2026-12-23-collab-s5-walls Task 2, design line "lists at most 128").
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Memory } from "../memory.ts";
import type { LightPlan } from "../skills/light-plan.ts";
import { noteUnlit, unreadLight } from "./light-read.ts";

const cells = (count: number) => Array.from({ length: count }, (_, index) => ({ x: index, y: 64, z: 0 }));
const planOf = (spots: number, noPlace: number): LightPlan => ({ uncovered: cells(spots), noSpot: noPlace, noPlace: cells(noPlace), points: spots + noPlace });

/** The memories one read saves, as the save seam receives them. */
async function savedBy(plan: LightPlan): Promise<Memory[]> {
  const memories: Memory[] = [];
  await noteUnlit(unreadLight(), plan, async (memory) => { memories.push(memory); return true; });
  return memories;
}

test("a village_unlit note keeps the first 128 spots and the first 128 no-place points: 129 of each are cut to 128", async () => {
  const [memory] = await savedBy(planOf(129, 129));
  assert.ok(memory?.kind === "village_unlit");
  assert.equal(memory.spots.length, 128);
  assert.equal(memory.noPlace.length, 128);
  assert.deepEqual(memory.spots[127], { x: 127, y: 64, z: 0 });
  assert.deepEqual(memory.noPlace[127], { x: 127, y: 64, z: 0 });
});

test("a village_unlit note of exactly 128 spots and 128 no-place points keeps all of them", async () => {
  const [memory] = await savedBy(planOf(128, 128));
  assert.ok(memory?.kind === "village_unlit");
  assert.equal(memory.spots.length, 128);
  assert.equal(memory.noPlace.length, 128);
});

test("a village_unlit note whose save failed is tried again at the next read, and not again once it is saved", async () => {
  const light = unreadLight();
  const answers = [false, true, true];
  let saves = 0;
  for (let read = 0; read < 3; read += 1) await noteUnlit(light, planOf(2, 1), async () => { saves += 1; return answers[read]!; });
  assert.equal(saves, 2, "the failed save is retried once; the third read finds the list saved and saves nothing");
});

test("a change of the no-place points alone is a change of the lists: a second note", async () => {
  const light = unreadLight();
  let saves = 0;
  for (const plan of [planOf(2, 1), planOf(2, 2)]) await noteUnlit(light, plan, async () => { saves += 1; return true; });
  assert.equal(saves, 2, "the same spots with one more no-place point: the lists differ, so a second note");
});
