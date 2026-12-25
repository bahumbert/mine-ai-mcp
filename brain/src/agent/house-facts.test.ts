// Tests of the house facts the goal tier is told (temporary house, unfinished house, template bill) and of house notes saved.
import assert from "node:assert/strict";
import test from "node:test";
import { unfinishedName } from "../building/house-facts.ts";
import { chooseSite, planTemplate } from "../building/plan.ts";
import { houseBox } from "../building/house-site.ts";
import { siteDig } from "../skills/site-prep.ts";
import { templateFor } from "../building/templates.ts";
import { runStep, type UnfinishedHouse } from "../skills.ts";
import type { KnownPlace } from "../mind.ts";
import { memoryNote } from "../memory.ts";
import { brain } from "../skills/unfinished-note-fixtures.test.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, until } from "../testing.ts";
import { agentFor, bodyDownAt, say } from "./agent-fixtures.test.ts";
import { standsAsTemporary } from "../skills/skill-fixtures.test.ts";

/** The goal tier's first request of an agent whose memory holds `place` as its own house. */
async function goalRequestWithHouse(t: { after(fn: () => Promise<void>): void }, house: NonNullable<KnownPlace["house"]>): Promise<string> {
  const runtime = new FakeRuntime();
  runtime.notes = [memoryNote({ kind: "place", place: { name: "the house you built", detail: "door 0 64 2 facing north", own: true, house } })];
  const { planner } = agentFor(t, runtime, { goal: "live well", style: "medieval" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  return planner.requests[0]?.[1]?.content ?? "";
}

test("a temporary house gives its facts, by its template or (an old note) by its style and size: the roles and the template's own blocks, whatever the persona's style", async (t) => {
  const own = templateFor("japanese-small")!.palette.wall!;
  const door = { x: 0, y: 64, z: 2 };
  const byTemplate = await goalRequestWithHouse(t, { template: "japanese-small", family: "east-asia", door, facing: "north", materials: { wall: "dirt" } });
  assert.match(byTemplate, new RegExp(`- \\(building\\) your house at door 0 64 2 is temporary: wall dirt \\(the house's own: ${own}\\)`, "u"));
  assert.match(byTemplate, new RegExp(`improving your house needs \\d+ more ${own}`, "u"));
  const old = await goalRequestWithHouse(t, { size: "small", style: "japanese", door, facing: "north", materials: { wall: "dirt" } });
  assert.match(old, new RegExp(`is temporary: wall dirt \\(the house's own: ${own}\\)`, "u"));
});

test("a house whose template is gone gives no facts and no failure", async (t) => {
  const request = await goalRequestWithHouse(t, { template: "no-such-house", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt" } });
  assert.doesNotMatch(request, /is temporary/u);
  assert.match(request, /Places you know: the house you built/u);
});

// Spec 2026-12-24-small-homes D3 (plan 2026-12-24-small-homes-w2 Task 3): a small home's swap is offered once its door hangs and
// its sign stands, and only while it is the home; a temporary normal house is offered otherwise.
test("a small home's swap is offered only as the home with its door hung and its sign standing; beside a temporary normal house a ready home comes first and an unready one yields to it", async (t) => {
  const door = { x: 0, y: 64, z: 2 };
  const sign = { position: { x: 1, y: 65, z: 2 }, facing: "west" as const, attach: "wall" as const, placed: true };
  const materials = { wall: "dirt", roof: "dirt" };
  const ready = { template: "small-home-europe", family: "europe", door, facing: "north" as const, materials, starter: true, hung: true, claim: sign };
  const unhung = { template: "small-home-europe", family: "europe", door, facing: "north" as const, materials, starter: true, claim: sign };
  const unsigned = { template: "small-home-europe", family: "europe", door, facing: "north" as const, materials, starter: true, hung: true };
  const normal = { size: "small" as const, style: "medieval", door: { x: 40, y: 64, z: 2 }, facing: "north" as const, materials: { wall: "cobblestone" } };
  const homeOf = (house: NonNullable<KnownPlace["house"]>) => memoryNote({ kind: "home", home: { name: "home", door: house.door, facing: "north", dimension: "overworld", min: { x: -2, y: 64, z: 2 }, max: { x: 2, y: 67, z: 6 }, house } });
  const place = (name: string, house: NonNullable<KnownPlace["house"]>) => memoryNote({ kind: "place", place: { name, detail: `door ${house.door.x} 64 2 facing north`, own: true, house } });
  const other = memoryNote({ kind: "home", home: { name: "home", door: { x: 80, y: 64, z: 2 }, facing: "north", dimension: "overworld", min: { x: 78, y: 64, z: 0 }, max: { x: 82, y: 67, z: 6 }, house: { size: "small", style: "medieval", door: { x: 80, y: 64, z: 2 }, facing: "north", materials: {} } } });
  const none = "you have no temporary house of your own to improve";
  const again = `then build again at its door: {"skill":"build","template":"small-home-europe","x":0,"y":64,"z":2,"own":true}`;
  const noDoor = `your small europe home still needs a door before its blocks are swapped: fetch a door, ${again}`;
  const noSign = `your small europe home still needs a sign before its blocks are swapped: fetch a sign, ${again}`;
  // `stands`: the house as the build left it in the world, when a swap is offered (nothing stands for a refusal).
  for (const { name, notes, offered, refusal, stands } of [
    { name: "the home, door hung, sign standing", notes: [place("the small home you built", ready), homeOf(ready)], offered: door, refusal: null, stands: ready },
    { name: "the home, door not hung", notes: [place("the small home you built", unhung), homeOf(unhung)], offered: null, refusal: noDoor, stands: null },
    { name: "the home, sign not standing", notes: [place("the small home you built", unsigned), homeOf(unsigned)], offered: null, refusal: noSign, stands: null },
    { name: "no longer the home", notes: [place("the small home you built", ready), other], offered: null, refusal: none, stands: null },
    { name: "the ready home beside a temporary normal house: the home first", notes: [place("the house you built", normal), place("the small home you built", ready), homeOf(ready)], offered: door, refusal: null, stands: ready },
    { name: "the unready home beside a temporary normal house: that house", notes: [place("the house you built", normal), place("the small home you built", unhung), homeOf(unhung)], offered: normal.door, refusal: null, stands: normal },
  ] as const) {
    const asked = new FakeRuntime();
    asked.notes = [...notes];
    const { planner } = agentFor(t, asked, { goal: "live well", style: "medieval" });
    planner.reply({ objective: "rest a while" });
    await until(() => planner.requests.length === 1);
    const request = planner.requests[0]?.[1]?.content ?? "";
    if (offered === null) assert.doesNotMatch(request, /is temporary|improving your house/u, name);
    else assert.match(request, new RegExp(`your house at door ${offered.x} ${offered.y} ${offered.z} is temporary`, "u"), name);
    const runtime = new FakeRuntime();
    runtime.notes = [...notes];
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: templateFor("medieval-small")!.palette.wall!, count: 400 }] };
    if (stands !== null) {
      standsAsTemporary(runtime, stands);
      // The swap's own placements land in the world, so its box read after the swap sees them.
      runtime.placesBuiltBlocks();
      // The sign is set on a finished planks cell: this fixture's wall-sign case (a build hangs a ground sign, `claim-sign.ts`
      // `placeClaim`; unverified here). A temporary support would be refused by the claim check.
      runtime.world.set("1,65,2", "oak_planks");
    }
    const { memory, context } = brain(runtime);
    await memory.recallMemory();
    const result = await runStep({ skill: "improve_house" }, { ...context, ownHouse: () => memory.houseToImprove(), home: () => memory.home, remember: () => undefined });
    if (refusal === null) assert.equal(result.status, "done", `${name}: ${JSON.stringify(result)}`);
    else assert.deepEqual(result, { status: "failed", detail: refusal }, name);
    if (refusal !== null) assert.equal(runtime.submitted.filter((call) => call.tool === "build_structure").length, 0, `${name}: no cell is sent with nothing standing`);
  }
});

// Spec D3 through the host: the swap line of the goal call, the `improve_house` line of the work call and the step it sends
// agree; a home in another dimension keeps its line, with no block of this dimension counted as its own.
test("a small home with its door and sign, better blocks carried: the goal line, the step menu and the step agree; with no door, none of the three", async (t) => {
  const door = { x: 0, y: 64, z: 2 };
  const claim = { position: { x: 1, y: 64, z: 1 }, facing: "north" as const, attach: "ground" as const, placed: true };
  const house = { template: "small-home-europe", family: "europe", door, facing: "north" as const, materials: { wall: "dirt", roof: "dirt" }, starter: true, claim };
  for (const { name, hung } of [{ name: "door hung", hung: true }, { name: "no door", hung: false }]) {
    const record = { ...house, ...(hung && { hung: true }) };
    const runtime = new FakeRuntime();
    runtime.walkOnNavigate = true;
    runtime.placesBuiltBlocks();
    standsAsTemporary(runtime, record);
    // With no door the two cells stand open: a door found there would have the home written hung.
    if (!hung) for (const y of [door.y, door.y + 1]) runtime.world.set(`${door.x},${y},${door.z}`, "air");
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "oak_planks", count: 400 }] };
    runtime.notes = [memoryNote({ kind: "home", home: { name: "home", door, facing: "north", dimension: "overworld", min: { x: -2, y: 63, z: 1 }, max: { x: 2, y: 66, z: 6 }, house: record } })];
    const { planner, action } = agentFor(t, runtime, { goal: "live well", style: "medieval" });
    action.reply({ step: { skill: "improve_house" } }, { done: "looked after the house" });
    planner.reply({ objective: "make the house better" });
    await until(() => action.requests.length === 2);
    const line = /your house at door 0 64 2 is temporary: wall dirt, roof dirt/u;
    const menu = /\{"skill":"improve_house"/u;
    const result = action.requests[1]?.at(-1)?.content ?? "";
    const sent = runtime.submitted.filter((call) => call.tool === "build_structure").length;
    if (hung) {
      assert.match(planner.requests[0]?.[1]?.content ?? "", line, name);
      assert.match(action.requests[0]?.[0]?.content ?? "", menu, name);
      assert.match(result, /improved your small europe home: wall, roof now oak_planks/u, name);
      assert.ok(sent > 0, `${name}: the cells are sent`);
    } else {
      assert.doesNotMatch(planner.requests[0]?.[1]?.content ?? "", line, name);
      assert.doesNotMatch(action.requests[0]?.[0]?.content ?? "", menu, name);
      assert.match(result, /still needs a door before its blocks are swapped/u, name);
      assert.equal(sent, 0, `${name}: nothing is sent`);
    }
  }
});

// A small home's door is swapped only by name: its line names that step and bills the door, after its other parts, and it
// does not hide another temporary house meanwhile.
test("a small home's door is offered only by name: alone, with the step that names it and the door billed; after its walls; and after a temporary house", async (t) => {
  const door = { x: 0, y: 64, z: 2 };
  const claim = { position: { x: 1, y: 64, z: 1 }, facing: "north" as const, attach: "ground" as const, placed: true };
  const starter = { template: "small-home-europe", family: "europe", door, facing: "north" as const, starter: true, hung: true, claim };
  const normal = { size: "small" as const, style: "medieval", door: { x: 40, y: 64, z: 2 }, facing: "north" as const, materials: { wall: "cobblestone" } };
  const goalCall = async (materials: Record<string, string>, beside: boolean) => {
    const runtime = new FakeRuntime();
    runtime.notes = [
      ...(beside ? [memoryNote({ kind: "place", place: { name: "the house you built", detail: "door 40 64 2 facing north", own: true, house: normal } })] : []),
      memoryNote({ kind: "home", home: { name: "home", door, facing: "north", dimension: "overworld", min: { x: -2, y: 63, z: 1 }, max: { x: 2, y: 66, z: 6 }, house: { ...starter, materials } } }),
    ];
    const { planner } = agentFor(t, runtime, { goal: "live well", style: "medieval" });
    planner.reply({ objective: "rest a while" });
    await until(() => planner.requests.length === 1);
    return planner.requests[0]?.[1]?.content ?? "";
  };
  const alone = await goalCall({ door: "birch_door" }, false);
  assert.match(alone, /your house at door 0 64 2 is temporary: door birch_door \(the house's own: oak_door\); swap it with \{"skill":"improve_house","roles":\["door"\]\}\n/u);
  assert.match(alone, /improving your house needs 1 more oak_door/u);
  const withWalls = await goalCall({ wall: "dirt", door: "birch_door" }, false);
  assert.match(withWalls, /your house at door 0 64 2 is temporary: wall dirt \(the house's own: oak_planks\)\n/u);
  assert.doesNotMatch(withWalls, /more oak_door/u);
  assert.match(await goalCall({ door: "birch_door" }, true), /your house at door 40 64 2 is temporary: wall cobblestone/u);
});

test("an unready small home asked from another dimension sends the bot to its own, with no build step for here", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension: "the_nether" };
  const door = { x: 0, y: 64, z: 2 };
  const house = { template: "small-home-europe", family: "europe", door, facing: "north" as const, materials: { wall: "dirt" }, starter: true };
  runtime.notes = [memoryNote({ kind: "home", home: { name: "home", door, facing: "north", dimension: "overworld", min: { x: -2, y: 63, z: 1 }, max: { x: 2, y: 66, z: 6 }, house } })];
  const { memory, context } = brain(runtime);
  await memory.recallMemory();
  const result = await runStep({ skill: "improve_house" }, { ...context, ownHouse: () => memory.houseToImprove(), home: () => memory.home });
  assert.deepEqual(result, { status: "failed", detail: "your small europe home still needs a door and a sign before its blocks are swapped, and it is in the overworld: go there first" });
});

test("a temporary house in another dimension keeps its line with every changed cell counted, whatever this dimension holds there, and the step says to go there", async (t) => {
  const door = { x: 0, y: 64, z: 2 };
  const house = { size: "small" as const, style: "medieval", door, facing: "north" as const, materials: { wall: "dirt" }, dimension: "overworld" };
  const needs = async (dimension: string, standing: boolean) => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, dimension };
    runtime.notes = [memoryNote({ kind: "place", place: { name: "the house you built", detail: "door 0 64 2 facing north", own: true, house } })];
    // The blocks the finished house would have, standing at these coordinates: in another dimension they are not the house.
    if (standing) for (const cell of planTemplate(templateFor("medieval-small")!, { door, facing: "north" }).cells) runtime.world.set(`${cell.x},${cell.y},${cell.z}`, cell.block);
    const { planner } = agentFor(t, runtime, { goal: "live well", style: "medieval" });
    planner.reply({ objective: "rest a while" });
    await until(() => planner.requests.length === 1);
    return { runtime, missing: (planner.requests[0]?.[1]?.content ?? "").match(/improving your house needs (\d+) more/u)?.[1] };
  };
  const here = await needs("overworld", false);
  assert.ok(here.missing !== undefined, "in its own dimension the walls are counted");
  assert.equal((await needs("the_nether", true)).missing, here.missing, "every changed cell is counted");
  const { runtime } = await needs("the_nether", true);
  const { memory, context } = brain(runtime);
  await memory.recallMemory();
  const result = await runStep({ skill: "improve_house" }, { ...context, ownHouse: () => memory.houseToImprove(), home: () => memory.home });
  assert.deepEqual(result, { status: "failed", detail: "your small medieval house is in the overworld: go there first, then improve again" });
  assert.equal(runtime.submitted.length, 0, "nothing sent, nothing protected");
});

test("an unfinished house is named in the places with the step that resumes it, and in the opportunities", async (t) => {
  const runtime = new FakeRuntime();
  const house = { kind: "small japanese house", template: "japanese-small", site: { door: { x: 5, y: 64, z: 5 }, facing: "north" as const }, part: 2, prepared: true, stage: 1, stages: 4, stageName: "walls" };
  runtime.notes = [memoryNote({ kind: "unfinished_house", house })];
  const { planner } = agentFor(t, runtime, { goal: "build yourself a base" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  const request = planner.requests[0]?.[1]?.content ?? "";
  assert.match(request, /your unfinished small japanese house \(door 5 64 5; \{"skill":"build","template":"japanese-small","x":5,"y":64,"z":5\} walks there and goes on with it\)/u);
  assert.match(request, /- \(building\) your unfinished small japanese house \(stage 2 of 4, walls\), door at 5 64 5: \{"skill":"build","template":"japanese-small","x":5,"y":64,"z":5\}/u);
});

/** The goal tier's first request of an agent (persona Ayla) that holds `house` as its unfinished house. */
async function unfinishedRequest(t: { after(fn: () => Promise<void>): void }, house: UnfinishedHouse): Promise<string> {
  const runtime = new FakeRuntime();
  runtime.notes = [memoryNote({ kind: "unfinished_house", house })];
  const { planner } = agentFor(t, runtime, { goal: "build yourself a base" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  return planner.requests[0]?.[1]?.content ?? "";
}

// T2 (plan 2026-11-29-destructive-orders-rest-a2): a build for another player is named with him in every text that calls it unfinished.
test("an unfinished house built for another player is named with him in the places and the goal hint; one built for the persona or with no owner is not", async (t) => {
  const base = { kind: "small japanese house", template: "japanese-small", site: { door: { x: 5, y: 64, z: 5 }, facing: "north" as const }, part: 2, prepared: true, stage: 1, stages: 4, stageName: "walls" };
  const forTester = await unfinishedRequest(t, { ...base, owner: "Tester" });
  assert.match(forTester, /your unfinished small japanese house for Tester \(door 5 64 5; /u);
  assert.match(forTester, /- \(building\) your unfinished small japanese house for Tester \(stage 2 of 4, walls\)/u);
  const ownBuild = await unfinishedRequest(t, { ...base, owner: "Ayla" });
  assert.match(ownBuild, /your unfinished small japanese house \(door 5 64 5; /u);
  assert.match(ownBuild, /- \(building\) your unfinished small japanese house \(stage 2 of 4, walls\)/u);
});

test("unfinishedName says the owner unless it is the persona (any case); no owner, no name", () => {
  assert.equal(unfinishedName({ kind: "small rustic house", owner: "Tester" }, "Bruno"), "your unfinished small rustic house for Tester");
  assert.equal(unfinishedName({ kind: "small rustic house", owner: "ayla" }, "Ayla"), "your unfinished small rustic house");
  assert.equal(unfinishedName({ kind: "small rustic house" }, "Bruno"), "your unfinished small rustic house", "an older record with no owner");
  assert.equal(unfinishedName({ kind: "small rustic house", owner: "Tester" }, undefined), "your unfinished small rustic house for Tester", "no persona name to compare: the owner is said");
});

test("an unfinished house of a template nobody has any more is dropped at the start and said", async (t) => {
  const runtime = new FakeRuntime();
  runtime.notes = [memoryNote({ kind: "unfinished_house", house: { kind: "rondavel", template: "no-such-house", site: { door: { x: 5, y: 64, z: 5 }, facing: "north" }, part: 2 } })];
  const { planner } = agentFor(t, runtime, { goal: "build yourself a base" });
  planner.reply({ objective: "rest a while" });
  await until(() => planner.requests.length === 1);
  const request = planner.requests[0]?.[1]?.content ?? "";
  assert.doesNotMatch(request, /Places you know: [^\n]*your unfinished/u);
  assert.match(request, /your unfinished rondavel is no longer a house you know how to build/u, "the model reads why it has no house to finish");
});

test("the items an unfinished house needs are its template's bill; one nobody knows needs none and never throws", async (t) => {
  const { agent } = agentFor(t, new FakeRuntime());
  const inside = agent as unknown as { memory: { building: { unfinished: unknown } }; runner: { neededFor(snapshot: unknown, work: unknown): Set<string> } };
  const site = { door: { x: 5, y: 64, z: 5 }, facing: "north" as const };
  const needed = (unfinished: unknown) => {
    inside.memory.building.unfinished = unfinished;
    return inside.runner.neededFor({ inventory: [], foods: [] }, { wanted: new Map<string, number>(), objective: { text: "build" } });
  };
  const own = templateFor("japanese-small")!.palette.wall!;
  assert.ok(needed({ kind: "small japanese house", template: "japanese-small", site, part: 1 }).has(own), "by its template");
  assert.ok(needed({ kind: "small japanese house", site, part: 1 }).has(own), "an old note, by its kind");
  assert.equal(needed({ kind: "gone house", site, part: 1 }).has(own), false, "no template: no bill, no throw");
  assert.equal(needed(null).has(own), false);
});

// Plan 2026-11-09-house-templates Task 1 (P1, run 17b): the unfinished house is saved when it changes, and again when the save did not go through.

/** The unfinished-house notes saved so far, oldest first, as their JSON. */
function unfinishedHouseNotes(runtime: FakeRuntime): string[] {
  return runtime.notes.map((note) => note.context).filter((context) => context.startsWith("brain memory: unfinished_house "));
}

/** A house at Steve's request: Ayla stands by the site with exactly the bill. */
function houseOrderRuntime(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL_HOUSE, players: [{ username: "Steve", position: { x: 8, y: 64, z: 1 } }] };
  // The claim sign's cell is free when the game tags its block (air) so; without the tag the claim reads it as taken and
  // the build refuses to start (the wall behind the sign is then asked to stand already).
  runtime.blockTags = { ...runtime.blockTags, air: ["air", "replaceable"] };
  return runtime;
}

test("a note not saved while the body is down is saved when the body is back", async (t) => {
  const runtime = houseOrderRuntime();
  // A body that is down fails every call, note_save included, until two status reads have failed (`failStatusReads` is no help: the saves must fail too).
  let down = false;
  let failedReads = 0;
  let parts = 0;
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (tool, input) => {
    if (down) throw bodyDownAt(30_000);
    if (tool === "build_structure" && (parts += 1) === 2) {
      down = true;
      throw bodyDownAt(30_000);
    }
    return submit(tool, input);
  };
  const status = runtime.status.bind(runtime);
  runtime.status = async () => {
    if (!down) return status();
    if ((failedReads += 1) >= 2) down = false;
    throw bodyDownAt(30_000);
  };
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply({ say: "Sure.", route: "act", request: "build Steve a small house" }, { say: "Later then." });
  action.reply({ step: { skill: "build" } }, { done: "the body went down; I stop here" });
  await agent.handle(say("Steve", "build me a house"));
  const leftByTheStop = () => unfinishedHouseNotes(runtime).some((note) => note.includes("\"kind\":\"small medieval house\"") && note.includes("\"part\":1,\"prepared\":true"));
  await until(leftByTheStop, 3_000);
  assert.ok(leftByTheStop(), "the record the stop left is saved");
});

test("a house recorded as prepared is saved before its first part is built", async (t) => {
  // A brain that dies during the first part must find the house prepared: the note goes to the body before the next call.
  const runtime = houseOrderRuntime();
  const { agent, chat, action } = agentFor(t, runtime);
  chat.reply({ say: "Sure.", route: "act", request: "build Steve a small house" }, { say: "Done!" });
  action.reply({ step: { skill: "build" } }, { done: "the house is up" });
  await agent.handle(say("Steve", "build me a house"));
  await until(() => runtime.submitted.some((call) => call.tool === "build_structure"));
  const asked = runtime.submitted.flatMap((call) => call.tool === "build_structure" ? ["part"] : call.tool === "note_save" && String(call.input.context).includes("\"prepared\":true") ? ["prepared"] : []);
  assert.deepEqual(asked.slice(0, 2), ["prepared", "part"]);
});

test("a 3-block rise where the bot stands gives a dig count above 0 when the site is read there", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  const plan = planTemplate(templateFor("small-home-europe")!, chooseSite(runtime.snapshot.position, null));
  // The rise stands in the house's own box, on the door's column: 3 blocks above the ground the house is set on.
  for (const y of [64, 65, 66]) runtime.world.set(`${plan.site.door.x},${y},${plan.site.door.z}`, "dirt");
  const started = performance.now();
  const dig = await siteDig(runtime, plan);
  const box = houseBox(plan.batches.flat());
  console.log(`siteDig measured ${(performance.now() - started).toFixed(1)} ms on the fake; box x ${box.min.x}..${box.max.x} y ${box.min.y}..${box.max.y} z ${box.min.z}..${box.max.z}`);
  assert.ok(dig !== null && dig.blocks > 0 && dig.layers > 0, JSON.stringify(dig));
});
