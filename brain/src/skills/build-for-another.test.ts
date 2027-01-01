// A build at the door of a house this bot has on record there, above all one built for another player (plan 2026-12-29-house-for-another-finished).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { planTemplate } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import { runStep, type SkillContext } from "../skills.ts";
import type { FakeRuntime } from "../testing.ts";
import { coveredStarter } from "../shelter/home-shelter-fixtures.test.ts";
import { builds, farAway, repeatedStep, unloadedWhenFar } from "./skill-fixtures.test.ts";
import { agent, DOOR, failed, NORMAL, refusePart, site } from "./small-home-fixtures.test.ts";
import { builder, detailOf, fresh, refill } from "./unfinished-note-fixtures.test.ts";

/** A small home ordered for another player, sited where the bot stands. */
const FOR = { skill: "build", structure: "house", template: "small-home-europe", for: "newcomer" } as const;
/** The whole step a result of that home names, and the same without its player. */
const AGAIN = `{"skill":"build","template":"small-home-europe","x":0,"y":64,"z":2,"for":"newcomer"}`;
const AT = stepSchema.parse({ skill: "build", template: "small-home-europe", x: 0, y: 64, z: 2 });
const THEIRS = "the small europe home for newcomer at x=0 y=64 z=2";
const FINISHED = `${THEIRS} is already finished: nothing was built`;
const DOOR_ITEM = { name: "oak_door", count: 1 };
const SIGN = { name: "oak_sign", count: 1, families: ["sign"] };
const DIRT = { name: "dirt", count: 26 };

type Bag = Parameters<typeof site>[0];

const give = (runtime: FakeRuntime, ...inventory: Bag) => {
  runtime.snapshot = { ...runtime.snapshot, inventory: inventory.map((stack) => ({ name: stack.name, count: stack.count, ...(stack.families !== undefined && { families: [...stack.families] }) })) };
};
const signLines = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "place_sign").map((call) => (call.input.lines as string[])[0]);
/** The boxes protected so far: one more would be a second house. */
const boxes = (runtime: FakeRuntime) => runtime.areas.length;

/** A small home built for newcomer from 26 dirt and what else the bag holds, then 26 dirt carried again. */
async function builtForNewcomer(...extra: Bag) {
  const runtime = site([DIRT, ...extra]);
  runtime.placesSigns();
  const wired = agent(runtime);
  const built = await runStep(FOR, wired.context);
  assert.equal(built.status, "done", detailOf(built));
  give(runtime, DIRT);
  return { runtime, ...wired, first: detailOf(built) };
}

/** The record of the house for another, newest note of its door. */
const theirRecord = (places: readonly { readonly own?: boolean; readonly house?: { readonly owner?: string; readonly hung?: boolean; readonly claim?: unknown } | undefined }[]) =>
  places.findLast((place) => place.house?.owner === "newcomer");

/** Nothing of the house for another is the bot's own: no home, no own house, no home plot. */
function assertNotTheBots(runtime: FakeRuntime, context: SkillContext) {
  assert.equal(context.home!(), null, "never its home");
  assert.deepEqual(context.ownHouses!(), [], "never an own house");
  assert.deepEqual(runtime.plotRequests, [], "no home plot");
}

// Village game nJ1, 2026-12-29: the step the result named was refused as overlapping "your small europe home", seven times.
test("a small home for another is finished by the steps its results name: build, fetch the door, build, fetch the sign, build: one house", async () => {
  const { runtime, context, memory, first } = await builtForNewcomer();
  const held = boxes(runtime);
  assert.ok(first.endsWith(`; it has no door yet: fetch a door, then ${AGAIN} again`), first);
  give(runtime, DIRT, DOOR_ITEM);
  const hung = await runStep(repeatedStep(first), fresh(context));
  assert.equal(hung.status, "done", detailOf(hung));
  assert.equal(detailOf(hung), `${THEIRS} now has its door; it has no sign yet: fetch a sign, then ${AGAIN} again`);
  assert.equal(runtime.world.get("0,64,2"), "oak_door");
  give(runtime, DIRT, SIGN);
  const signed = await runStep(repeatedStep(detailOf(hung)), fresh(context));
  assert.equal(signed.status, "done", detailOf(signed));
  assert.match(detailOf(signed), new RegExp(`^${THEIRS}: nothing was built; claim sign placed: newcomer; .*; the build is complete: nothing of it is left to build$`, "u"));
  assert.deepEqual(signLines(runtime), ["newcomer"]);
  assert.equal(theirRecord(memory.places)?.house?.hung, true);
  assert.ok(theirRecord(memory.places)?.house?.claim !== undefined, "the record keeps the claim");
  assert.equal(memory.places.filter((place) => place.house !== undefined).length, 1, "one note of the house: an older one takes no place in the list");
  const [stands, carried] = [[...runtime.world], structuredClone(runtime.snapshot.inventory)];
  const again = await runStep(AT, fresh(context));
  assert.deepEqual([again.status, detailOf(again)], ["done", FINISHED]);
  assert.deepEqual([[...runtime.world], runtime.snapshot.inventory], [stands, carried], "nothing was placed or spent");
  assert.equal(boxes(runtime), held, "one house: no second box protected");
  assertNotTheBots(runtime, context);
});

test("the missing door, sign or both are added at its door, whether the step names the player, no one, the asker or says own", async () => {
  const cases: readonly { readonly name: string; readonly has: Bag; readonly gets: Bag; readonly step: unknown; readonly requester?: string; readonly far?: true }[] = [
    { name: "far from it, the house not loaded: the bot walks back first", has: [], gets: [DOOR_ITEM, SIGN], step: AT, far: true },
    { name: "door missing, for named", has: [], gets: [DOOR_ITEM], step: { ...AT, for: "newcomer" } },
    { name: "the name in another letter case", has: [], gets: [DOOR_ITEM], step: { ...AT, for: "Newcomer" } },
    { name: "sign missing", has: [DOOR_ITEM], gets: [SIGN], step: AT },
    { name: "both missing", has: [], gets: [DOOR_ITEM, SIGN], step: AT },
    { name: "own true: the record wins", has: [], gets: [DOOR_ITEM, SIGN], step: { ...AT, own: true } },
    { name: "another player's order with no for", has: [], gets: [DOOR_ITEM, SIGN], step: AT, requester: "Tom" },
  ];
  for (const { name, has, gets, step, requester, far } of cases) {
    const { runtime, context, memory } = await builtForNewcomer(...has);
    const held = boxes(runtime);
    if (far) {
      unloadedWhenFar(runtime);
      farAway(runtime);
    }
    give(runtime, DIRT, ...gets);
    const done = await runStep(stepSchema.parse(step), fresh(context, { ...(requester !== undefined && { requester }) }));
    assert.equal(done.status, "done", `${name}: ${detailOf(done)}`);
    assert.equal(runtime.submitted.some((call) => call.tool === "navigate"), far === true, `${name}: walked`);
    assert.ok(detailOf(done).startsWith(THEIRS), `${name}: ${detailOf(done)}`);
    assert.equal(theirRecord(memory.places)?.house?.hung, true, name);
    assert.deepEqual(signLines(runtime), [...has, ...gets].includes(SIGN) ? ["newcomer"] : [], name);
    assert.equal(boxes(runtime), held, `${name}: no second house`);
    assertNotTheBots(runtime, context);
  }
});

// A small home built for another before the roof covered its door (plan 2027-01-01-small-home-door-roof Task 1): as the bot's own.
test("a home for another built before the cell over its door: its door hangs with no block; a spare block fills the cell and, once the door hung before, is what is told", async () => {
  using _covered = coveredStarter();
  for (const { name, has, gets, told, over } of [
    { name: "door, no block", has: [], gets: [DOOR_ITEM], told: `${THEIRS} now has its door`, over: "air" },
    { name: "door and a block", has: [], gets: [DOOR_ITEM, { name: "dirt", count: 1 }], told: `${THEIRS} now has its door`, over: "dirt" },
    { name: "door hung before, a block", has: [DOOR_ITEM], gets: [{ name: "dirt", count: 1 }], told: `${THEIRS}: the roof over its door is closed now`, over: "dirt" },
  ]) {
    const runtime = site([{ name: "dirt", count: 26 }, ...has]);
    runtime.placesSigns();
    const { context } = agent(runtime);
    assert.equal((await runStep(FOR, context)).status, "done");
    runtime.world.set("0,66,2", "air");
    give(runtime, ...gets);
    const done = await runStep(AT, fresh(context));
    assert.equal(detailOf(done), `${told}; it has no sign yet: fetch a sign, then ${AGAIN} again`, name);
    assert.equal(done.status, "done", name);
    assert.equal(runtime.world.get("0,66,2"), over, name);
    assertNotTheBots(runtime, context);
  }
});

test("another player's name, or another template once it stands complete, is refused as overlapping, with nothing built", async () => {
  const cases = [
    { name: "another name, unfinished", has: [], step: { ...AT, for: "Tom" } },
    { name: "another name, complete", has: [DOOR_ITEM, SIGN], step: { ...AT, for: "Tom" } },
    { name: "another small home, complete", has: [DOOR_ITEM, SIGN], step: { ...AT, template: "small-home-africa", for: "newcomer" } },
  ];
  for (const { name, has, step } of cases) {
    const { runtime, context } = await builtForNewcomer(...has);
    give(runtime, DIRT, DOOR_ITEM, SIGN);
    const sent = builds(runtime).length;
    assert.match(failed(await runStep(stepSchema.parse(step), fresh(context))), /overlaps .*build there with those coordinates/u, name);
    assert.equal(builds(runtime).length, sent, name);
  }
});

test("after a restart the home for another is still finished, and then said to be finished", async () => {
  const { runtime } = await builtForNewcomer();
  const next = agent(runtime);
  await next.memory.recallMemory();
  give(runtime, DIRT, DOOR_ITEM, SIGN);
  const done = await runStep(AT, next.context);
  assert.equal(done.status, "done", detailOf(done));
  const later = agent(runtime);
  await later.memory.recallMemory();
  const again = await runStep(AT, later.context);
  assert.deepEqual([again.status, detailOf(again)], ["done", FINISHED]);
  assertNotTheBots(runtime, later.context);
});

/** Aborts `controller` at the next call of `tool`; the runtime answers as before. */
function abortAt(runtime: FakeRuntime, tool: string, controller: AbortController) {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (name, input) => {
    if (name === tool) controller.abort();
    return submit(name, input);
  };
  return () => { runtime.submit = submit; };
}

test("a door step cut by a refused cell or a cancel keeps the house, and the next step finishes it", async () => {
  for (const cut of ["refused", "cancelled"] as const) {
    const { runtime, context } = await builtForNewcomer();
    give(runtime, DIRT, DOOR_ITEM, SIGN);
    const held = boxes(runtime);
    let next = AT;
    if (cut === "refused") {
      refusePart(runtime, 1);
      const refused = failed(await runStep(AT, fresh(context)));
      assert.ok(refused.endsWith(`; ${AGAIN.replace(`"z":2`, `"z":2,"facing":"north"`)} resumes it`), refused);
      next = repeatedStep(refused);
    } else {
      const controller = new AbortController();
      const restore = abortAt(runtime, "build_structure", controller);
      assert.equal((await runStep(AT, { ...context, signal: controller.signal })).status, "stopped");
      restore();
    }
    const done = await runStep(next, fresh(context));
    assert.equal(done.status, "done", `${cut}: ${detailOf(done)}`);
    assert.equal(boxes(runtime), held, `${cut}: no second house`);
  }
});

// Two homes 6 blocks apart, as the game's refusal placed them: the half-built one must not take the other's door.
test("a step at the door of the home on record goes on with that one, not with a home left unfinished beside it", async () => {
  const { runtime, context } = await builtForNewcomer();
  const note = { kind: "small europe home", template: "small-home-europe", site: { door: { x: 0, y: 64, z: 8 }, facing: "north" as const }, owner: "newcomer", dimension: "minecraft:overworld", part: 1 };
  context.building!.unfinished = note;
  give(runtime, DIRT, DOOR_ITEM, SIGN);
  const done = await runStep(AT, fresh(context));
  assert.equal(done.status, "done", detailOf(done));
  assert.ok(detailOf(done).startsWith(`${THEIRS} now has its door`), detailOf(done));
  assert.deepEqual(context.building!.unfinished, note, "the other stays noted");
});

/** A medieval small house built for `owner`, or the bot's own, signed when a sign is carried, and the bag filled again. */
async function builtStaged(owner: string | undefined, ...extra: Bag) {
  const runtime = builder();
  runtime.placesBuiltBlocks();
  runtime.placesSigns();
  give(runtime, ...runtime.snapshot.inventory, ...extra);
  const wired = agent(runtime);
  const step = owner === undefined ? NORMAL : { skill: "build" as const, structure: "house" as const, template: "medieval-small", for: owner };
  const built = await runStep(step, wired.context);
  assert.equal(built.status, "done", detailOf(built));
  refill(runtime);
  return { runtime, ...wired };
}

const STAGED_AT = stepSchema.parse({ skill: "build", template: "medieval-small", x: 0, y: 64, z: 2 });
/** A cell of that house's walls, as planned at the door and facing of the build. */
const wallCell = () => {
  const cell = planTemplate(templateFor("medieval-small")!, { door: DOOR, facing: "north" }).cells.find((planned) => planned.role === "wall")!;
  return `${cell.x},${cell.y},${cell.z}`;
};

test("a staged house that stands complete says so, its own or another's, near or far, with nothing built", async () => {
  for (const [owner, words] of [["steve", "the small medieval house for steve"], [undefined, "your small medieval house"]] as const) {
    for (const far of [false, true]) {
      const { runtime, context } = await builtStaged(owner, SIGN);
      if (far) {
        unloadedWhenFar(runtime);
        farAway(runtime);
      }
      const sent = builds(runtime).length;
      const again = await runStep(STAGED_AT, fresh(context));
      assert.deepEqual([again.status, detailOf(again)], ["done", `${words} at x=0 y=64 z=2 is already finished: nothing was built`], `${words}, far ${far}`);
      assert.equal(builds(runtime).length, sent, words);
      assert.equal(context.building!.unfinished, null, words);
    }
  }
});

test("a staged house that does not stand whole, another template or another player at its door: refused as today", async () => {
  const cases = [
    { name: "a wall block gone", owner: "steve", step: STAGED_AT, broken: true },
    { name: "another template", owner: "steve", step: stepSchema.parse({ skill: "build", template: "small-home-europe", x: 0, y: 64, z: 2 }), broken: false },
    { name: "another player", owner: "steve", step: stepSchema.parse({ ...STAGED_AT, for: "Tom" }), broken: false },
    { name: "a player named for a house of the bot's own", owner: undefined, step: stepSchema.parse({ ...STAGED_AT, for: "Tom" }), broken: false },
  ];
  for (const { name, owner, step, broken } of cases) {
    const { runtime, context } = await builtStaged(owner, SIGN);
    if (broken) runtime.world.set(wallCell(), "air");
    const sent = builds(runtime).length;
    assert.match(failed(await runStep(step, fresh(context))), /overlaps /u, name);
    assert.equal(builds(runtime).length, sent, name);
  }
});

// Task review 2026-12-29: an unsigned house was called finished, so no newcomer could ever take it.
test("a staged house with no claim sign yet is not called finished: the step it names writes the sign", async () => {
  for (const [owner, words, whose] of [["steve", "the small medieval house for steve", `"for":"steve"`], [undefined, "your small medieval house", `"own":true`]] as const) {
    const { runtime, context, memory } = await builtStaged(owner);
    const step = `{"skill":"build","template":"medieval-small","x":0,"y":64,"z":2,${whose}}`;
    const unsigned = await runStep(STAGED_AT, fresh(context));
    assert.equal(unsigned.status, "done", detailOf(unsigned));
    assert.ok(detailOf(unsigned).startsWith(`${words} at x=0 y=64 z=2: nothing was built; no claim sign yet: no_sign; `), detailOf(unsigned));
    assert.ok(detailOf(unsigned).endsWith(` Then ${step} again.`), detailOf(unsigned));
    // Far off with the house's chunks still loaded: a sign is written from beside the house, so the bot walks back.
    farAway(runtime, [...runtime.snapshot.inventory, { ...SIGN, families: ["sign"] }]);
    const signed = await runStep(repeatedStep(detailOf(unsigned)), fresh(context));
    assert.match(detailOf(signed), new RegExp(`^${words} at x=0 y=64 z=2: nothing was built; claim sign placed: ${owner ?? "Ayla"}; .*; the build is complete`, "u"));
    assert.deepEqual(signLines(runtime), [owner ?? "Ayla"]);
    assert.ok(memory.places.findLast((place) => place.house !== undefined)?.house?.claim !== undefined, "the record keeps the claim");
    if (owner === undefined) assert.ok(context.home!()?.house.claim !== undefined, "so does the home's");
    const again = await runStep(STAGED_AT, fresh(context));
    assert.equal(detailOf(again), `${words} at x=0 y=64 z=2 is already finished: nothing was built`);
  }
});

test("a far staged house seen no further (cancel, no way, no read, a cell gone): nothing built, and no other site unless it does not stand", async () => {
  const step = `{"skill":"build","template":"medieval-small","x":0,"y":64,"z":2,"for":"steve"}`;
  for (const cut of ["cancelled", "no way", "no read", "a cell gone"] as const) {
    const { runtime, context } = await builtStaged("steve", SIGN);
    unloadedWhenFar(runtime);
    farAway(runtime);
    const controller = new AbortController();
    const read = runtime.blocksIn.bind(runtime);
    let restore = () => { runtime.blocksIn = read; };
    if (cut === "cancelled") restore = abortAt(runtime, "navigate", controller);
    if (cut === "no way") runtime.failNext.navigate = { error: "[NO_PATH] no way there" };
    if (cut === "no read") runtime.blocksIn = async () => { throw new Error("[SIM] read failed"); };
    if (cut === "a cell gone") runtime.world.set(wallCell(), "air");
    const sent = builds(runtime).length;
    const result = await runStep(STAGED_AT, { ...context, signal: controller.signal });
    assert.equal(builds(runtime).length, sent, cut);
    if (cut === "cancelled") assert.equal(result.status, "stopped", cut);
    if (cut === "no way") {
      assert.match(failed(result), /^could not reach the site of a small medieval house at x=0 y=64 z=2: /u, cut);
      assert.ok(failed(result).endsWith(`; ${step} tries again`), failed(result));
    }
    if (cut === "no read") assert.equal(failed(result), `the blocks of the site of a small medieval house at x=0 y=64 z=2 could not all be read: ${step} tries again`, cut);
    if (cut === "a cell gone") {
      assert.match(failed(result), /overlaps /u, cut);
      continue;
    }
    restore();
    assert.equal(detailOf(await runStep(STAGED_AT, fresh(context))), "the small medieval house for steve at x=0 y=64 z=2 is already finished: nothing was built", `${cut}: the step again`);
  }
});
