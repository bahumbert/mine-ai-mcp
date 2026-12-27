import assert from "node:assert/strict";
import test from "node:test";
import type { ActOutcome } from "../body.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { sayingWhatFell } from "./fallen-said.ts";

const at = (x: number, block: string) => ({ x, y: 64, z: 0, block, reason: "block_not_carried" });

/** A build that ended with these blocks not back, as `build_structure` answers. */
const builtWith = (...left: readonly ReturnType<typeof at>[]) => ({ structure: { fallen: { restored: 0, left, leftCount: left.length } } });

const answered = (result: Record<string, unknown>): ActOutcome => ({ status: "succeeded", error: null, code: null, preempted: false, result });

/** A step whose one `build_structure` call asks `blocks` and answers `result`, then ends done. */
async function stepWith(runtime: FakeRuntime, result: Record<string, unknown>, { house = true, blocks = [] as readonly object[] } = {}): Promise<SkillResult> {
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  return sayingWhatFell(body, runtime, house, async () => {
    body.onAction?.("build_structure", { blocks }, 1, answered(result));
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
  assert.equal(detailOf(result), 'improved your house; came down when the block holding it was dug, and is not back: torch at 2 64 0 (block_not_carried); {"skill":"light_zone","zone":"interior"} sets a light in your home again');
});

test("the step again is offered only for a cell the step's builds ask that block in; no home light off a house step", async () => {
  const runtime = new FakeRuntime();
  runtime.blockKindOverrides = { torch: { emitLight: 14 } };
  const own = await stepWith(runtime, builtWith(at(2, "torch")), { house: false, blocks: [{ x: 2, y: 64, z: 0, block_name: "torch" }] });
  assert.match(detailOf(own), /; the same step sent again sets what is part of its build$/u);
  const other = await stepWith(runtime, builtWith(at(2, "torch")), { house: false });
  assert.doesNotMatch(detailOf(other), /sent again|light_zone/u);
});

test("a block a later build of the step asks to be air is not named lost", async () => {
  const runtime = new FakeRuntime();
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const result = await sayingWhatFell(body, runtime, false, async () => {
    body.onAction?.("build_structure", { blocks: [] }, 1, answered(builtWith(at(2, "torch"))));
    body.onAction?.("build_structure", { blocks: [{ x: 2, y: 64, z: 0, block_name: "air" }] }, 1, answered({}));
    return { status: "done", detail: "leveled" };
  });
  assert.equal(detailOf(result), "leveled");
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
  const result = await sayingWhatFell(body, runtime, false, async () => {
    body.onAction?.("build_structure", {}, 1, null);
    return { status: "done", detail: "built" };
  });
  assert.equal(detailOf(result), "built");
  assert.deepEqual(heard, ["build_structure"]);
  assert.equal(body.onAction, own);
});
