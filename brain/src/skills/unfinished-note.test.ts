// Which unfinished note a finished or a new house leaves in the one slot, when the houses it replaced or kept are superseded or not.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "../actions.ts";
import { STRUCTURAL_ROLES } from "../building/blueprint.ts";
import type { Materials } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import { buildStepIn } from "../carried-now-note.ts";
import { runStep, type UnfinishedHouse } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor, refusedBuild } from "./skill-fixtures.test.ts";
import { abortAtBuild, BUILD, brain, BUMP, builder, detailOf, firstThenRefusedSecond, fresh, noted, recalledUnfinished, refill, TOM } from "./unfinished-note-fixtures.test.ts";
import { resumedClause } from "./unfinished-note.ts";

/** The third house's door at x 47 (over 6 blocks from the second's door, overlapping its box), and its refused cell. */
const CAROL = { ...BUILD, x: 47, y: 64, z: 2 } as const;
const CAROL_REFUSED = { x: 48, y: 64, z: 1, detail: "refused", cause: "policy" } as const;

// The first house cut while its site is levelled, the second cut with parts standing, the first built to its end: the slot
// holds the second without the note it kept (the first), and the second's resume to its end leaves the slot empty.
for (const [how, reread] of [["in the same brain", false], ["in a new brain, recalled between the first's end and the second's resume", true]] as const) {
  test(`a house built to its end, its replaced note superseded, leaves the slot without the note it kept, ${how}`, async () => {
    const runtime = builder();
    runtime.world.set(BUMP, "grass_block");
    const cut = new AbortController();
    abortAtBuild(runtime, cut, 1);
    const { context } = brain(runtime, { signal: cut.signal });
    assert.equal((await runStep(BUILD, context)).status, "stopped");
    refill(runtime);
    const second = new AbortController();
    abortAtBuild(runtime, second, 4);
    assert.equal((await runStep(TOM, fresh(context, { requester: "Tom", signal: second.signal }))).status, "stopped");
    const { previous, ...secondAlone } = structuredClone(context.building!.unfinished!);
    assert.notEqual(previous, undefined, "the second house keeps the first note");
    refill(runtime);
    assert.equal((await runStep({ ...BUILD, x: 0, y: 64, z: 2 }, fresh(context))).status, "done");
    assert.deepEqual(context.building!.unfinished, secondAlone);
    assert.deepEqual(await recalledUnfinished(runtime), secondAlone);
    const next = reread ? brain(runtime) : undefined;
    await next?.memory.recallMemory();
    const ctx = next?.context ?? context;
    refill(runtime);
    assert.equal((await runStep(TOM, fresh(ctx, { requester: "Tom" }))).status, "done");
    assert.equal(ctx.building!.unfinished, null);
    assert.equal(await recalledUnfinished(runtime), null);
  });
}

test("the next build at the first house's door resumes it and finishes it with the slot empty", async () => {
  const { runtime, context, first } = await firstThenRefusedSecond();
  refill(runtime);
  assert.equal((await runStep(CAROL, fresh(context, { requester: "Carol" }))).status, "done");
  assert.deepEqual(context.building!.unfinished, first);
  refill(runtime);
  const next = await runStep({ ...BUILD, x: 0, y: 64, z: 2 }, fresh(context));
  assert.equal(next.status, "done", detailOf(next));
  assert.match(detailOf(next), /resumed your unfinished small medieval house/u);
  assert.equal(context.building!.unfinished, null);
});

// A third house cut part way and resumed to its end keeps the first house as its previous, so the slot holds it at the end.
for (const [how, reread] of [["in the same brain", false], ["in a new brain, recalled between the two steps", true]] as const) {
  test(`a third house cut part way, then resumed to its end, ${how}, leaves the first house's note in the slot`, async () => {
    const { runtime, context, first } = await firstThenRefusedSecond();
    const cut = new AbortController();
    abortAtBuild(runtime, cut, 4);
    assert.equal((await runStep(CAROL, fresh(context, { requester: "Carol", signal: cut.signal }))).status, "stopped");
    refill(runtime);
    const next = reread ? brain(runtime) : undefined;
    await next?.memory.recallMemory();
    const ctx = next?.context ?? context;
    assert.equal((await runStep(CAROL, fresh(ctx, { requester: "Carol" }))).status, "done");
    assert.deepEqual(ctx.building!.unfinished, first);
    refill(runtime);
    const again = await runStep({ ...BUILD, x: 0, y: 64, z: 2 }, fresh(ctx));
    assert.equal(again.status, "done", detailOf(again));
    assert.match(detailOf(again), /resumed your unfinished small medieval house/u);
  });
}

test("a third house refused twice at one cell, given up on its resume, leaves the first house's note in the slot", async () => {
  const { runtime, context, first } = await firstThenRefusedSecond();
  runtime.failNext.build_structure = refusedBuild([CAROL_REFUSED]);
  assert.notEqual((await runStep(CAROL, fresh(context, { requester: "Carol" }))).status, "done");
  refill(runtime);
  runtime.failNext.build_structure = refusedBuild([CAROL_REFUSED]);
  assert.match(detailOf(await runStep(CAROL, fresh(context, { requester: "Carol" }))), /build somewhere else, or clear that cell first/u);
  assert.deepEqual(context.building!.unfinished, first);
  assert.deepEqual(await recalledUnfinished(runtime), first);
});

// A finished house (small, at DOOR) judged level by level: the note it replaced, and the note that one keeps. Each level is
// superseded by the finished house or not, by an overlapping box in its dimension.
const NETHER = { dimension: "the_nether" } as const;
// A note whose size is not known (its plan cannot be made) is not superseded: it is kept, and no step throws over it.
const UNKNOWN_SIZE: UnfinishedHouse = { ...noted(40), kind: "tiny medieval house" };
const LEVELS: readonly { readonly name: string; readonly outer: UnfinishedHouse; readonly kept: UnfinishedHouse | null }[] = [
  // Mutant: the note's `previous` returned unchecked, kept here.
  { name: "both overlapping and in its dimension: no note is left", outer: { ...noted(0, "medium"), part: 0, previous: noted(0) }, kept: null },
  // Mutant: no dimension test, the `previous` of another dimension drops.
  { name: "elsewhere, with a `previous` of another dimension over its columns: the note is kept whole", outer: { ...noted(40, "medium"), part: 0, previous: { ...noted(0), ...NETHER } }, kept: { ...noted(40, "medium"), part: 0, previous: { ...noted(0), ...NETHER } } },
  { name: "overlapping, with a `previous` of another dimension: that `previous` alone is left", outer: { ...noted(0, "medium"), part: 0, previous: { ...noted(0), ...NETHER } }, kept: { ...noted(0), ...NETHER } },
  { name: "of another dimension, with an overlapping `previous`: the note is left without its `previous`", outer: { ...noted(0, "medium"), ...NETHER, part: 0, previous: noted(0) }, kept: { ...noted(0, "medium"), ...NETHER, part: 0 } },
  { name: "elsewhere, of a size not known: the note is kept as it is", outer: UNKNOWN_SIZE, kept: UNKNOWN_SIZE },
];

for (const row of LEVELS) {
  test(`a finished house leaves, ${row.name}`, async () => {
    const runtime = builder();
    const { context } = brain(runtime);
    context.building!.unfinished = row.outer;
    assert.equal((await runStep(BUILD, context)).status, "done");
    assert.deepEqual(context.building!.unfinished, row.kept);
    // The next brain recalls the note, except one of a house no template builds: main's recall drops that one (memory.ts
    // `recall`, said once as no longer known); level 6 recalled it too.
    assert.deepEqual(await recalledUnfinished(runtime), row.kept === UNKNOWN_SIZE ? null : row.kept);
  });
}

test("a finished house drops an overlapping note whose dimension is not known", async () => {
  const runtime = builder();
  const { context } = brain(runtime);
  const { dimension: _none, ...old } = noted(0, "medium");
  context.building!.unfinished = { ...old, part: 0 };
  assert.equal((await runStep(BUILD, context)).status, "done");
  assert.equal(context.building!.unfinished, null);
});

test("a new house over a note of another dimension keeps that note, not the one behind it", async () => {
  const runtime = builder();
  const controller = new AbortController();
  abortAtBuild(runtime, controller, 4);
  const { context } = brain(runtime, { signal: controller.signal });
  const nether = { ...noted(0, "medium"), part: 0, dimension: "the_nether" };
  context.building!.unfinished = { ...nether, previous: noted(40) };
  assert.equal((await runStep(BUILD, context)).status, "stopped");
  assert.deepEqual(context.building!.unfinished!.previous, nether);
});

// Guard: passes on the unchanged code; removing the size check in `superseded` turns it red (the old note's plan throws).
test("a new house taking the slot of a note whose size it does not know keeps that note without its previous", async () => {
  const runtime = builder();
  const controller = new AbortController();
  abortAtBuild(runtime, controller, 4);
  const { context } = brain(runtime, { signal: controller.signal });
  context.building!.unfinished = { ...UNKNOWN_SIZE, previous: noted(80, "large") };
  assert.equal((await runStep(TOM, context)).status, "stopped");
  assert.deepEqual(context.building!.unfinished!.previous, UNKNOWN_SIZE);
  assert.deepEqual(await recalledUnfinished(runtime), context.building!.unfinished);
});

// The step a list house's stop prints carries the list, and a listed block that fills no part is in no saved role.
for (const materials of [["dirt", "cobblestone"], ["oak_planks", "cobblestone"]]) {
  test(`a house from ${materials.join(" and ")}, resumed by the printed repeat, is not told it names other materials`, async () => {
    const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
    const runtime = new FakeRuntime();
    const blocks = materials.map((name) => ({ name, count: 140 }));
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: blocks };
    const context = contextFor(runtime, { style: "medieval", self: "Ayla", building });
    const first = await runStep({ skill: "build", structure: "house", size: "small", own: true, materials }, context);
    assert.equal(first.status, "done", detailOf(first));
    runtime.snapshot = { ...runtime.snapshot, inventory: [...blocks, { name: "oak_door", count: 1 }] };
    const second = await runStep(stepSchema.parse(JSON.parse(buildStepIn(detailOf(first))!)), context);
    assert.equal(second.status, "done", detailOf(second));
    assert.match(detailOf(second), /resumed your unfinished small medieval house with its saved materials \([^)]*\)$/u);
  });
}

test("a resumed house says the step's materials were not used only when the step names materials it is not built with", () => {
  const small = templateFor("medieval-small")!;
  const wall = templateFor("stone-wall")!;
  const dirt: Materials = Object.fromEntries(STRUCTURAL_ROLES.map((role) => [role, "dirt"]));
  // A note drops a part built with the style's own block: the floor and the walls here are its oak planks.
  const oakFloor: Materials = { foundation: "dirt", pillar: "dirt", trim: "dirt", roof: "dirt" };
  const rows: { why: string; template?: typeof small; saved: Materials; plain?: boolean; step: Extract<Step, { skill: "build" }>["materials"]; other: boolean }[] = [
    { why: "listed blocks that fill no part", saved: dirt, step: ["dirt", "cobblestone", "oak_log"], other: false },
    { why: "a list without the block of a saved part", saved: dirt, step: ["cobblestone"], other: true },
    { why: "a list without the style's own block of a part", saved: oakFloor, step: ["dirt"], other: true },
    { why: "a list with it", saved: oakFloor, step: ["dirt", "oak_planks"], other: false },
    { why: "a wall, which lacks most parts", template: wall, saved: { foundation: "dirt", wall: "dirt" }, step: ["dirt"], other: false },
    { why: "a role map naming a saved block", saved: dirt, step: { wall: "dirt" }, other: false },
    { why: "a role map naming another block", saved: dirt, step: { wall: "cobblestone" }, other: true },
    // A block that is the template's own is dropped from the note (`planTemplate`), so it is compared with the palette.
    { why: "a role map naming the template's own door, which the note does not save", saved: dirt, step: { door: "oak_door" }, other: false },
    { why: "a role map naming another block for a part the note does not save", saved: oakFloor, step: { wall: "cobblestone" }, other: true },
    { why: "a role map naming a part the template does not have and the note does not save", template: wall, saved: { wall: "dirt" }, step: { door: "oak_door" }, other: true },
    { why: "a list on a house not built from a list", saved: { wall: "oak_log" }, plain: false, step: ["oak_log", "cobblestone"], other: true },
  ];
  for (const { why, template = small, saved, plain = true, step, other } of rows) {
    const note: UnfinishedHouse = { ...noted(0), materials: saved, ...(plain && { plainRoles: STRUCTURAL_ROLES }) };
    const clause = resumedClause(note, template, { skill: "build", structure: "house", materials: step });
    assert.equal(clause.endsWith(", not the step's materials"), other, `${why}: ${clause}`);
  }
});
