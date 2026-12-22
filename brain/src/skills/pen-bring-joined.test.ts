// The bring's answer of the animals that walked in without being followers and of the ones that stand outside the pen (plan 2026-12-21-ranching-r3-fixes-a3 Task a3-3).
// A separate file: `pen.test.ts` is over its size limit and does not grow. Its rig is the minimal one a bring needs (a ready two-gate pen, the bot at the home door).
import assert from "node:assert/strict";
import test from "node:test";
import { leadAnimalsOutcomes } from "#src/actions/lead-animals/contract.ts";
import { stepSchema } from "../actions.ts";
import { PenReadRuntime } from "../agent/pen-census-fixtures.test.ts";
import { censusNow } from "../agent/pen-census.ts";
import { planPen, type PenPlan } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const keyOf = ({ x, y, z }: Position): string => `${x},${y},${z}`;
const HOME: HomeRecord = {
  name: "home", door: at(0, 64, 0), facing: "north", dimension: "overworld",
  min: at(-2, 63, 0), max: at(2, 68, 4),
  house: { size: "small", style: "medieval", door: at(0, 64, 0), facing: "north", materials: {} },
};
/** The two-gate pen a new one is built as (the site of `pen.test.ts`: the gate north of the door, the pen pointing north). */
const PAIR = planPen(at(0, 64, -1), "north", 5, 2);
const PEN_LABEL = "pen";
const bringStep = (animal = "cow") => stepSchema.parse({ skill: "pen", do: "bring", animal });

/** What `lead_animals` settles with after leading one cow to a pen: one inside, the gates read shut, the bot at the centre's side. */
const LED = { animal: "cow", food: "wheat", followed: 1, inside: 1, lost: 0, gateOpen: false, at: at(0, 64, -4) };

/** A bot at the home door with a ready two-gate pen of its own whose ring stands; `lead_animals` answers `result`. */
function bringing(result: Record<string, unknown>, animal?: string, note: { readonly saves: boolean } = { saves: true }): { progress: string[]; run(): Promise<SkillResult>; runtime: PenReadRuntime; saves: (KnownPen | null)[] } {
  const runtime = new PenReadRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: at(0, 64, 0) };
  runtime.placesBuiltBlocks();
  PAIR.ring.forEach((cell) => runtime.world.set(keyOf(cell), PAIR.gates.some((gate) => keyOf(gate) === keyOf(cell)) ? "oak_fence_gate" : "oak_fence"));
  const area: ProtectedArea = { regionId: 7, label: PEN_LABEL, owner: "self", min: PAIR.box.min, max: PAIR.box.max };
  runtime.areas.push(area);
  const controller = new AbortController();
  const kept: { pen: KnownPen | null } = { pen: { ...penOf(PAIR, "ready", 7), ...(animal !== undefined && { animal }) } };
  const saves: (KnownPen | null)[] = [];
  const rememberPen = async (pen: KnownPen | null): Promise<boolean> => {
    saves.push(pen);
    kept.pen = pen;
    return note.saves;
  };
  const holder = { get pens() { return kept.pen === null ? [] : [kept.pen]; }, penSaves: 0, saveCensus: (pen: KnownPen) => { kept.pen = pen; }, keepSeen: (pen: KnownPen) => { kept.pen = pen; } };
  const penCensus = () => censusNow(holder, runtime, () => undefined);
  runtime.succeedNext.lead_animals = { result };
  const progress: string[] = [];
  const context: Partial<SkillContext> = { progress: (fact) => progress.push(fact), self: "self", signal: controller.signal, home: () => HOME, pen: () => kept.pen, rememberPen, penCensus };
  return { runtime, saves, progress, run: () => runStep(bringStep(), contextFor(runtime, context)) };
}

/** A note of a pen as `newPen` saves it, with two gates. */
function penOf(plan: PenPlan, state: KnownPen["state"], regionId: number): KnownPen {
  return { state, box: plan.box, gate: plan.gate, facing: plan.facing, size: plan.inside.max.x - plan.inside.min.x + 1, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: HOME.door, regionId, gates: 2 };
}

test("a receipt with joined 1 says the animal that walked in, and the cows outside the pen by count and nearest distance from the gate", async () => {
  // The gate is (0,64,-1): the nearest of the three outside cows is 5 blocks away (horizontal, rounded), the others 6 and 7.
  // The nearest one is listed last, so a reading of the first cell alone fails here.
  const cows = [at(3, 64, 4), at(0, 64, 6), at(0, 64, 4)];
  const rigged = bringing({ ...LED, joined: 1, others: cows });
  assert.deepEqual(await rigged.run(), { status: "done", detail: "led 1 cow into the pen (0 lost), 1 more walked in; the gates read shut; 3 more cow outside your pen, the nearest 5 blocks from its gate at x=0 y=64 z=-1, at x=0 y=64 z=4: pen do:\"bring\" sent again leads those within 10.05 blocks of you while you are within 48 blocks of the gate" });
});

test("an outside cow at 58 blocks is within the reach of a bring from this pen and one at 59 is not (PEN_READ_RANGE + TEMPT_RANGE is 58.05)", async () => {
  // Reach: horizontal distance rounded, at most 58; 59 blocks is beyond it. The pen's gate is (0,64,-1), so the cells are 58 and 59 blocks south of it.
  const rigged = bringing({ ...LED, others: [at(0, 64, 57), at(0, 64, 58)] });
  assert.deepEqual(await rigged.run(), { status: "done", detail: "led 1 cow into the pen (0 lost); the gates read shut; 1 more cow outside your pen, the nearest 58 blocks from its gate at x=0 y=64 z=-1, at x=0 y=64 z=57: pen do:\"bring\" sent again leads those within 10.05 blocks of you while you are within 48 blocks of the gate" });
});

test("a joined animal with the gates not read says so: the joined text keeps its place before the gates clause", async () => {
  const rigged = bringing({ ...LED, joined: 1, gateOpen: null });
  assert.deepEqual(await rigged.run(), { status: "done", detail: "led 1 cow into the pen (0 lost), 1 more walked in; the gates were not read" });
});

test("two outside cows at the same distance: the first of them in the answer is named, and one beyond the reach alone gets no pen do clause", async () => {
  const tied = bringing({ ...LED, others: [at(0, 64, -6), at(0, 64, 4)] });
  assert.deepEqual(await tied.run(), { status: "done", detail: "led 1 cow into the pen (0 lost); the gates read shut; 2 more cow outside your pen, the nearest 5 blocks from its gate at x=0 y=64 z=-1, at x=0 y=64 z=-6: pen do:\"bring\" sent again leads those within 10.05 blocks of you while you are within 48 blocks of the gate" });

  const beyond = bringing({ ...LED, others: [at(0, 64, 58)] });
  assert.deepEqual(await beyond.run(), { status: "done", detail: "led 1 cow into the pen (0 lost); the gates read shut" });
});

test("a lead that brought no follower in but walked one in is not 'none came in': the count is inside plus joined", async () => {
  const rigged = bringing({ ...LED, followed: 1, inside: 0, lost: 0, joined: 1 });
  // The one follower stayed outside (followed minus inside, as before): the joined animal is not counted outside.
  assert.deepEqual(await rigged.run(), { status: "done", detail: "led 0 cow into the pen (0 lost, 1 outside), 1 more walked in; the gates read shut" });
  const saved = rigged.saves[rigged.saves.length - 1]!;
  assert.equal(saved?.lastBrought?.inside, 1, "the note counts the animal that walked in as brought");
});


test("a bring from a pen of one kind names it by that kind: the outside cows, the nearest one of a refusal and a note that cannot be saved (plan 2026-12-22-level6-d-fixes-brain B10, s12 S2 test 3)", async () => {
  // A cow led into a sheep pen: the answer says which pen, from the pen and not from the step's animal.
  const led = bringing({ ...LED, others: [at(0, 64, 4)] }, "sheep");
  assert.deepEqual(await led.run(), { status: "done", detail: "led 1 cow into the pen (0 lost); the gates read shut (your sheep pen); 1 more cow outside your sheep pen, the nearest 5 blocks from its gate at x=0 y=64 z=-1, at x=0 y=64 z=4: pen do:\"bring\" sent again leads those within 10.05 blocks of you while you are within 48 blocks of the gate" });

  const unsaved = bringing(LED, "cow", { saves: false });
  assert.deepEqual(await unsaved.run(), { status: "done", detail: "led 1 cow into the pen (0 lost); the gates read shut (your cow pen); the note of your cow pen could not be saved" });

  const none = bringing(LED, "cow");
  const error = leadAnimalsOutcomes.noneNear("cow", { distance: 30, at: at(0, 64, 29) }, 0);
  none.runtime.failNext.lead_animals = { error, result: { ...LED, status: "failed", error, followed: 0, inside: 0, gateOpen: null, nearest: at(0, 64, 29), group: null } };
  const refused = await none.run();
  assert.match(refused.status === "failed" ? refused.detail : "", /; the nearest stands 30 blocks from your cow pen's gate \(gate x=0 y=64 z=-1\): /u);
});

test("the bring's progress is the bot's own voice: it names its pen with `my`, by kind when the pen has one", async () => {
  for (const [animal, want] of [[undefined, "leading my cow into my pen"], ["cow", "leading my cow into my cow pen"]] as const) {
    const rigged = bringing(LED, animal);
    await rigged.run();
    assert.deepEqual(rigged.progress, [want]);
  }
});
