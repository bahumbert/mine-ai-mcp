// Tests of the pen answers that ask to be sent again (plan 2026-12-22-gate-owed Task T4): a ready note not saved is part done (`partly`) with
// the gates read or not read, and a new pen still says it took ground (`built`) while a mend does not. The other part-done and whole answers
// are pinned in pen.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { PenReadRuntime } from "../agent/pen-census-fixtures.test.ts";
import { planPen, type PenPlan } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import type { CarriedStack, Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillResult } from "../skills.ts";
import { PEN_LABEL } from "./pen.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const keyOf = ({ x, y, z }: Position): string => `${x},${y},${z}`;
const HOME: HomeRecord = {
  name: "home", door: at(0, 64, 0), facing: "north", dimension: "overworld",
  min: at(-2, 63, 0), max: at(2, 68, 4),
  house: { size: "small", style: "medieval", door: at(0, 64, 0), facing: "north", materials: {} },
};
/** The pen a new build with no place named makes (pen.test.ts `NEW_PAIR`): two gates, its gate in words, and the answer the build gives. */
const NEW_PAIR = planPen(at(-15, 64, 0), "west", 5, 2);
const NEW_BUILT = "pen of size 5 built at gate x=-15 y=64 z=0";
/** A one-gate size 5 pen beside the home (pen.test.ts `SIZE_5`): the gate the mend row uses. */
const SIZE_5 = planPen(at(0, 64, -1), "north", 5, 1);
const FENCES = (count: number, name = "oak_fence"): CarriedStack => ({ name, count });
const GATE = (count = 1, name = "oak_fence_gate"): CarriedStack => ({ name, count });
const penStep = (size: number) => stepSchema.parse({ skill: "pen", do: "build", size });
const NOT_SAVED = "; the note of your pen could not be saved: send pen build again to save it";

/** The answer as a `done` one; the test fails first when the step did not finish. */
function doneOf(result: SkillResult): Extract<SkillResult, { status: "done" }> {
  assert.equal(result.status, "done", JSON.stringify(result));
  return result as Extract<SkillResult, { status: "done" }>;
}

/** A bot beside HOME on flat ground carrying fences and gates; a note save can be made to fail for the pens it names. */
function rig() {
  const runtime = new PenReadRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: at(0, 64, 0), inventory: [FENCES(23), GATE(2)] };
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], spruce_fence: ["fences"], oak_fence_gate: ["fence_gates"], spruce_fence_gate: ["fence_gates"] };
  runtime.placesBuiltBlocks();
  const kept: { pen: KnownPen | null } = { pen: null };
  const failSave: { when: ((pen: KnownPen | null) => boolean) | null } = { when: null };
  const rememberPen = async (pen: KnownPen | null): Promise<boolean> => {
    if (failSave.when?.(pen) === true) return false;
    kept.pen = pen;
    return true;
  };
  return {
    runtime, kept, failSave,
    run: (step: ReturnType<typeof penStep>) => runStep(step, contextFor(runtime, { self: "self", home: () => HOME, pen: () => kept.pen, rememberPen })),
  };
}

/** A note as a skill that died after protecting would have left it: the note of the size 5 pen the step builds (`noteOf` in pen.test.ts). */
const noteOf = (plan: PenPlan, state: KnownPen["state"], regionId?: number): KnownPen => ({ state, box: plan.box, gate: plan.gate, facing: plan.facing, size: plan.inside.max.x - plan.inside.min.x + 1, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: HOME.door, ...(regionId !== undefined && { regionId }) });

const ownRegion = (regionId: number, plan: PenPlan): ProtectedArea => ({ regionId, label: PEN_LABEL, owner: "self", min: plan.box.min, max: plan.box.max });

/** Puts the ring's cells into the world, but for the ones `skip` names (fences, the gates in their cells). */
function standRing(runtime: PenReadRuntime, plan: PenPlan, skip: (index: number) => boolean = () => false): void {
  plan.ring.forEach((cell, index) => {
    if (!skip(index)) runtime.world.set(keyOf(cell), plan.gates.some((gate) => keyOf(gate) === keyOf(cell)) ? "oak_fence_gate" : "oak_fence");
  });
}

test("a new pen whose note is not saved at ready and whose gates are not read is part done and built (plan T4 R1)", async () => {
  const rigged = rig();
  rigged.failSave.when = (pen) => pen?.state === "ready";
  const result = doneOf(await rigged.run(penStep(5)));
  assert.equal(result.partly, true);
  assert.equal(result.built, true);
  assert.ok(result.detail.startsWith(`${NEW_BUILT}${NOT_SAVED}`), result.detail);
  assert.ok(result.detail.endsWith("; the gates were not read"), result.detail);
});

test("a new pen whose note is not saved at ready and whose gates read shut is part done and built, the shut gate said (plan T4 R1)", async () => {
  const rigged = rig();
  rigged.failSave.when = (pen) => pen?.state === "ready";
  for (const gate of NEW_PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), false);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", partly: true, built: true, detail: `${NEW_BUILT}${NOT_SAVED}; gate shut` });
});

test("a mended ready pen whose note is not saved and whose gate reads shut is part done and not built (plan T4 R1)", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_5, (index) => index % 3 === 0);
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  rigged.failSave.when = (pen) => pen?.state === "ready";
  rigged.runtime.openCells.set(keyOf(SIZE_5.gate), false);
  const result = doneOf(await rigged.run(penStep(5)));
  assert.equal(result.partly, true);
  assert.equal("built" in result, false, "a mend took no ground");
  assert.ok(result.detail.startsWith("pen mended: "), result.detail);
  assert.ok(result.detail.endsWith(`${NOT_SAVED}; gate shut`), result.detail);
});
