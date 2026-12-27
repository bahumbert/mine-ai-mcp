import assert from "node:assert/strict";
import test from "node:test";
import type { ActOutcome } from "../body.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { sayingWhatFell } from "./fallen-said.ts";

const at = (x: number, block: string) => ({ x, y: 64, z: 0, block });

/** A build that ended with these blocks not back, as `build_structure` answers. */
const builtWith = (...left: readonly ReturnType<typeof at>[]) => ({ structure: { fallen: { restored: 0, left, leftCount: left.length } } });

/** A step whose one `build_structure` call answers `result`, then ends done. */
async function stepWith(runtime: FakeRuntime, result: Record<string, unknown>): Promise<SkillResult> {
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  return sayingWhatFell(body, runtime, async () => {
    body.onAction?.("build_structure", {}, 1, { status: "succeeded", error: null, code: null, preempted: false, result } satisfies ActOutcome);
    return { status: "done", detail: "improved your house" };
  });
}

/** The words of a step that answered: a stopped one has none. */
function detailOf(result: SkillResult): string {
  assert.ok(result.status !== "stopped");
  return result.detail;
}

test("a step's answer names a block its build could not put back, and the light step for a light", async () => {
  const runtime = new FakeRuntime();
  runtime.blockKindOverrides = { torch: { emitLight: 14 } };
  const result = await stepWith(runtime, builtWith(at(2, "torch")));
  assert.equal(result.status, "done");
  assert.match(detailOf(result), /improved your house; came down when the block holding it was dug, and is not back: torch at 2 64 0; the same step sent again sets what is part of its build; \{"skill":"light_zone","zone":"interior"\} sets a light/u);
});

test("a block a later part placed again is not named", async () => {
  const runtime = new FakeRuntime();
  runtime.world.set("2,64,0", "oak_door");
  const result = await stepWith(runtime, builtWith(at(2, "oak_door")));
  assert.equal(detailOf(result), "improved your house");
});

test("a build with nothing down adds no words and leaves the body's own watcher in place", async () => {
  const runtime = new FakeRuntime();
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const heard: string[] = [];
  const own: NonNullable<Body["onAction"]> = (tool) => void heard.push(tool);
  body.onAction = own;
  const result = await sayingWhatFell(body, runtime, async () => {
    body.onAction?.("build_structure", {}, 1, null);
    return { status: "done", detail: "built" };
  });
  assert.equal(detailOf(result), "built");
  assert.deepEqual(heard, ["build_structure"]);
  assert.equal(body.onAction, own);
});
