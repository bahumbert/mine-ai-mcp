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
