// Claim visits keep the step's lifetime and consume each arrival even when the claim fails.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { TillFacts } from "../farming/site.ts";
import { unfinishedHousePlan } from "../building/house-facts.ts";
import type { KnownPlace } from "../mind.ts";
import type { SignReading } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { agent, AT_DOOR, site, STEP } from "../skills/small-home-fixtures.test.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { AgentMemory } from "./agent-memory.ts";
import { ClaimVisits, signedAfter, visitHouses } from "./claim-visit.ts";
import { FailedSteps } from "./failed-steps.ts";
import { GameFacts } from "./game-facts.ts";
import { StepRunner } from "./step-runner.ts";
import { newWork } from "./work.ts";

const DOOR = { x: 0, y: 64, z: 0 };
const CLAIM = { position: { x: 1, y: 64, z: -1 }, facing: "north", attach: "ground", placed: true } as const;
const HOME: KnownPlace = { name: "home", detail: "my house", own: true, house: { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {}, owner: "Ayla", dimension: "overworld", claim: CLAIM } };
const WALK = { kind: "step", thought: "", step: { skill: "go_to", ...DOOR } } as const;
const FAR_DOOR = { x: 40, y: 64, z: 0 };
const TWIN_NAME = "the small medieval house you built";

/** An own place holding a house note at `door`; a house named alike is a second house, not the same one. */
function ownPlace(name: string, door: typeof DOOR, dimension = "overworld", claim?: typeof CLAIM): KnownPlace {
  return { name, detail: "my house", own: true, house: { size: "small", style: "medieval", door, facing: "north", materials: {}, owner: "Ayla", dimension, ...(claim === undefined ? {} : { claim }) } };
}

/** Script the read separately: FakeRuntime's place_sign success does not supply a server text observation. */
function sign(front: SignReading["front"] = ["Ayla", "Welcome", "", ""], known = true): SignReading {
  return { position: CLAIM.position, block: "oak_sign", front, back: ["", "", "", ""], known };
}

/** The real runner, body and memory over the shared brain runtime; every explicit runtime read is counted. */
function fixture() {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, lastDeath: null, inventory: [{ name: "oak_sign", count: 1 }] };
  runtime.blockTags = { ...runtime.blockTags, air: ["air", "replaceable"], oak_sign: ["standing_signs"] };
  runtime.signs = [sign()];
  const calls = { status: 0, readSigns: 0, cellsAt: 0, blockKinds: 0, itemFamily: 0, craftingNeeds: 0 };
  for (const method of Object.keys(calls) as (keyof typeof calls)[]) {
    const original = runtime[method].bind(runtime) as (...args: never[]) => Promise<unknown>;
    Object.assign(runtime, { [method]: (...args: never[]) => { calls[method] += 1; return original(...args); } });
  }
  const mind = scriptedMind().mind;
  const logs: string[] = [];
  const options = { runtime, persona: testPersona(), mind, otherAgents: { names: () => [] }, log: (line: string) => logs.push(line) };
  const body = new Body(runtime, options.log, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  memory.places.push(HOME);
  const failedSteps = new FailedSteps();
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps, soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, relations: null, startStep: (work, controller) => { work.step = controller; }, endStep: (work, controller) => { if (work.step === controller) work.step = null; } });
  const work = newWork({ text: "walk home", requester: null, purpose: "travelling" });
  const run = () => runner.runChosenStep(work, WALK, runtime.snapshot);
  return { runtime, calls, mind, logs, body, memory, runner, failedSteps, work, run };
}

for (const location of ["no houses", "far", "standing"] as const) test(`start, end and post-visit status reads per step end: ${location}`, async () => {
  const f = fixture();
  const near = location === "standing";
  if (location === "no houses") f.memory.places.splice(0);
  if (location === "far") f.runtime.snapshot = { ...f.runtime.snapshot, position: { ...DOOR, x: 13 } };
  const run = await f.run();
  await f.runner.recordStep(f.work, WALK, run, f.runtime.snapshot);
  assert.equal(f.calls.status, 5, "start baseline, where the walk starts (named when it fails), the read before navigate, end read, and the read after the visit check (activityOf reuses the last)");
  assert.equal(f.calls.readSigns, near ? 1 : 0);
  assert.equal(f.calls.cellsAt + f.calls.blockKinds + f.calls.itemFamily + f.calls.craftingNeeds, 0);
  assert.equal(f.runtime.submitted.length, 1, "standing visit adds only read_signs; no house adds no call");
  if (near) {
    for (let i = 0; i < 20; i += 1) await f.run();
    assert.equal(f.calls.readSigns, 1, "staying near for 20 more step ends never checks again");
    assert.equal(f.calls.status, 105, "five status reads per step with one action; no status call inside the standing-sign check");
    assert.equal(f.runtime.submitted.length, 21, "subsequent nearby steps only navigate");
  }
});

test("an unavailable step-end status skips the visit; activityOf retains its fallback read", async () => {
  const f = fixture();
  const status = f.runtime.status.bind(f.runtime);
  let reads = 0;
  f.runtime.status = async () => {
    reads += 1;
    if (reads === 4) throw new Error("end status unavailable");
    return status();
  };
  const run = await f.run();
  assert.equal(run.after, null);
  await f.runner.recordStep(f.work, WALK, run, f.runtime.snapshot);
  assert.equal(reads, 5);
  assert.equal(f.calls.readSigns, 0);
});

test("leaving and coming back puts a lost sign back, only beyond twice the resume range", async () => {
  const f = fixture();
  f.runtime.snapshot = { ...f.runtime.snapshot, position: { ...DOOR, x: 6.001 } };
  await f.run();
  assert.equal(f.calls.readSigns, 0);
  f.runtime.snapshot = { ...f.runtime.snapshot, position: { ...DOOR, x: 6 } };
  await f.run();
  assert.equal(f.calls.readSigns, 1, "an armed arrival outside six did not consume the edge");
  f.runtime.signs = [];
  for (const x of [6.001, 12, 6]) {
    f.runtime.snapshot = { ...f.runtime.snapshot, position: { ...DOOR, x } };
    await f.run();
  }
  assert.equal(f.calls.readSigns, 1, "neither the annulus nor exactly 12 rearms");
  f.runtime.snapshot = { ...f.runtime.snapshot, position: { ...DOOR, x: 12.001 } };
  await f.run();
  f.runtime.snapshot = { ...f.runtime.snapshot, position: { ...DOOR, x: 6 } };
  await f.run();
  assert.equal(f.calls.readSigns, 2);
  assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "place_sign").length, 1);
  assert.equal(f.calls.cellsAt, 1);
  assert.equal(f.calls.blockKinds, 1);
  assert.equal((await f.run()).result.status, "done", "the next action runs after fresh placement");
});

for (const legacy of ["dimension", "owner", "other dimension"] as const) test(`${legacy}: ineligible house is skipped`, async () => {
  const f = fixture();
  const house = { ...HOME.house! };
  if (legacy === "dimension") delete house.dimension;
  if (legacy === "owner") delete house.owner;
  if (legacy === "other dimension") house.dimension = "the_nether";
  f.memory.places.splice(0, 1, { ...HOME, own: false, house });
  await f.run();
  assert.equal(f.calls.readSigns, 0);
  f.memory.places.splice(0, 1, HOME);
  await f.run();
  assert.equal(f.calls.readSigns, 1);
});

test("a legacy own house uses self; only one of two nearby houses is checked per step", async () => {
  const f = fixture();
  f.runtime.signs = [sign(["", "", "", ""])];
  const { owner: _owner, ...house } = HOME.house!;
  f.memory.places.splice(0, 1, { ...HOME, house }, { ...HOME, name: "second", house: { ...HOME.house!, door: { ...DOOR, x: 2 } } });
  await f.run();
  assert.equal(f.calls.readSigns, 1);
  assert.deepEqual(f.runtime.submitted.find(({ tool }) => tool === "place_sign")?.input.lines, ["Ayla"]);
  await f.run();
  assert.equal(f.calls.readSigns, 2);
});

test("the unfinished house is claimed at a visit and keeps the observed claim", async () => {
  const f = fixture();
  f.memory.places.splice(0);
  f.memory.building.unfinished = { kind: "small medieval house", site: { door: DOOR, facing: "north" }, part: 1, owner: "Steve", dimension: "overworld" };
  f.runtime.signs = [sign(["", "", "", ""])];
  await f.run();
  assert.deepEqual(f.runtime.submitted.find(({ tool }) => tool === "place_sign")?.input.lines, ["Steve"]);
  assert.deepEqual(f.memory.building.unfinished?.claim, CLAIM);
});

test("the sign of an unfinished house built \"as\" is not told of a pending move beside it; a home's is", async () => {
  for (const [as, what] of [[undefined, "small medieval house, living with Bruno"], ["warehouse", "the shared warehouse of Ayla"]] as const) {
    const f = fixture();
    f.runtime.signs = [sign(["", "", "", ""])];
    const told: unknown[] = [];
    const unfinished = { kind: "small medieval house", site: { door: DOOR, facing: "north" as const }, part: 1, owner: "Ayla", dimension: "overworld", ...(as !== undefined && { as }) };
    // Bruno's home door 21 blocks east: a home plot on DOOR touches theirs.
    const villageMove = { pendingMove: () => ({ partner: "Bruno", door: { x: 21, y: 64, z: 0 }, partnerOnline: true, dimension: "overworld" }), moveDone: () => undefined };
    const context = contextFor(f.runtime, { self: "Ayla", villageMove, building: { unfinished }, body: f.body, signLines: async (input) => { told.push(input.occasion === "claim" ? input.what : input); return []; } });
    await new ClaimVisits().check(context, visitHouses(context, []), f.runtime.snapshot);
    assert.deepEqual(told, [what], `as ${as}`);
  }
});

test("a blank sign at a visit is filled: seven status reads and one model call", async () => {
  const f = fixture();
  f.runtime.signs = [sign(["", "", "", ""])];
  let models = 0;
  f.mind.signLines = async () => { models += 1; return ["Welcome back"]; };
  await f.run();
  const placed = f.runtime.submitted.filter(({ tool }) => tool === "place_sign");
  assert.equal(placed.length, 1);
  assert.equal(placed[0]?.input.fill_blank, true);
  assert.equal(f.calls.status, 7, "baseline, where the walk starts, before navigate, end, pre-fill status, before place_sign, and the status read again after the visit acted");
  assert.equal(f.calls.readSigns, 1);
  assert.equal(f.calls.blockKinds + f.calls.cellsAt + f.calls.itemFamily + f.calls.craftingNeeds, 0);
  assert.equal(models, 1);
});

for (const row of [
  { planks: 6, part: 0, unfinished: true, reserved: true },
  { planks: 36, part: 0, unfinished: true, reserved: true },
  { planks: 36, part: 8, unfinished: true, reserved: true },
  { planks: 6, part: 0, unfinished: false, reserved: false },
]) test(`a visit spares unfinished construction stock (${JSON.stringify(row)})`, async () => {
  const f = fixture();
  f.runtime.signs = [];
  f.runtime.snapshot = { ...f.runtime.snapshot, inventory: [{ name: "oak_planks", count: row.planks }, { name: "stick", count: 1 }] };
  f.runtime.itemFamilies = { sign: ["oak_sign"] };
  f.runtime.recipes = { oak_sign: { makes: 3, needs: [{ item: "oak_planks", count: 6 }, { item: "stick", count: 1 }] } };
  if (row.unfinished) f.memory.building.unfinished = { kind: "small medieval house", site: { door: { ...DOOR, x: 100 }, facing: "north" },
    part: row.part, owner: "Steve", dimension: "overworld" };
  await f.run();
  assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "craft_item").length, row.reserved ? 0 : 1);
  assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "place_sign").length, row.reserved ? 0 : 1);
  assert.equal(f.calls.readSigns, 1);
  assert.ok(f.logs.some((line) => line.includes(row.reserved ? "no_sign" : "placed")));
  if (!row.reserved) assert.equal(Object.values(f.calls).reduce((sum, count) => sum + count, 0), 16,
    "all runtime calls of the crafting visit step: start and end status, where the walk starts, craft, placement, the status read after the visit and one before each of the three actions");
  assert.equal((await f.run()).result.status, "done", "the body remains usable after crafting or no_sign");
  assert.equal(f.calls.readSigns, 1);
});

for (const failure of ["read", "action", "unknown"] as const) test(`${failure} failure consumes the visit through 20 near steps; departure rearms it`, async () => {
  const f = fixture();
  if (failure === "unknown") f.runtime.signs = [sign(["", "", "", ""], false)];
  if (failure === "read") f.runtime.readSigns = async () => { f.calls.readSigns += 1; throw new Error("read unavailable"); };
  if (failure === "action") { f.runtime.signs = [sign(["", "", "", ""])]; f.runtime.throwNext.place_sign = "action unavailable"; }
  const run = await f.run();
  assert.deepEqual(run.result, { status: "done", detail: "reached x=0 y=64 z=0" });
  for (let i = 0; i < 20; i += 1) await f.run();
  assert.equal(f.calls.readSigns, 1);
  f.runtime.snapshot = { ...f.runtime.snapshot, position: { ...DOOR, z: 13 } };
  await f.run();
  f.runtime.snapshot = { ...f.runtime.snapshot, position: DOOR };
  await f.run();
  assert.equal(f.calls.readSigns, 2);
});

test("the step controller aborts a visit's model call; the next step runs and acts", async () => {
  const f = fixture();
  f.runtime.signs = [sign(["", "", "", ""])];
  f.mind.signLines = async (_input, signal) => {
    assert.notEqual(f.work.step, null);
    // Both Agent.stopWorkOf (owner stop) and Agent.take (a taken objective) abort this controller.
    f.work.step!.abort();
    assert.equal(signal.aborted, true);
    return [];
  };
  const run = await f.run();
  assert.equal(run.result.status, "done", "a visit never rewrites the chosen step's result");
  assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "place_sign").length, 0);
  assert.ok(f.logs.some((line) => line.includes("stopped")));
  assert.equal(f.work.step, null);
  assert.equal(f.body.onAction, null);
  assert.equal((await f.run()).result.status, "done");
  assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "navigate").length, 2);
  assert.equal(f.calls.readSigns, 1, "stopped visit still consumed its edge");
});

for (const reason of ["abort", "death"] as const) test(`a step ended by ${reason} does not visit`, async () => {
  const f = fixture();
  f.runtime.succeedEffects.navigate = () => {
    if (reason === "abort") f.work.step!.abort();
    else f.runtime.die("Zombie", { cancelRunning: false });
  };
  await f.run();
  assert.equal(f.calls.readSigns, 0);
  delete f.runtime.succeedEffects.navigate;
  await f.run();
  assert.equal(f.calls.readSigns, 1);
});

test("death during the visit's place_sign is observed by the step watch and the next step acts", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const f = fixture();
  f.runtime.signs = [sign(["", "", "", ""])];
  f.runtime.durations.place_sign = 100_000;
  const submit = f.runtime.submit.bind(f.runtime);
  f.runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    if (tool === "place_sign") f.runtime.die("Zombie");
    return state;
  };
  const run = await clock.settle(f.run(), 2_000);
  assert.match(run.died ?? "", /you died during this step/u);
  assert.equal(run.actions.filter(({ tool }) => tool === "place_sign").length, 1);
  await f.runner.recordStep(f.work, WALK, run, f.runtime.snapshot);
  assert.match(f.work.steps[0]?.detail ?? "", /you died during this step/u);
  assert.equal((await clock.settle(f.run(), 2_000)).result.status, "done");
});

test("a visit that places the carried sign: the step's after inventory no longer holds it", async () => {
  const f = fixture();
  f.runtime.signs = [];
  // Stand-in: the fake's successful placement takes the carried sign at once. The game's inventory timing for a placed
  // sign is not measured here (unverified); a failed placement keeps the sign.
  let carried = true;
  f.runtime.succeedEffects.place_sign = () => { carried = false; };
  const status = f.runtime.status.bind(f.runtime);
  f.runtime.status = async () => {
    const current = await status();
    return carried ? current : { ...current, inventory: current.inventory.filter(({ name }) => name !== "oak_sign") };
  };
  const run = await f.run();
  assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "place_sign").length, 1, "the visit placed the sign");
  assert.equal(run.after?.inventory.some(({ name }) => name === "oak_sign"), false, "after is read after the visit's placement");
});

/** A free house the bot built and remembers: visited with the free lines while its note holds it (S3 D4). */
const FREE_PLACE: KnownPlace = { name: "the small medieval house you built, free for a newcomer", detail: "a house", house: { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {}, owner: "Ayla", dimension: "overworld", as: "free" } };
const holding = (held: boolean) => ({ pendingMove: () => null, moveDone: () => undefined, freeHouses: { holds: () => held, built: () => undefined, released: () => undefined, gone: () => undefined, claimed: () => undefined, offered: () => null } });

/** A visit of the bot's free house (or `places`), with the model giving `lines` and the signs as they stand. */
function freeVisit(options: { readonly lines?: string[]; readonly signs?: readonly SignReading[]; readonly held?: boolean; readonly places?: readonly KnownPlace[]; readonly unfinished?: boolean } = {}) {
  const f = fixture();
  f.runtime.signs = options.signs ?? [];
  const asked: string[] = [];
  const remembered: KnownPlace[] = [];
  const building = { unfinished: options.unfinished === true ? { kind: "small medieval house", site: { door: DOOR, facing: "north" as const }, part: 1, owner: "Ayla", dimension: "overworld", as: "free" as const } : null };
  const context = contextFor(f.runtime, { self: "Ayla", body: f.body, building, villageMove: holding(options.held ?? true), remember: (place) => remembered.push(place), signLines: async (input) => { asked.push(input.occasion); return options.lines ?? ["Free house"]; } });
  const places = options.places ?? [FREE_PLACE];
  const visit = async (visits: ClaimVisits = new ClaimVisits()) => (await visits.check(context, visitHouses(context, places), f.runtime.snapshot))?.clause ?? null;
  const written = () => f.runtime.submitted.filter(({ tool }) => tool === "place_sign").map(({ input }) => [input.lines, input.fill_blank === true]);
  return { f, visit, written, asked, remembered };
}

for (const row of [
  { name: "no sign: one is placed", options: {}, filled: false },
  { name: "a blank sign: it is filled", options: { signs: [sign(["", "", "", ""])] }, filled: true },
  { name: "unfinished, mid-build", options: { unfinished: true, places: [] }, filled: false },
] as const) {
  test(`arrival at a free house with ${row.name}, with the free lines and never a name`, async () => {
    const { visit, written, asked } = freeVisit(row.options);
    assert.match(await visit() ?? "", /claim visit: (placed|filled)/u);
    assert.deepEqual(written(), [[["", "Free house"], row.filled]]);
    assert.deepEqual(asked, ["free"]);
  });
}

test("a free house whose model gives no line is left unsigned, and tried again at the next visit", async () => {
  const lines: string[] = [];
  const { f, visit, written, remembered } = freeVisit({ lines });
  const visits = new ClaimVisits();
  assert.match(await visit(visits) ?? "", /unwritten/u);
  assert.deepEqual(written(), []);
  assert.equal(remembered.length, 0);
  lines.push("Come in");
  f.runtime.snapshot = { ...f.runtime.snapshot, position: { ...DOOR, x: 13 } };
  await visit(visits);
  f.runtime.snapshot = { ...f.runtime.snapshot, position: DOOR };
  await visit(visits);
  assert.deepEqual(written(), [[["", "Come in"], false]]);
});

test("a free house whose sign stands keeps it: its first line empty is standing, a name on it is taken", async () => {
  for (const [front, status, kept] of [[["", "Free house", "", ""], "standing", ["free"]], [["Theo", "mine", "", ""], "taken", []]] as const) {
    const { visit, written, remembered } = freeVisit({ signs: [sign([...front])] });
    assert.match(await visit() ?? "", new RegExp(`claim visit: ${status}`, "u"));
    assert.deepEqual(written(), []);
    assert.deepEqual(remembered.map((place) => place.house?.as), kept, "a standing sign is remembered as the free house's");
  }
});

test("a remembered free house the note no longer holds (claimed, or ended) is not visited: no name is ever written on it", async () => {
  const { visit, written, f } = freeVisit({ held: false });
  assert.equal(await visit(), null);
  assert.deepEqual(written(), []);
  assert.equal(f.calls.readSigns, 0);
});

for (const row of [
  { name: "two houses of one template and name, beside a place with no house", places: [{ name: "the field", detail: "wheat", own: true }, ownPlace(TWIN_NAME, DOOR), ownPlace(TWIN_NAME, FAR_DOOR)], visits: [[DOOR, null], [FAR_DOOR, null]] },
  { name: "the same door in another dimension", places: [ownPlace(TWIN_NAME, DOOR), ownPlace(TWIN_NAME, DOOR, "the_nether")], visits: [[DOOR, null], [DOOR, null]] },
  { name: "two notes of one door, the newer claim", places: [ownPlace("first note", DOOR), ownPlace("second note", DOOR, "overworld", CLAIM)], visits: [[DOOR, CLAIM]] },
]) test(`visitHouses: ${row.name}`, () => {
  const context = contextFor(new FakeRuntime(), { self: "Ayla" });
  assert.deepEqual(visitHouses(context, row.places).map(({ door, claim }) => [door, claim]), row.visits);
});

// A starter home is claimed at a visit only once its door stands (spec 2026-12-24-small-homes, task 2c): before that the
// sign would be crafted and placed for a house that is not finished, and its door cell may be unloaded.
const STARTER: KnownPlace = { ...HOME, house: { ...HOME.house!, template: "small-home-europe", starter: true } };

/** A starter home at its door with the carried stock of a sign; `door` is the block the door cell holds (none: air). */
function starterVisit(door?: string) {
  const f = fixture();
  f.memory.places.splice(0, 1, STARTER);
  f.runtime.signs = [];
  f.runtime.snapshot = { ...f.runtime.snapshot, inventory: [{ name: "oak_planks", count: 8 }, { name: "stick", count: 1 }] };
  f.runtime.itemFamilies = { sign: ["oak_sign"] };
  f.runtime.recipes = { oak_sign: { makes: 3, needs: [{ item: "oak_planks", count: 6 }, { item: "stick", count: 1 }] } };
  if (door !== undefined) f.runtime.world.set("0,64,0", door);
  return f;
}

test("a starter home with no door, or whose door cell is unloaded, is skipped at a visit: no craft, no sign", async () => {
  for (const door of [undefined, "unloaded"]) {
    const f = starterVisit(door);
    await f.run();
    assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "craft_item").length, 0, `door: ${door ?? "none"}`);
    assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "place_sign").length, 0, `door: ${door ?? "none"}`);
    assert.equal(f.calls.readSigns, 0, `door: ${door ?? "none"}`);
  }
});

// The door and sign hints read the home record, so a claim made at a visit is written there as well as on the house's note.
test("a visit that claims the home's sign writes the claim on the home record, and leaves the record of a home elsewhere as it was (spec 2026-12-24-small-homes D2)", async () => {
  const unclaimed = { size: "small", style: "medieval", door: DOOR, facing: "north", materials: {}, owner: "Ayla", dimension: "overworld" } as const;
  for (const [door, expected] of [[DOOR, CLAIM], [{ ...DOOR, x: 40 }, undefined]] as const) {
    const f = fixture();
    f.memory.places.splice(0, 1, { ...HOME, house: unclaimed });
    f.memory.setHome({ name: "home", door, facing: "north", dimension: "overworld", min: door, max: door, house: { ...unclaimed, door } });
    await f.run();
    assert.equal(f.calls.readSigns, 1, "the visit read the sign");
    assert.deepEqual(f.memory.home?.house.claim, expected, `home door at x ${door.x}`);
  }
});

test("a starter home whose door stands is claimed at a visit: one craft, one sign", async () => {
  const f = starterVisit("oak_door");
  f.runtime.blockTags = { ...f.runtime.blockTags, oak_door: ["doors"] };
  await f.run();
  assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "craft_item").length, 1);
  assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "place_sign").length, 1);
});

test("an unfinished starter house with no door at its site is not claimed at a visit", async () => {
  const f = fixture();
  f.memory.places.splice(0);
  f.runtime.snapshot = { ...f.runtime.snapshot, inventory: [{ name: "oak_planks", count: 8 }, { name: "stick", count: 1 }] };
  f.runtime.itemFamilies = { sign: ["oak_sign"] };
  f.runtime.recipes = { oak_sign: { makes: 3, needs: [{ item: "oak_planks", count: 6 }, { item: "stick", count: 1 }] } };
  f.memory.building.unfinished = { kind: "small europe home", template: "small-home-europe", site: { door: DOOR, facing: "north" }, part: 0, owner: "Ayla", dimension: "overworld" };
  await f.run();
  assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "craft_item").length, 0);
  assert.equal(f.runtime.submitted.filter(({ tool }) => tool === "place_sign").length, 0);
  assert.equal(f.calls.readSigns, 0);
});

// What the first look lacked comes while the bot stays at its home (plan 2026-12-30-sign-hung-when-carried).
const sent = (f: ReturnType<typeof fixture>, tool: string) => f.runtime.submitted.filter((call) => call.tool === tool).length;

/** Whether `visits` says how to hang an oak sign a step brought, for the small home at DOOR with its door and no sign. */
function saysToHang(visits: ClaimVisits, f: ReturnType<typeof fixture>, owed: Parameters<ClaimVisits["signToHang"]>[3] = []): boolean {
  const { claim: _signed, ...unsigned } = STARTER.house!;
  const home = { name: "home", door: DOOR, facing: "north" as const, dimension: "overworld", min: DOOR, max: DOOR, house: { ...unsigned, hung: true as const } };
  return visits.signToHang(home, { ...f.runtime.snapshot, inventory: [] }, [{ name: "oak_sign", count: 1, families: ["sign"] }], owed) !== null;
}

test("a home whose door comes after the first look is signed at the next step's end, with no walk away", async () => {
  const f = starterVisit();
  f.runtime.blockTags = { ...f.runtime.blockTags, oak_door: ["doors"] };
  await f.run();
  assert.equal(sent(f, "place_sign"), 0, "no door hangs yet");
  f.runtime.world.set("0,64,0", "oak_door");
  await f.run();
  assert.deepEqual([sent(f, "craft_item"), sent(f, "place_sign")], [1, 1]);
});

test("a visit with no sign to be had is made again near the home once a sign is carried, and not before", async () => {
  const f = starterVisit("oak_door");
  f.runtime.blockTags = { ...f.runtime.blockTags, oak_door: ["doors"] };
  f.runtime.snapshot = { ...f.runtime.snapshot, inventory: [] };
  await f.run();
  assert.equal(f.calls.readSigns, 1);
  for (let i = 0; i < 5; i += 1) await f.run();
  assert.equal(f.calls.readSigns, 1, "nothing is read again while no sign is carried");
  f.runtime.snapshot = { ...f.runtime.snapshot, position: { ...DOOR, x: 6.001 }, inventory: [{ name: "oak_sign", count: 1 }] };
  await f.run();
  assert.equal(sent(f, "place_sign"), 0, "too far from the home to hang it");
  f.runtime.snapshot = { ...f.runtime.snapshot, position: DOOR };
  await f.run();
  assert.equal(sent(f, "place_sign"), 1);
});

test("a sign got beside an unfinished porch house is hung only once the porch cell under it stands", async () => {
  const f = fixture();
  f.memory.places.splice(0);
  f.runtime.signs = [];
  f.runtime.snapshot = { ...f.runtime.snapshot, inventory: [] };
  f.memory.building.unfinished = { kind: "hanok", template: "hanok", site: { door: DOOR, facing: "north" }, part: 0, owner: "Ayla", dimension: "overworld" };
  await f.run();
  f.runtime.snapshot = { ...f.runtime.snapshot, inventory: [{ name: "oak_sign", count: 1 }] };
  await f.run();
  assert.equal(sent(f, "place_sign"), 0, f.logs.join("\n"));
  const plan = unfinishedHousePlan(f.memory.building.unfinished)!;
  const { x, y, z } = plan.sign!.support;
  f.runtime.world.set(`${x},${y},${z}`, plan.cells.find((cell) => cell.x === x && cell.y === y && cell.z === z)!.block);
  await f.run();
  assert.equal(sent(f, "place_sign"), 1, f.logs.join("\n"));
});

test("a second home near one with no door is looked at once its own door comes", async () => {
  const f = starterVisit();
  f.runtime.blockTags = { ...f.runtime.blockTags, oak_door: ["doors"] };
  f.memory.places.splice(0, f.memory.places.length, STARTER, { ...STARTER, house: { ...STARTER.house!, door: { x: 3, y: 64, z: 0 } } });
  for (let i = 0; i < 2; i += 1) await f.run();
  f.runtime.world.set("3,64,0", "oak_door");
  await f.run();
  assert.equal(sent(f, "place_sign"), 1, f.logs.join("\n"));
});

test("a home whose sign spot another's sign holds is not told how to hang one; a later look that ends otherwise takes that back", async () => {
  const f = starterVisit("oak_door");
  f.runtime.blockTags = { ...f.runtime.blockTags, oak_door: ["doors"] };
  const context = contextFor(f.runtime, { self: "Ayla" });
  const visits = new ClaimVisits();
  const spot = visitHouses(context, [STARTER])[0]!.plan()!.sign!.position;
  f.runtime.signs = [{ ...sign(["Tom", "", "", ""]), position: spot }];
  assert.match((await visits.check(context, visitHouses(context, [STARTER]), await f.runtime.status()))!.clause, /^claim visit: taken/u);
  assert.equal(saysToHang(visits, f), false);
  f.runtime.signs = [{ ...sign(), position: spot }];
  await visits.check(context, visitHouses(context, [STARTER]), { ...await f.runtime.status(), position: { ...DOOR, x: 40 } });
  assert.equal(saysToHang(visits, f), false, "going away does not free the spot");
  const look = await visits.check(context, visitHouses(context, [STARTER]), await f.runtime.status());
  assert.match(look!.clause, /^claim visit: standing/u);
  assert.deepEqual(look!.hungAt, DOOR, "a sign found standing takes back the words that ask for one");
  assert.equal(saysToHang(visits, f), true);
});

test("a sign a trade owes is not hung at the home, and nothing says to hang it", async () => {
  const f = starterVisit("oak_door");
  f.runtime.blockTags = { ...f.runtime.blockTags, oak_door: ["doors"] };
  f.runtime.snapshot = { ...f.runtime.snapshot, inventory: [{ name: "oak_sign", count: 1 }] };
  const owed = [{ item: "oak_sign", count: 1, partner: "Tom", tradeId: "t1" }];
  const context = contextFor(f.runtime, { self: "Ayla", owed: () => owed });
  const visits = new ClaimVisits();
  for (let i = 0; i < 2; i += 1) await visits.check(context, visitHouses(context, [STARTER]), await f.runtime.status());
  assert.equal(sent(f, "place_sign"), 0);
  assert.equal(f.calls.readSigns, 1, "the owed sign does not make the home due again");
  assert.deepEqual([saysToHang(visits, f, owed), saysToHang(visits, f)], [false, true]);
});

test("a build that asked for the home's sign is told complete when the sign is hung right after it; another house's sign changes nothing", () => {
  const words = "; it has no sign yet: fetch a sign, then {} again";
  const result = { status: "done", detail: `your small home at x=0 y=64 z=0 now has its door${words}`, noSign: { door: DOOR, words } } as const;
  assert.equal(signedAfter(result.detail, result, DOOR), "your small home at x=0 y=64 z=0 now has its door; its sign hangs now; the build is complete: nothing of it is left to build");
  for (const at of [undefined, FAR_DOOR]) assert.equal(signedAfter(result.detail, result, at), result.detail);
});

test("a sign hung right after a step that left the cell over a home's door open does not call the home complete", async () => {
  const runtime = site([{ name: "dirt", count: 26 }]);
  runtime.placesSigns();
  const { context } = agent(runtime);
  assert.equal((await runStep(STEP, context)).status, "done");
  runtime.world.set("0,66,2", "air");
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "oak_door", count: 1 }] };
  const done = await runStep(AT_DOOR, context);
  assert.ok(done.status === "done", JSON.stringify(done));
  const after = signedAfter(done.detail, done, { x: 0, y: 64, z: 2 });
  assert.match(after, /the cell over its door is open: carry one full block/u, after);
  assert.doesNotMatch(after, /nothing of it is left to build/u);
});

const HANG = `you carry oak_sign, and your small home has its door and no sign: {"skill":"build","template":"small-home-europe","own":true,"x":0,"y":64,"z":0} hangs it`;
for (const row of [
  { name: "a home with its door and no sign", house: { hung: true as const }, before: 0, says: true },
  { name: "a home with no door yet", house: {}, before: 0, says: false },
  { name: "a signed home", house: { hung: true as const, claim: CLAIM }, before: 0, says: false },
  { name: "a home with its door and no sign, the sign carried before the step", house: { hung: true as const }, before: 1, says: false },
]) test(`a step that brought a sign ends far from ${row.name}: ${row.says ? "how to hang it is said, and no remembered failure keeps it" : "nothing is said of it"}`, async () => {
  const f = fixture();
  const { claim: _signed, ...unsigned } = STARTER.house!;
  const house = { ...unsigned, ...row.house };
  f.memory.places.splice(0, 1, { ...STARTER, house });
  f.memory.setHome({ name: "home", door: DOOR, facing: "north", dimension: "overworld", min: DOOR, max: DOOR, house });
  f.runtime.snapshot = { ...f.runtime.snapshot, position: { ...DOOR, x: 40 }, inventory: [{ name: "oak_sign", count: 1 }] };
  const run = await f.run();
  const before = { ...f.runtime.snapshot, inventory: row.before === 0 ? [] : [{ name: "oak_sign", count: row.before, families: ["sign"] }] };
  const record = await f.runner.recordStep(f.work, WALK, run, before);
  assert.equal(record!.detail.endsWith(`; ${HANG}`), row.says, record!.detail);
  const failed = await f.runner.recordStep(f.work, WALK, { ...run, result: { status: "failed", detail: "no way there" } }, before);
  assert.equal(failed!.detail, row.says ? `no way there; ${HANG}` : "no way there");
  assert.deepEqual(f.failedSteps.earlier(f.runtime.snapshot).map(({ detail }) => detail), ["no way there"]);
});
