// One-action skills keep the walk's tool losses in both successful and failed model details.
import assert from "node:assert/strict";
import test from "node:test";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

test("equip best sends best to the runtime", async () => {
  const runtime = new FakeRuntime();
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "equip")?.input, { best: true });
  assert.deepEqual(result, { status: "done", detail: "wore the best carried gear" });
});

for (const failed of [false, true]) test(`go_to ${failed ? "failed" : "done"} detail ends with every loss on the way`, async () => {
  const runtime = new FakeRuntime();
  const result = { status: failed ? "failed" : "succeeded", navigation: { toolsLost: [
    { item: "iron_pickaxe", class: "pickaxe", remaining: "wooden_pickaxe" },
    { item: "wooden_shovel", class: "shovel", remaining: null },
  ] } };
  if (failed) runtime.failNext.navigate = { error: "[NAVIGATION_NO_PATH] blocked", result };
  else runtime.succeedNext.navigate = { result, effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 12, y: 60, z: 2 } }; } };
  const outcome = await runStep({ skill: "go_to", x: 12, y: 60, z: 2 }, contextFor(runtime));
  assert.equal(outcome.status, failed ? "failed" : "done");
  assert.match("detail" in outcome ? outcome.detail : "", /; iron_pickaxe broke on the way; wooden_pickaxe remains; wooden_shovel broke on the way; no shovel remains$/u);
  if (failed) assert.match("detail" in outcome ? outcome.detail : "", /^\[NAVIGATION_NO_PATH\]/u);
});
