// Tests of the pen skill (plan 2026-12-14-animal-farm-pen Task a6): the build, its refusals, its durable note and its resume.
import assert from "node:assert/strict";
import test from "node:test";
import { buildStructureOutcomes } from "#src/actions/build-structure/contract.ts";
import { useGateOutcomes } from "#src/actions/use-gate/contract.ts";
import { stepSchema } from "../actions.ts";
import { planPen, type PenPlan } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { personaSkills } from "../persona.ts";
import type { CarriedStack, Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { PEN_LABEL } from "./pen.ts";
import { ownHousesOf } from "./set-home.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const keyOf = ({ x, y, z }: Position): string => `${x},${y},${z}`;
const HOME: HomeRecord = {
  name: "home", door: at(0, 64, 0), facing: "north", dimension: "overworld",
  min: at(-2, 63, 0), max: at(2, 68, 4),
  house: { size: "small", style: "medieval", door: at(0, 64, 0), facing: "north", materials: {} },
};
/** The site flat grass beside HOME chooses for a size 3 pen (pen-site.test.ts `flat ground beside the home`): the gate north of the door, the pen pointing north. */
const SIZE_3 = planPen(at(0, 64, -1), "north", 3);
const FENCES = (count: number, name = "oak_fence"): CarriedStack => ({ name, count });
const GATE = (count = 1, name = "oak_fence_gate"): CarriedStack => ({ name, count });
const penStep = (size: number) => stepSchema.parse({ skill: "pen", do: "build", size });
const releaseStep = stepSchema.parse({ skill: "pen", do: "release" });
const detailOf = (result: SkillResult): string => (result.status === "stopped" ? "" : result.detail);

interface Rig {
  readonly runtime: FakeRuntime;
  readonly controller: AbortController;
  /** The pen note as the agent keeps it now (what the skill's `pen` reads). */
  readonly kept: { pen: KnownPen | null };
  /** Every save the skill asked for, with the foreground tools submitted when it asked. */
  readonly saves: { readonly pen: KnownPen | null; readonly after: readonly string[] }[];
  readonly failSave: { when: ((pen: KnownPen | null) => boolean) | null };
  run(step: ReturnType<typeof penStep> | typeof releaseStep, extra?: Partial<SkillContext>): Promise<SkillResult>;
}

/** A bot beside HOME on flat ground carrying `inventory`; a build puts each block into the fake world and takes it from the inventory, as the game does. */
function rig(inventory: CarriedStack[] = [FENCES(15), GATE()], options: { home?: HomeRecord | null; position?: Position; pen?: KnownPen | null } = {}): Rig {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: options.position ?? at(0, 64, 0), inventory };
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], spruce_fence: ["fences"], oak_fence_gate: ["fence_gates"], spruce_fence_gate: ["fence_gates"] };
  runtime.placesBuiltBlocks();
  const controller = new AbortController();
  const kept: { pen: KnownPen | null } = { pen: options.pen ?? null };
  const saves: Rig["saves"] = [];
  const failSave: Rig["failSave"] = { when: null };
  const home = options.home === undefined ? HOME : options.home;
  const rememberPen = async (pen: KnownPen | null): Promise<boolean> => {
    saves.push({ pen, after: runtime.submitted.map((call) => call.tool) });
    if (failSave.when?.(pen) === true) return false;
    kept.pen = pen;
    return true;
  };
  return {
    runtime, controller, kept, saves, failSave,
    run: (step, extra = {}) => runStep(step, contextFor(runtime, { self: "self", signal: controller.signal, home: () => home, pen: () => kept.pen, rememberPen, ...extra })),
  };
}

const calls = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
const builtCells = (runtime: FakeRuntime) => calls(runtime, "build_structure").flatMap((input) => (input.blocks as { x: number; y: number; z: number; block_name: string; facing?: string }[]));
const lastSave = (rigged: Rig) => rigged.saves[rigged.saves.length - 1]?.pen;

/** A note as a skill that died after protecting would have left it. */
function noteOf(plan: PenPlan, state: KnownPen["state"], regionId?: number): KnownPen {
  return { state, box: plan.box, gate: plan.gate, facing: plan.facing, size: plan.inside.max.x - plan.inside.min.x + 1, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: HOME.door, ...(regionId !== undefined && { regionId }) };
}

/** Puts the ring's cells (fences, the gate in its cell) into the world, but for `skip` of them. */
function standRing(runtime: FakeRuntime, plan: PenPlan, skip: (cell: Position, index: number) => boolean = () => false): void {
  plan.ring.forEach((cell, index) => {
    if (!skip(cell, index)) runtime.world.set(keyOf(cell), keyOf(cell) === keyOf(plan.gate) ? "oak_fence_gate" : "oak_fence");
  });
}

const ownRegion = (regionId: number, plan: PenPlan, label = PEN_LABEL, owner = "self"): ProtectedArea => ({ regionId, label, owner, min: plan.box.min, max: plan.box.max });

test("the pen step takes build with a size 3 to 9, or release with none", () => {
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "build", size: 3 }), { skill: "pen", do: "build", size: 3 });
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "release" }), { skill: "pen", do: "release" });
  for (const bad of [{ do: "build", size: 2 }, { do: "build", size: 10 }, { do: "build", size: 3.5 }, { do: "build" }, { do: "release", size: 3 }, { do: "mend", size: 3 }, { do: "build", size: 3, x: 1 }]) {
    assert.equal(stepSchema.safeParse({ skill: "pen", ...bad }).success, false, JSON.stringify(bad));
  }
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 9 }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 4 }).success, true);
});

test("builds a size 3 pen: the note first, then protect, then the ring and its gate, then the note ready", async () => {
  const rigged = rig();
  const result = await rigged.run(penStep(3));
  assert.deepEqual(result, { status: "done", detail: "pen of size 3 built at gate 0 64 -1" });
  assert.deepEqual(calls(rigged.runtime, "protect_region"), [{ min: SIZE_3.box.min, max: SIZE_3.box.max, label: "pen", reason: "Keep digging out of my animal pen." }]);
  const cells = builtCells(rigged.runtime);
  assert.equal(cells.length, 16);
  assert.equal(cells.filter((cell) => cell.block_name === "oak_fence").length, 15);
  assert.deepEqual(cells.filter((cell) => cell.block_name === "oak_fence_gate"), [{ x: 0, y: 64, z: -1, block_name: "oak_fence_gate", facing: "north" }]);
  assert.deepEqual(calls(rigged.runtime, "build_structure").map((input) => input.remove_wrong_blocks), [false]);
  assert.deepEqual(rigged.saves.map((save) => [save.pen?.state, save.after]), [["building", []], ["ready", ["protect_region", "build_structure"]]]);
  const { madeAt, ...ready } = rigged.saves[1]!.pen!;
  assert.ok(Number.isFinite(Date.parse(madeAt)));
  assert.deepEqual(ready, { state: "ready", box: SIZE_3.box, gate: SIZE_3.gate, facing: "north", size: 3, dimension: "minecraft:overworld", homeDoor: HOME.door, regionId: 1 });
  assert.equal(rigged.saves[0]!.pen!.regionId, undefined);
});

test("the bill is one fence kind (the larger stack) and one gate, counted before anything is protected, written or built", async () => {
  const rows: { name: string; inventory: CarriedStack[]; size: number; carries: string }[] = [
    { name: "size 9 needs 39 fences", inventory: [FENCES(38), GATE()], size: 9, carries: "38 fences and 1 fence gates" },
    { name: "no gate", inventory: [FENCES(15)], size: 3, carries: "15 fences and 0 fence gates" },
    { name: "a gate but no fence", inventory: [GATE()], size: 3, carries: "0 fences and 1 fence gates" },
    { name: "two kinds are not added up", inventory: [FENCES(10), FENCES(10, "spruce_fence"), GATE()], size: 3, carries: "10 fences and 1 fence gates" },
  ];
  for (const row of rows) {
    const rigged = rig(row.inventory);
    const takes = row.size === 9 ? "39" : "15";
    assert.deepEqual(await rigged.run(penStep(row.size)), { status: "failed", detail: `a size ${row.size} pen takes ${takes} fences and 1 fence gate; you carry ${row.carries}: fetch the miss` }, row.name);
    assert.deepEqual(rigged.runtime.submitted, [], row.name);
    assert.deepEqual(rigged.saves, [], row.name);
  }
});

test("two fence kinds: the larger stack is the one built with", async () => {
  const rigged = rig([FENCES(12), FENCES(20, "spruce_fence"), GATE()]);
  assert.equal((await rigged.run(penStep(3))).status, "done");
  assert.deepEqual([...new Set(builtCells(rigged.runtime).filter((cell) => cell.block_name !== "oak_fence_gate").map((cell) => cell.block_name))], ["spruce_fence"]);
});

test("the home's texts: none, another dimension, 49 blocks away; 48 is in reach", async () => {
  const rows: { name: string; options: { home?: HomeRecord | null; position?: Position }; dimension?: string; detail: string | null }[] = [
    { name: "no home", options: { home: null }, detail: "you have no home: build one or set_home first" },
    { name: "49 away", options: { position: at(49, 64, 0) }, detail: "your home is 49 blocks away (door 0 64 0): go there first" },
    { name: "another dimension", options: {}, dimension: "minecraft:the_nether", detail: "your home is in another dimension (door 0 64 0): go there first" },
    { name: "48 away", options: { position: at(48, 64, 0) }, detail: null },
  ];
  for (const row of rows) {
    const rigged = rig([FENCES(15), GATE()], row.options);
    if (row.dimension !== undefined) rigged.runtime.snapshot = { ...rigged.runtime.snapshot, dimension: row.dimension };
    const result = await rigged.run(penStep(3));
    if (row.detail === null) assert.equal(result.status, "done", row.name);
    else {
      assert.deepEqual(result, { status: "failed", detail: row.detail }, row.name);
      assert.deepEqual(rigged.runtime.submitted, [], row.name);
    }
  }
});

test("no site: flat ground nowhere, or a foreign region over all of it, states the sizes that fit (none) and writes nothing", async () => {
  const noGround = rig();
  noGround.runtime.groundTop = 0;
  const foreign = rig();
  foreign.runtime.areas.push({ regionId: 5, label: "someone's field", owner: "Tom", min: at(-60, 0, -60), max: at(60, 120, 60) });
  for (const rigged of [noGround, foreign]) {
    assert.deepEqual(await rigged.run(penStep(3)), { status: "failed", detail: "size 3 does not fit here; sizes that fit: none" });
    assert.deepEqual(calls(rigged.runtime, "protect_region"), []);
    assert.deepEqual(rigged.saves, []);
  }
});

test("a patch that holds size 3 only: size 4 is refused naming 3, size 3 is built", async () => {
  const rigged = rig([FENCES(30), GATE()]);
  rigged.runtime.groundTop = 0;
  for (let x = SIZE_3.box.min.x; x <= SIZE_3.box.max.x; x++) for (let z = SIZE_3.box.min.z; z <= SIZE_3.box.max.z; z++) rigged.runtime.world.set(keyOf(at(x, 63, z)), "grass_block");
  rigged.runtime.world.set(keyOf(at(0, 63, 0)), "grass_block");
  assert.deepEqual(await rigged.run(penStep(4)), { status: "failed", detail: "size 4 does not fit here; sizes that fit: 3" });
  assert.deepEqual(rigged.runtime.submitted, []);
  assert.equal((await rigged.run(penStep(3))).status, "done");
});

test("a failed build gives the region back and drops the note", async () => {
  const rigged = rig();
  rigged.runtime.failNext.build_structure = { error: buildStructureOutcomes.stopped("no way to the first cell") };
  const result = await rigged.run(penStep(3));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /\[BUILD_STOPPED\] The build stopped: no way to the first cell\./u);
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), [{ region_id: 1 }]);
  assert.deepEqual(rigged.runtime.areas, []);
  assert.equal(lastSave(rigged), null);
  assert.equal(rigged.kept.pen, null);
});

test("a protect that is refused leaves nothing: the note is dropped, nothing is built", async () => {
  const rigged = rig();
  rigged.runtime.protectRegion = async () => ({ status: "failed", error: "[REGION_OVERLAP] overlaps #3" });
  const result = await rigged.run(penStep(3));
  assert.deepEqual(result, { status: "failed", detail: "could not protect the site of a size 3 pen: [REGION_OVERLAP] overlaps #3" });
  assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
  assert.equal(rigged.kept.pen, null);
});

test("the first note cannot be saved: nothing is protected or built", async () => {
  const rigged = rig();
  rigged.failSave.when = () => true;
  const result = await rigged.run(penStep(3));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /could not save the note of your pen/u);
  assert.deepEqual(rigged.runtime.submitted, []);
});

test("a partial build is not ready: the region and the building note stay, and the answer says how far it got", async () => {
  const rigged = rig();
  rigged.runtime.failNext.build_structure = {
    error: buildStructureOutcomes.incomplete(8, "8 cells of the ring", ""),
    effect: () => { for (const cell of SIZE_3.ring.slice(0, 8)) rigged.runtime.world.set(keyOf(cell), keyOf(cell) === keyOf(SIZE_3.gate) ? "oak_fence_gate" : "oak_fence"); },
  };
  const result = await rigged.run(penStep(3));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /8 of 16 ring cells stand.*send pen build again to finish it/u);
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), []);
  assert.deepEqual(rigged.saves.map((save) => save.pen?.state), ["building"]);
});

test("crash after a partial build mends it: the next pen step (whatever size it says: the note's size counts) builds only the cells that are gone, in the same region", async () => {
  const rigged = rig();
  const stood = new Set<string>();
  standRing(rigged.runtime, SIZE_3, (cell, index) => { const gone = index % 3 === 0; if (!gone) stood.add(keyOf(cell)); return gone; });
  const gone = SIZE_3.ring.filter((cell) => !stood.has(keyOf(cell)));
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "building");
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, inventory: [FENCES(15), GATE()] };
  const result = await rigged.run(penStep(9));
  assert.deepEqual(result, { status: "done", detail: "pen of size 3 built at gate 0 64 -1" });
  assert.deepEqual(calls(rigged.runtime, "protect_region"), [], "no second region");
  assert.deepEqual(builtCells(rigged.runtime).map(keyOf).sort(), gone.map(keyOf).sort());
  assert.equal(lastSave(rigged)?.state, "ready");
  assert.equal(lastSave(rigged)?.regionId, 7);
});

test("a building note with no region id: after protect it adopts the bot's own pen region on the box (never a second one), before protect it protects once", async () => {
  const rows: { name: string; regions: ProtectedArea[]; protects: number; regionId: number }[] = [
    { name: "crash after protect", regions: [ownRegion(7, SIZE_3), ownRegion(8, SIZE_3, "farm wheat_seeds"), ownRegion(9, SIZE_3, PEN_LABEL, "Tom")], protects: 0, regionId: 7 },
    { name: "crash before protect", regions: [], protects: 1, regionId: 1 },
  ];
  for (const row of rows) {
    const rigged = rig();
    rigged.runtime.areas.push(...row.regions);
    rigged.kept.pen = noteOf(SIZE_3, "building");
    assert.equal((await rigged.run(penStep(3))).status, "done", row.name);
    assert.equal(calls(rigged.runtime, "protect_region").length, row.protects, row.name);
    assert.equal(builtCells(rigged.runtime).length, 16, row.name);
    assert.equal(lastSave(rigged)?.regionId, row.regionId, row.name);
  }
});

test("a whole ring with a note still building only saves it ready: the next step after a save that failed", async () => {
  const rigged = rig();
  rigged.failSave.when = (pen) => pen?.state === "ready";
  const first = await rigged.run(penStep(3));
  assert.equal(first.status, "done", "a failed save leaves the step done");
  assert.match(detailOf(first), /pen of size 3 built at gate 0 64 -1; the note of your pen could not be saved/u);
  assert.equal(rigged.kept.pen?.state, "building");
  rigged.failSave.when = null;
  const builds = calls(rigged.runtime, "build_structure").length;
  const second = await rigged.run(penStep(3));
  assert.deepEqual(second, { status: "done", detail: "pen of size 3 built at gate 0 64 -1" });
  assert.equal(calls(rigged.runtime, "build_structure").length, builds, "no second build");
  assert.equal(calls(rigged.runtime, "protect_region").length, 1, "no second region");
  assert.equal(rigged.kept.pen?.state, "ready");
  assert.equal(rigged.kept.pen?.regionId, 1);
});

test("a cancel in the middle of the build keeps the region and the building note, and the next step builds the rest", async () => {
  const rigged = rig();
  const place = rigged.runtime.succeedEffects.build_structure!;
  rigged.runtime.succeedEffects.build_structure = (input) => {
    place({ blocks: (input.blocks as unknown[]).slice(0, 8) });
    rigged.controller.abort();
  };
  assert.deepEqual(await rigged.run(penStep(3)), { status: "stopped" });
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), []);
  assert.deepEqual(rigged.saves.map((save) => save.pen?.state), ["building"]);
  rigged.runtime.placesBuiltBlocks();
  const next = new AbortController();
  assert.deepEqual(await rigged.run(penStep(3), { signal: next.signal }), { status: "done", detail: "pen of size 3 built at gate 0 64 -1" });
  assert.equal(calls(rigged.runtime, "protect_region").length, 1, "the same region");
  assert.equal((calls(rigged.runtime, "build_structure")[1]!.blocks as unknown[]).length, 8, "only the cells that were not placed");
  assert.equal(lastSave(rigged)?.state, "ready");
});

test("a cancel inside the protect leaves a building note and one region the next step goes on with", async () => {
  const rigged = rig();
  const protect = rigged.runtime.protectRegion.bind(rigged.runtime);
  rigged.runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    rigged.controller.abort();
    return outcome;
  };
  assert.deepEqual(await rigged.run(penStep(3)), { status: "stopped" });
  assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
  assert.deepEqual(rigged.saves.map((save) => save.pen?.state), ["building"]);
  assert.equal((await rigged.run(penStep(3), { signal: new AbortController().signal })).status, "done");
  assert.equal(rigged.runtime.areas.length, 1, "the same region");
  assert.equal(lastSave(rigged)?.regionId, 1);
});

test("an unloaded ring is not guessed: the resume says to go there", async () => {
  const rigged = rig();
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "building", 7);
  rigged.runtime.world.set(keyOf(SIZE_3.ring[2]!), "unloaded");
  const result = await rigged.run(penStep(3));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /^the ring of your pen at 0 64 -1 is not loaded: go there first$/u);
  assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
});

test("a pen of another dimension is answered, never replaced: release frees it, then a pen is built here", async () => {
  const rigged = rig();
  rigged.kept.pen = { ...noteOf(SIZE_3, "ready", 4), dimension: "minecraft:the_nether" };
  rigged.runtime.areas.push(ownRegion(4, SIZE_3));
  assert.deepEqual(await rigged.run(penStep(3)), { status: "failed", detail: 'your pen at 0 64 -1 is in minecraft:the_nether; pen do:"release" frees it' });
  assert.deepEqual(rigged.runtime.submitted, []);
  assert.deepEqual(rigged.saves, []);
  assert.equal((await rigged.run(releaseStep)).status, "done");
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), [{ region_id: 4 }]);
  assert.equal((await rigged.run(penStep(3))).status, "done");
  assert.equal(rigged.kept.pen?.dimension, "minecraft:overworld");
});

test("a ready pen whose ring is gone is mended: the note says building while the fences go in, then ready, in the same region", async () => {
  const rigged = rig();
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(3)), { status: "done", detail: "pen mended: 15 fences and the gate put back" });
  assert.deepEqual(rigged.saves.map((save) => save.pen?.state), ["building", "ready"]);
  assert.deepEqual(calls(rigged.runtime, "protect_region"), [], "the same region, no second one");
  assert.equal(builtCells(rigged.runtime).length, 16);
  assert.equal(lastSave(rigged)?.regionId, 7);
});

test("a whole open ready pen only shuts its gate: no build, the note stays ready", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_3);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  rigged.runtime.openCells.set(keyOf(SIZE_3.gate), true);
  assert.deepEqual(await rigged.run(penStep(3)), { status: "done", detail: "pen whole; gate shut" });
  assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
  assert.deepEqual(rigged.saves, []);
  assert.equal(rigged.kept.pen?.state, "ready");
});

test("a short of fences names the exact miss and builds nothing; a stone in the ring is named and never dug: from a building or a ready note, the note keeps its state", async () => {
  const gone = SIZE_3.ring.filter((cell, index) => keyOf(cell) !== keyOf(SIZE_3.gate) && index < 8 && index !== 4);
  const stone = SIZE_3.ring.find((cell) => keyOf(cell) !== keyOf(SIZE_3.gate) && !gone.includes(cell))!;
  for (const state of ["building", "ready"] as const) {
    const short = rig([FENCES(3), GATE()]);
    standRing(short.runtime, SIZE_3, (cell) => gone.some((other) => keyOf(other) === keyOf(cell)));
    short.runtime.areas.push(ownRegion(7, SIZE_3));
    short.kept.pen = noteOf(SIZE_3, state, 7);
    assert.deepEqual(await short.run(penStep(3)), { status: "failed", detail: `finishing your size 3 pen takes ${gone.length} fences; you carry 3 fences and 1 fence gates: fetch the miss` }, `${state}: short`);
    assert.deepEqual(calls(short.runtime, "build_structure"), [], `${state}: short`);
    assert.equal(short.kept.pen?.state, state, `${state}: short`);

    const walled = rig();
    standRing(walled.runtime, SIZE_3, (cell) => keyOf(cell) === keyOf(stone));
    walled.runtime.world.set(keyOf(stone), "stone");
    walled.runtime.areas.push(ownRegion(7, SIZE_3));
    walled.kept.pen = noteOf(SIZE_3, state, 7);
    const result = await walled.run(penStep(3));
    assert.equal(result.status, "failed", `${state}: stone`);
    assert.match(detailOf(result), new RegExp(`ring cell ${stone.x} ${stone.y} ${stone.z} holds stone`, "u"), `${state}: stone named by its coordinates`);
    assert.equal(walled.runtime.world.get(keyOf(stone)), "stone", `${state}: never dug`);
    assert.ok(!builtCells(walled.runtime).some((cell) => keyOf(cell) === keyOf(stone)), `${state}: stone not built over`);
    assert.equal(walled.kept.pen?.state, state, `${state}: stone`);
  }
});

test("pen again at a half pen mends it: the six gone cells are built, then the gate is shut from outside", async () => {
  const rigged = rig();
  const gone = SIZE_3.ring.filter((cell, index) => index < 6 && keyOf(cell) !== keyOf(SIZE_3.gate));
  standRing(rigged.runtime, SIZE_3, (cell) => gone.some((other) => keyOf(other) === keyOf(cell)));
  rigged.runtime.openCells.set(keyOf(SIZE_3.gate), true);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(3)), { status: "done", detail: `pen mended: ${gone.length} fences put back; gate shut` });
  assert.deepEqual(builtCells(rigged.runtime).map(keyOf).sort(), gone.map(keyOf).sort());
  assert.deepEqual(rigged.runtime.submitted.map((call) => call.tool), ["build_structure", "navigate", "use_gate"]);
  assert.deepEqual(calls(rigged.runtime, "use_gate"), [{ x: 0, y: 64, z: -1, open: false }]);
  assert.equal(rigged.kept.pen?.state, "ready");
});

test("a refused use_gate fails the step with its text, and is not retried", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_3);
  rigged.runtime.openCells.set(keyOf(SIZE_3.gate), true);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  const refusal = useGateOutcomes.outOfReach(SIZE_3.gate, 7);
  rigged.runtime.failNext.use_gate = { error: refusal };
  assert.deepEqual(await rigged.run(penStep(3)), { status: "failed", detail: refusal });
  assert.equal(calls(rigged.runtime, "use_gate").length, 1, "no retry");
});

test("a closed gate on a whole ready pen is said shut, with nothing done", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_3);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  rigged.runtime.openCells.set(keyOf(SIZE_3.gate), false);
  assert.deepEqual(await rigged.run(penStep(3)), { status: "done", detail: "pen whole; gate shut" });
  assert.deepEqual(rigged.runtime.submitted, []);
});

test("a ready pen with its gate cell empty gets the gate back and nothing else", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_3, (cell) => keyOf(cell) === keyOf(SIZE_3.gate));
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(3)), { status: "done", detail: "pen mended: the gate put back" });
  assert.deepEqual(builtCells(rigged.runtime), [{ x: 0, y: 64, z: -1, block_name: "oak_fence_gate", facing: "north" }]);
});

test("a mend with the gate cell empty and short of fences names the fences without the gate in their count", async () => {
  const rigged = rig([FENCES(1), GATE(1)]);
  const gone = SIZE_3.ring.filter((cell, index) => keyOf(cell) !== keyOf(SIZE_3.gate) && index < 4);
  standRing(rigged.runtime, SIZE_3, (cell) => keyOf(cell) === keyOf(SIZE_3.gate) || gone.some((other) => keyOf(other) === keyOf(cell)));
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(3)), { status: "failed", detail: `finishing your size 3 pen takes ${gone.length} fences and 1 fence gate; you carry 1 fences and 1 fence gates: fetch the miss` });
  assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
  assert.equal(rigged.kept.pen?.state, "ready");
});

test("a mend is in reach at 48 blocks and refused at 49, for a ready and a building note: nothing is done when refused", async () => {
  for (const state of ["ready", "building"] as const) {
    const near = rig([FENCES(15), GATE()], { position: at(0, 64, 47) });
    standRing(near.runtime, SIZE_3);
    near.runtime.areas.push(ownRegion(7, SIZE_3));
    near.kept.pen = noteOf(SIZE_3, state, 7);
    assert.doesNotMatch(detailOf(await near.run(penStep(3))), /blocks away/, `${state} at 48`);

    const far = rig([FENCES(15), GATE()], { position: at(0, 64, 48) });
    standRing(far.runtime, SIZE_3);
    far.runtime.areas.push(ownRegion(7, SIZE_3));
    far.kept.pen = noteOf(SIZE_3, state, 7);
    assert.deepEqual(await far.run(penStep(3)), { status: "failed", detail: "your pen at 0 64 -1 is 49 blocks away: go there first" }, `${state} at 49`);
    assert.deepEqual(far.runtime.submitted, [], `${state} at 49`);
    assert.deepEqual(far.saves, [], `${state} at 49`);
  }
});

test("an abort inside the walk to the gate stops the mend: no use_gate follows", async () => {
  const rigged = rig([FENCES(15), GATE()], { position: SIZE_3.gate });
  standRing(rigged.runtime, SIZE_3);
  rigged.runtime.openCells.set(keyOf(SIZE_3.gate), true);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  rigged.runtime.succeedEffects.navigate = () => rigged.controller.abort();
  assert.equal((await rigged.run(penStep(3))).status, "stopped");
  assert.deepEqual(calls(rigged.runtime, "use_gate"), []);
});

test("the bot in the gate's cell steps out first: the walk to the cell behind the gate comes before use_gate", async () => {
  const rigged = rig([FENCES(15), GATE()], { position: SIZE_3.gate });
  standRing(rigged.runtime, SIZE_3);
  rigged.runtime.openCells.set(keyOf(SIZE_3.gate), true);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(3)), { status: "done", detail: "pen whole; gate shut" });
  assert.deepEqual(rigged.runtime.submitted.map((call) => call.tool), ["navigate", "use_gate"]);
  assert.deepEqual(calls(rigged.runtime, "navigate")[0], { x: 0, y: 64, z: 0, range: 0 }, "the cell behind the gate, facing north");
});

test("an older runtime's ring read: no open on the gate is not shut by a guess, and the whole pen is said whole", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_3);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(3)), { status: "done", detail: "pen whole" });
  assert.deepEqual(rigged.runtime.submitted, []);
});

test("a moved home is answered, with the way out", async () => {
  const moved: HomeRecord = { ...HOME, door: at(30, 64, -1), min: at(28, 63, -1), max: at(32, 68, 3), house: { ...HOME.house, door: at(30, 64, -1) } };
  const rigged = rig([FENCES(15), GATE()], { home: moved, position: at(30, 64, -1) });
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(3)), { status: "failed", detail: 'your pen at 0 64 -1 is 30 blocks from your home; pen do:"release" frees it' });
  rigged.kept.pen = noteOf(SIZE_3, "building", 7);
  assert.equal(detailOf(await rigged.run(penStep(3))), 'your pen at 0 64 -1 is 30 blocks from your home; pen do:"release" frees it');
  assert.deepEqual(calls(rigged.runtime, "protect_region"), []);
});

test("release then build anew: the region goes, the note goes, a new pen gets a new region", async () => {
  const rigged = rig([FENCES(40), GATE(2)]);
  assert.equal((await rigged.run(penStep(3))).status, "done");
  assert.deepEqual(await rigged.run(releaseStep), { status: "done", detail: "released your pen at gate 0 64 -1: its fences stay where they are, and you may build another pen" });
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), [{ region_id: 1 }]);
  assert.equal(rigged.kept.pen, null);
  assert.equal((await rigged.run(penStep(3))).status, "done");
  assert.equal(lastSave(rigged)?.regionId, 2);
  assert.equal(rigged.runtime.areas.length, 1);
});

test("release: no pen is refused; a region already gone, and a building pen with no region id (freed on its box), both drop the note", async () => {
  const none = rig();
  assert.deepEqual(await none.run(releaseStep), { status: "failed", detail: "you have no pen to release" });
  const rows: { name: string; pen: KnownPen; regions: ProtectedArea[]; freed: number[] }[] = [
    { name: "region already gone", pen: noteOf(SIZE_3, "ready", 9), regions: [], freed: [] },
    { name: "building, no region id", pen: noteOf(SIZE_3, "building"), regions: [ownRegion(7, SIZE_3)], freed: [7] },
  ];
  for (const row of rows) {
    const rigged = rig();
    rigged.runtime.areas.push(...row.regions);
    rigged.kept.pen = row.pen;
    assert.equal((await rigged.run(releaseStep)).status, "done", row.name);
    assert.deepEqual(calls(rigged.runtime, "unprotect_region").map((input) => input.region_id), row.freed, row.name);
    assert.equal(rigged.kept.pen, null, row.name);
  }
});

test("a stale region id is never released: another region, or the bot's own on another box, keeps its protection", async () => {
  const rigged = rig();
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  rigged.runtime.areas.push({ regionId: 7, label: "house", owner: "Tom", min: at(100, 0, 100), max: at(110, 120, 110) });
  assert.equal((await rigged.run(releaseStep)).status, "done");
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), []);
  assert.deepEqual(rigged.runtime.areas.map((area) => area.regionId), [7]);
  assert.equal(rigged.kept.pen, null);
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  rigged.runtime.areas.splice(0, 1, { regionId: 7, label: "farm wheat_seeds", owner: "self", min: at(100, 0, 100), max: at(110, 120, 110) });
  assert.equal((await rigged.run(releaseStep)).status, "done");
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), []);
});

test("release whose note cannot be dropped says so and works again on the next try", async () => {
  const rigged = rig();
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3));
  rigged.failSave.when = () => true;
  const first = await rigged.run(releaseStep);
  assert.equal(first.status, "failed");
  assert.match(detailOf(first), /could not save.*pen do:"release" again/u);
  rigged.failSave.when = null;
  assert.equal((await rigged.run(releaseStep)).status, "done");
  assert.equal(rigged.kept.pen, null);
});

const house: KnownPlace = { name: "hut", detail: "a temporary house", own: true, house: { size: "small", style: "medieval", door: at(20, 64, 2), facing: "north", materials: { wall: "dirt", roof: "dirt" } } };
const NO_HOUSE = "you have no house; a pen is built by a house";

/** The own houses the agent lists for these places and this home: the home's house is always among them (`step-runner.ts` `ownHouses`), so no home and no house go together. */
const houses = (places: KnownPlace[], home: HomeRecord | null) => ({ home: () => home, ownHouses: () => ownHousesOf(places, home) });

test("no house: build refused with no protect_area, before the home's own text", async () => {
  const rigged = rig([FENCES(15), GATE()], { home: null });
  assert.deepEqual(await rigged.run(penStep(3), houses([], null)), { status: "failed", detail: NO_HOUSE });
  assert.deepEqual(rigged.runtime.submitted, []);
  assert.deepEqual(rigged.saves, []);
});

test("a shelter only: refused with the house text", async () => {
  const rigged = rig([FENCES(15), GATE()], { home: null });
  assert.equal(detailOf(await rigged.run(penStep(3), houses([{ name: "shelter", detail: "dug shelter" }], null))), NO_HOUSE);
  assert.deepEqual(rigged.runtime.submitted, []);
});

test("an own house but no home yet: the home's text, then a house of dirt with a home builds", async () => {
  const noHome = rig([FENCES(15), GATE()], { home: null });
  assert.equal(detailOf(await noHome.run(penStep(3), houses([house], null))), "you have no home: build one or set_home first");
  const rigged = rig();
  assert.equal((await rigged.run(penStep(3), houses([house], HOME))).status, "done");
});

test("the house lost after the pen: the ready pen is still answered, a building one is refused, release runs", async () => {
  const rigged = rig([FENCES(15), GATE()], { home: null });
  rigged.kept.pen = noteOf(SIZE_3, "ready", 7);
  assert.equal(detailOf(await rigged.run(penStep(3), houses([], null))), "you have no home: build one or set_home first");
  rigged.kept.pen = noteOf(SIZE_3, "building", 7);
  assert.equal(detailOf(await rigged.run(penStep(3), houses([], null))), NO_HOUSE);
  assert.deepEqual(rigged.runtime.submitted, []);
  assert.equal((await rigged.run(releaseStep, houses([], null))).status, "done");
  const mend = rig();
  mend.runtime.areas.push(ownRegion(7, SIZE_3));
  mend.kept.pen = noteOf(SIZE_3, "ready", 7);
  assert.equal(detailOf(await mend.run(penStep(3), { ownHouses: () => [] })), "pen mended: 15 fences and the gate put back", "a ready pen needs no house check");
});

test("a persona with its own skill list has no pen unless it lists it; without a list it has", () => {
  assert.ok(!personaSkills({ skills: ["go_to", "build"] }).includes("pen"));
  assert.ok(personaSkills({}).includes("pen"));
});
