// Progress lines of an improvement say "my" (the bot's own house); the answers keep "your" (plan 2026-12-22-level6-leftovers-brain, task 12).
import assert from "node:assert/strict";
import test from "node:test";
import type { KnownPlace } from "../mind.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const HOUSE: KnownPlace = { name: "hut", detail: "a temporary house", own: true, house: { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: { wall: "oak_planks", roof: "dirt" } } };
const CARRIED = [{ name: "dirt", count: 200 }, { name: "oak_planks", count: 200 }, { name: "cobblestone", count: 200 }, { name: "spruce_stairs", count: 200 }, { name: "spruce_slab", count: 200 }];
const STEP = { skill: "improve_house" as const, roles: ["roof" as const] };

test("an improvement reports my house from the walk to the final check, never your", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: CARRIED };
  const facts: string[] = [];
  const result = await runStep(STEP, { ...contextFor(runtime), ownHouse: () => HOUSE, progress: (fact) => facts.push(fact) });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(facts[0], "walking to my small medieval house at 0 64 2");
  assert.ok(facts.includes("building my small medieval house, part 1/10"), facts.join(" | "));
  assert.ok(facts.some((fact) => fact.startsWith("checking every block of my small medieval house is right")), facts.join(" | "));
  assert.deepEqual(facts.filter((fact) => fact.includes("your")), []);
});

test("an improvement's failed walk answers with your house, and its progress names my house", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: CARRIED };
  runtime.failNext.navigate = { error: "[NO_PATH] no route", status: "failed" };
  const facts: string[] = [];
  const result = await runStep(STEP, { ...contextFor(runtime), ownHouse: () => HOUSE, progress: (fact) => facts.push(fact) });
  assert.deepEqual(result, { status: "failed", detail: "could not reach your small medieval house at 0 64 2: [NO_PATH] no route" });
  assert.deepEqual(facts, ["walking to my small medieval house at 0 64 2"]);
});
