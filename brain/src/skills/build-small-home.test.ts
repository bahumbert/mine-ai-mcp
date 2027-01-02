// The first build of a small home (spec 2026-12-24-small-homes D1, D2 step 1): filled from any full blocks carried, its door and sign only when carried.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { planTemplate } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import { BodyDown } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import type { FakeRuntime } from "../testing.ts";
import { UNKNOWN_BOX_KIND } from "../testing-block-facts.ts";
import { builds, farAway, refusedBuild, unloadedWhenFar } from "./skill-fixtures.test.ts";
import { agent, AT_DOOR, builtHome, DOOR, failed, GROUND_UNDER_DOOR, NORMAL, OFFER, partlyBuilt, refusePart, site, STEP } from "./small-home-fixtures.test.ts";
import { abortAtBuild, detailOf, fresh, noted } from "./unfinished-note-fixtures.test.ts";

/** Every block cell the builder was asked to place, air left out. */
const placed = (runtime: FakeRuntime) => builds(runtime).flatMap((call) => call.blocks).filter((cell) => cell.block_name !== "air");
/** The step a shortage of a new home of the bot's own ends with. */
const REPEAT = `{"skill":"build","template":"small-home-europe","x":0,"y":64,"z":2,"own":true}`;
/** {@link REPEAT} as a pattern, and the end of a home's result that still lacks its door. */
const REPEAT_PATTERN = REPEAT.replace(/[{}]/gu, "\\$&");
const NO_DOOR_YET = `it has no door yet: fetch a door, then ${REPEAT_PATTERN} again$`;
const lack = (short: number, carried: number, step = REPEAT) => `missing ${short} full ${short === 1 ? "block" : "blocks"} of any kind for the small home (you carry ${carried}): fetch ${short} more (soil or stone), then ${step} again`;
const doorCells = (runtime: FakeRuntime) => placed(runtime).filter((cell) => cell.block_name.endsWith("_door"));
const carriedCount = (runtime: FakeRuntime) => runtime.snapshot.inventory.reduce((sum, stack) => sum + stack.count, 0);
const carriedDirt = (runtime: FakeRuntime) => runtime.snapshot.inventory.find((stack) => stack.name === "dirt")?.count ?? 0;
/** What the levelling of a site with a rise digs it with. */
const SHOVEL = { name: "wooden_shovel", count: 1 } as const;

test("31 mixed blocks and grass ground: done with a mix, no door, a starter home record with a temporary wall, and the recall keeps it", async () => {
  const runtime = site([{ name: "dirt", count: 14 }, { name: "cobblestone", count: 9 }, { name: "netherrack", count: 8 }]);
  const { context } = agent(runtime);
  const result = await runStep(STEP, context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(detailOf(result), `built a small europe home, door at x=0 y=64 z=2 facing north; it has no door yet: fetch a door, then ${REPEAT} again`);
  // The ground under the door is the test's own block: the mix is read above it.
  const mix = new Set(placed(runtime).filter((cell) => cell.y >= 64).map((cell) => cell.block_name));
  assert.ok(mix.size >= 2, `a mix of blocks was placed: ${[...mix].join(", ")}`);
  assert.deepEqual(doorCells(runtime), [], "no door cell without a carried door");
  const home = context.home!();
  assert.deepEqual(home?.house.door, DOOR);
  assert.equal(home?.house.starter, true);
  assert.equal(home?.house.hung, undefined, "no door hangs");
  assert.ok(home?.house.materials.wall !== undefined, "the wall is temporary");
  assert.equal(runtime.world.get(GROUND_UNDER_DOOR), "grass_block", "the ground under the door stays as it stands");
  assert.equal(carriedCount(runtime), 31 - 26, "26 carried blocks, none for the ground under the door");
  assert.equal(runtime.plotRequests[0]?.small, true);
  const recalled = agent(runtime);
  await recalled.memory.recallMemory();
  assert.equal(recalled.memory.home?.house.starter, true, "the note keeps the starter mark");
});

test("a carried door hangs (hung record, its wood remembered); the build is told complete only once a sign of her own is placed", async () => {
  const sign = { name: "oak_sign", count: 1, families: ["sign"] };
  const open = new RegExp(`^built a small europe home, door at x=0 y=64 z=2 facing north; it has no sign yet: fetch a sign, then ${REPEAT_PATTERN} again$`, "u");
  for (const { name, door, extra, owed, signs, detail, whole, refused } of [
    { name: "no sign: the words of a finished build wait for it", door: "birch_door", extra: [], owed: [], signs: 0, detail: open },
    { name: "a carried sign", door: "oak_door", extra: [sign], owed: [], signs: 1, detail: /; claim sign placed: Ayla; .*; the build is complete: nothing of it is left to build$/u, whole: true },
    { name: "a sign a trade owes stays in the bag", door: "oak_door", extra: [sign], owed: [{ item: "oak_sign", count: 1, partner: "Tom", tradeId: "t1" }], signs: 0, detail: open },
    // How often a refused sign is tried is the claim's own business (claim-sign.test.ts).
    { name: "a carried sign the game refuses: its claim is still to write", door: "oak_door", extra: [sign], owed: [], signs: undefined, detail: /; no claim sign yet: /u, refused: "[PLACE_SIGN_NO_SUPPORT] Choose a supported cell." },
  ]) {
    const runtime = site([{ name: "dirt", count: 26 }, { name: door, count: 1 }, ...extra]);
    if (refused !== undefined) runtime.failures.place_sign = refused;
    const { context } = agent(runtime, { owed: () => owed });
    const result = await runStep(STEP, context);
    assert.match(detailOf(result), detail, name);
    assert.equal(wholeOfDone(result), whole, name);
    if (signs !== undefined) assert.equal(runtime.submitted.filter((call) => call.tool === "place_sign").length, signs, name);
    assert.equal(doorCells(runtime).at(-1)?.block_name, door, name);
    // The site faces north: the door faces into the home, whatever its wood.
    assert.ok(doorCells(runtime).every((cell) => cell.facing === "south"), `${name}: ${JSON.stringify(doorCells(runtime))}`);
    const recalled = agent(runtime);
    await recalled.memory.recallMemory();
    for (const house of [context.home!()?.house, recalled.memory.home?.house]) assert.deepEqual([house?.hung, house?.materials.door], [true, door === "oak_door" ? undefined : door], name);
  }
});

test("a home with a carried door places the two walls beside it in the call before the door's, and only the block under the door goes in both", async () => {
  const runtime = site([{ name: "dirt", count: 26 }, { name: "oak_door", count: 1 }]);
  const result = await runStep(STEP, agent(runtime).context);
  assert.equal(result.status, "done", detailOf(result));
  const spot = (cell: { x: number; y: number; z: number }) => `${cell.x},${cell.y},${cell.z}`;
  const calls = builds(runtime).map((build) => build.blocks.map(spot));
  assert.deepEqual(calls[0], ["0,63,2"], "the floor's call: the block under the door, nothing at the door's level");
  assert.deepEqual([...calls[1]!].sort(), ["-1,64,2", "1,64,2"], "then the walls beside the door");
  assert.deepEqual([...calls[2]!].sort(), ["0,63,2", "0,64,2"], "then the door on its block");
  // The final check sends every part again, from the floor's: the parts before it hold each other cell once.
  const parts = calls.slice(0, calls.findIndex((call, index) => index > 1 && call.includes("0,63,2") && !call.includes("0,64,2"))).flat();
  assert.deepEqual(parts.filter((cell, index) => parts.indexOf(cell) !== index), ["0,63,2"]);
});

test("a home with no door keeps the walls beside its doorway in their own layer", async () => {
  const runtime = site([{ name: "dirt", count: 26 }]);
  const result = await runStep(STEP, agent(runtime).context);
  assert.equal(result.status, "done", detailOf(result));
  const withGround = builds(runtime).filter((build) => build.blocks.some((cell) => cell.y < 64));
  assert.ok(withGround.length > 0, "precondition: a call holds the ground under the doorway");
  assert.ok(withGround.every((build) => build.blocks.every((cell) => cell.block_name === "air" || cell.y < 64)), "no block at the door's level goes with the ground");
});

test("a door standing from an earlier part is kept with none carried, and the record has it hung", async () => {
  const { runtime, context } = await partlyBuilt();
  runtime.world.set("0,64,2", "oak_door");
  const before = builds(runtime).length;
  const done = await runStep(STEP, fresh(context));
  assert.equal(done.status, "done", detailOf(done));
  const atDoor = builds(runtime).slice(before).flatMap((call) => call.blocks).filter((cell) => cell.x === 0 && cell.y === 64 && cell.z === 2);
  assert.ok(atDoor.every((cell) => cell.block_name !== "air"), "the standing door is not dug out");
  assert.equal(context.home!()?.house.hung, true);
});

test("26 dirt and a two-high rise in the box: 26 are needed, and the hill cells are not counted as walls", async () => {
  const hill = (runtime: FakeRuntime) => {
    for (let x = -2; x <= 2; x += 1) for (const y of [64, 65]) for (let z = 4; z <= 5; z += 1) runtime.world.set(`${x},${y},${z}`, "dirt");
  };
  const short = site([{ name: "dirt", count: 25 }, SHOVEL]);
  hill(short);
  const refused = await runStep(STEP, agent(short).context);
  assert.equal(detailOf(refused), lack(1, 25));
  // After `ignore_claims` the repeat keeps the flag, or the claim refuses the step it was given.
  const claimed = site([{ name: "dirt", count: 20 }]);
  const claims = [{ owner: "Bob", kind: "structure" as const, pending: false, dimension: "minecraft:overworld", min: { x: -3, y: 62, z: 1 }, max: { x: 3, y: 70, z: 7 }, sign: { x: 5, y: 64, z: 5 }, lines: ["Bob", "", "", ""] as [string, string, string, string] }];
  const withFlag = `{"skill":"build","template":"small-home-europe","x":0,"y":64,"z":2,"own":true,"ignore_claims":true}`;
  const under = detailOf(await runStep({ ...STEP, ignore_claims: true }, agent(claimed, { claims }).context));
  assert.equal(under, lack(6, 20, withFlag));
  claimed.addItem("dirt", 6);
  const repeated = await runStep(stepSchema.parse(JSON.parse(withFlag)), agent(claimed, { claims }).context);
  assert.equal(repeated.status, "done", detailOf(repeated));
  const enough = site([{ name: "dirt", count: 26 }, SHOVEL]);
  hill(enough);
  const done = await runStep(STEP, agent(enough).context);
  assert.equal(done.status, "done", detailOf(done));
});

test("too few blocks: the missing words, nothing protected and no note; station and storage items and owed blocks are not counted", async () => {
  const cases = [
    { name: "18 blocks", inventory: [{ name: "dirt", count: 18 }], owed: [] },
    { name: "a crafting table is a station, not a block to use", inventory: [{ name: "dirt", count: 18 }, { name: "crafting_table", count: 10 }], owed: [] },
    { name: "barrels are storage, not blocks to use", inventory: [{ name: "dirt", count: 18 }, { name: "barrel", count: 10 }], owed: [] },
    { name: "blocks a trade owes are left out", inventory: [{ name: "dirt", count: 23 }], owed: [{ item: "dirt", count: 5, partner: "Tom", tradeId: "t1" }] },
  ];
  for (const { name, inventory, owed } of cases) {
    const runtime = site(inventory);
    const { context } = agent(runtime, { owed: () => owed });
    const result = await runStep(STEP, context);
    assert.equal(result.status, "failed", name);
    assert.equal(detailOf(result), lack(8, 18), name);
    assert.deepEqual(runtime.plotRequests, [], name);
    assert.ok(!runtime.submitted.some((call) => call.tool === "protect_region" || call.tool === "build_structure"), name);
    assert.equal(context.building!.unfinished, null, name);
  }
});

test("sand under the door cannot be kept: the ground takes a carried block too, and the refusal's step builds once it is fetched", async () => {
  const lacking = site([{ name: "dirt", count: 26 }], "sand");
  const { context: asker } = agent(lacking);
  const short = await runStep(STEP, asker);
  assert.equal(detailOf(short), lack(1, 26));
  lacking.addItem("dirt", 1);
  const named = /then (\{.*\}) again$/u.exec(detailOf(short))?.[1];
  assert.ok(named !== undefined, detailOf(short));
  const repeated = await runStep(stepSchema.parse(JSON.parse(named)), fresh(asker));
  assert.equal(repeated.status, "done", detailOf(repeated));
  const runtime = site([{ name: "dirt", count: 27 }], "sand");
  const { context } = agent(runtime);
  const done = await runStep(STEP, context);
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(runtime.world.get(GROUND_UNDER_DOOR), "dirt");
  assert.equal(carriedCount(runtime), 0);
  assert.equal(context.home!()?.house.materials.floor, undefined, "the floor is not a temporary part");
});

test("a ground read that fails budgets a block for the ground; a body that is down is thrown on", async () => {
  const failing = (error: Error) => {
    const runtime = site([{ name: "dirt", count: 26 }]);
    const read = runtime.blocksIn.bind(runtime);
    runtime.blocksIn = async (min, max) => {
      if (`${min.x},${min.y},${min.z}` === GROUND_UNDER_DOOR) throw error;
      return read(min, max);
    };
    return runtime;
  };
  assert.equal(detailOf(await runStep(STEP, agent(failing(new Error("[SIM] read failed"))).context)), lack(1, 26));
  await assert.rejects(async () => runStep(STEP, agent(failing(new BodyDown(null, new Error("[RUNTIME_UNRESPONSIVE] gone")))).context), BodyDown);
});

test("a part refused mid-build: the same step again bills only the empty cells", async () => {
  const runtime = site([{ name: "dirt", count: 26 }]);
  // The parts: the ground under the door, the walls' two layers, the roof, the doorway; the second wall layer is refused.
  refusePart(runtime, 3);
  const { context } = agent(runtime);
  const stopped = await runStep(STEP, context);
  assert.equal(stopped.status, "failed", detailOf(stopped));
  assert.ok(carriedCount(runtime) > 0 && carriedCount(runtime) < 26, `parts stand and blocks are left: ${carriedCount(runtime)}`);
  assert.equal(context.building!.unfinished?.template, "small-home-europe");
  const done = await runStep(STEP, fresh(context));
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(carriedCount(runtime), 0);
});

test("cancelled while the home is planned: stopped, nothing protected, built or noted", async () => {
  const runtime = site([{ name: "dirt", count: 26 }]);
  const controller = new AbortController();
  const families = runtime.itemFamily.bind(runtime);
  runtime.itemFamily = (family) => {
    controller.abort();
    return families(family);
  };
  const { context } = agent(runtime, { signal: controller.signal });
  assert.equal((await runStep(STEP, context)).status, "stopped");
  assert.deepEqual(runtime.plotRequests, []);
  assert.equal(runtime.submitted.length, 0);
  assert.equal(context.building!.unfinished, null);
});

test("cancelled during the build: stopped, the note kept, and the next call finishes the home", async () => {
  const runtime = site([{ name: "dirt", count: 26 }]);
  const controller = new AbortController();
  abortAtBuild(runtime, controller, 2);
  const { context } = agent(runtime, { signal: controller.signal });
  assert.equal((await runStep(STEP, context)).status, "stopped");
  assert.equal(context.building!.unfinished?.template, "small-home-europe");
  const done = await runStep(STEP, fresh(context));
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(context.building!.unfinished, null);
});

test("cancelled while the site is levelled: the resume does not take the standing terrain for walls", async () => {
  const runtime = site([{ name: "dirt", count: 26 }, SHOVEL]);
  for (let x = -2; x <= 2; x += 1) for (let z = 4; z <= 5; z += 1) runtime.world.set(`${x},64,${z}`, "dirt");
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input) => {
    // The first build call digs the rise: cancelled before it digs anything.
    if (tool === "build_structure" && !controller.signal.aborted) {
      controller.abort();
      runtime.failNext.build_structure = { error: "[CANCELLED] stopped before digging" };
    }
    return submit(tool, input);
  };
  const { context } = agent(runtime, { signal: controller.signal });
  assert.equal((await runStep(STEP, context)).status, "stopped");
  assert.equal(context.building!.unfinished?.prepared, false, "stopped before the site was ready");
  assert.equal(runtime.world.get("2,64,4"), "dirt", "the rise still stands");
  // Three dirt short: the five wall cells the rise stands in are not counted as walls, so the count says so before any digging.
  runtime.addItem("dirt", -3);
  // A resumed home has its record: the step to repeat carries its place alone.
  assert.equal(detailOf(await runStep(STEP, fresh(context))), lack(3, 23, `{"skill":"build","template":"small-home-europe","x":0,"y":64,"z":2}`));
  runtime.addItem("dirt", 3);
  const done = await runStep(STEP, fresh(context));
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(carriedDirt(runtime), 0, "every one of the 26 cells took a carried block");
});

test("an unfinished normal house on record and no own house: the small home is built, and the old note stays", async () => {
  const runtime = site([{ name: "dirt", count: 26 }]);
  const { context } = agent(runtime);
  const before = noted(40);
  context.building!.unfinished = before;
  const seen: unknown[] = [];
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input) => {
    if (tool === "build_structure") seen.push(context.building!.unfinished?.previous);
    return submit(tool, input);
  };
  const done = await runStep(STEP, context);
  assert.equal(done.status, "done", detailOf(done));
  assert.deepEqual(seen.at(-1), before, "the old note is the previous of the home's note while it is built");
  assert.deepEqual(context.building!.unfinished, before, "and it is back once the home stands");
});

/** The world cells above the ground that hold `block`. */
const standing = (runtime: FakeRuntime, block: string) => [...runtime.world].filter(([cell, name]) => name === block && Number(cell.split(",")[1]) >= 64).map(([cell]) => cell);
const protectsOrBuilds = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "protect_region" || call.tool === "build_structure");
test("a resume sent from too far to read the home walks there first: what stands is kept and only the rest is billed", async () => {
  for (const other of [null, { name: "cobblestone", count: 40 }]) {
    const { runtime, context } = await partlyBuilt();
    const walls = standing(runtime, "dirt");
    // What still has to be placed: the 26 cells but those standing (the ground under the door is kept).
    const lacking = carriedDirt(runtime);
    assert.ok(walls.length > 0 && lacking === 26 - walls.length, `${walls.length} stand, ${lacking} are carried`);
    unloadedWhenFar(runtime);
    farAway(runtime, other === null ? runtime.snapshot.inventory : [other]);
    const done = await runStep(AT_DOOR, fresh(context));
    assert.equal(done.status, "done", detailOf(done));
    for (const cell of walls) assert.equal(runtime.world.get(cell), "dirt", `the standing wall at ${cell} stays`);
    assert.equal(carriedCount(runtime), other === null ? 0 : other.count - lacking);
  }
});

test("a new site too far to read is walked to before it is planned, and its ground is kept", async () => {
  const runtime = site([{ name: "dirt", count: 26 }]);
  unloadedWhenFar(runtime);
  farAway(runtime);
  const done = await runStep(AT_DOOR, agent(runtime).context);
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(runtime.world.get(GROUND_UNDER_DOOR), "grass_block");
});

test("a home whose cells cannot be read is not planned: the step to repeat is named and nothing is protected or built", async () => {
  const unreadable = /^the blocks of the site of a small europe home at x=0 y=64 z=2 could not all be read: \{"skill":"build",.*"x":0,"y":64,"z":2.*\} tries again$/u;
  const unloaded = site([{ name: "dirt", count: 26 }]);
  unloaded.blocksIn = async (min) => ({ blocks: new Map([[`${min.x},${min.y},${min.z}`, "unloaded"]]), kinds: { unloaded: UNKNOWN_BOX_KIND } });
  assert.match(failed(await runStep(AT_DOOR, agent(unloaded).context)), unreadable);
  assert.deepEqual(protectsOrBuilds(unloaded), []);
  // A resume whose read fails: the standing walls are never taken for empty, so nothing of them is dug.
  const { runtime, context } = await partlyBuilt();
  runtime.blocksIn = async () => { throw new Error("[SIM] read failed"); };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 40 }] };
  const sent = protectsOrBuilds(runtime).length;
  assert.match(failed(await runStep(AT_DOOR, fresh(context))), unreadable);
  assert.equal(protectsOrBuilds(runtime).length, sent);
});

test("the walk to a home too far to read: one that fails names the step to repeat, one cancelled is stopped", async () => {
  const far = () => {
    const runtime = site([{ name: "dirt", count: 26 }]);
    unloadedWhenFar(runtime);
    farAway(runtime);
    return runtime;
  };
  const stuck = far();
  stuck.failNext.navigate = { error: "[TIMEOUT] the walk did not arrive" };
  assert.match(failed(await runStep(AT_DOOR, agent(stuck).context)), /^could not reach the site of a small europe home at x=0 y=64 z=2: .*\[TIMEOUT\].*; \{"skill":"build",.*\} tries again$/u);
  assert.deepEqual(protectsOrBuilds(stuck), []);
  const cancelled = far();
  const controller = new AbortController();
  const submit = cancelled.submit.bind(cancelled);
  cancelled.submit = (tool, input) => {
    if (tool === "navigate") controller.abort();
    return submit(tool, input);
  };
  assert.equal((await runStep(AT_DOOR, agent(cancelled, { signal: controller.signal }).context)).status, "stopped");
  assert.deepEqual(protectsOrBuilds(cancelled), []);
});

test("over its own small home and its plot: the refusals name the house or the clearance, never a swap or an improvement", async () => {
  const { context } = await builtHome();
  // 8 blocks from the first door: clear of the house's box, and 1 short of the 9 two small plots need.
  // A step at the standing home's door (none given, the bot in range) is the standing home's, not a new site (spec D2).
  assert.match(detailOf(await runStep(STEP, context)), /^your small home at x=0 y=64 z=2 now /u);
  const detail = failed(await runStep({ ...STEP, x: 8, y: 64, z: 2 }, context));
  assert.match(detail, /its home plot would overlap your home #\d+: build at least 9 blocks from that door; the nearest site clear of them/u);
  assert.doesNotMatch(detail, /improve/u);
});

// Spec D2 steps 2-3: a later call at the standing home's door hangs its door and sign, sends no air cell, and never
// writes a note or gives the home up.
test("a standing home takes a carried door and sign: one door cell, no air cell, the sign placed, the build complete; the record holds them; again: nothing placed", async () => {
  const { runtime, context } = await builtHome();
  // A bed the player set in the room: its cells are air in the plan, so none is sent.
  runtime.world.set("1,64,3", "white_bed");
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "birch_door", count: 1 }, { name: "oak_sign", count: 1, families: ["sign"] }] };
  runtime.placesSigns();
  const before = builds(runtime).length;
  const done = await runStep(AT_DOOR, context);
  assert.equal(wholeOfDone(done), true, "the sign written ends the home");
  assert.match(detailOf(done), /^your small home at x=0 y=64 z=2 now has its door; claim sign placed: Ayla; .*; the build is complete: nothing of it is left to build$/u);
  const sent = builds(runtime).slice(before).flatMap((call) => call.blocks);
  assert.deepEqual(sent.filter((cell) => cell.block_name === "air"), [], "no air cell is sent");
  assert.equal(sent.filter((cell) => cell.block_name.endsWith("_door")).length, 1, "one door cell");
  assert.equal(runtime.submitted.filter((call) => call.tool === "place_sign").length, 1);
  assert.equal(context.home!()?.house.hung, true);
  assert.equal(context.home!()?.house.materials.door, "birch_door", "the door hung is the record's material");
  assert.ok(context.home!()?.house.claim, "the claim is kept in the record");
  const after = builds(runtime).length;
  const again = await runStep(AT_DOOR, context);
  assert.equal(wholeOfDone(again), true, "already finished");
  assert.match(detailOf(again), /^your small home at x=0 y=64 z=2 is already finished: nothing was built$/u);
  const resent = builds(runtime).slice(after).flatMap((call) => call.blocks);
  assert.ok(resent.every((cell) => runtime.world.get(`${cell.x},${cell.y},${cell.z}`) === cell.block_name), "nothing placed: every cell sent already stands");
  assert.equal(runtime.submitted.filter((call) => call.tool === "place_sign").length, 1);
  assert.equal(context.building?.unfinished ?? null, null, "no unfinished house note");
});

// Spec T9: a hung home whose claim sign is gone, with no sign carried: the repeat places nothing and says the claim is not written.
test("a hung home with its claim sign gone and none carried: the repeat places nothing and says no claim sign is yet written", async () => {
  const { runtime, context } = await builtHome();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "birch_door", count: 1 }, { name: "oak_sign", count: 1, families: ["sign"] }] };
  runtime.placesSigns();
  assert.equal((await runStep(AT_DOOR, context)).status, "done");
  assert.equal(runtime.signs.length, 1, "the claim sign stands");
  runtime.signs = [];
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  const again = await runStep(AT_DOOR, context);
  assert.equal(wholeOfDone(again), undefined, "the claim sign is to be written again");
  assert.match(detailOf(again), /^your small home at x=0 y=64 z=2: nothing was built; no claim sign yet: /u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "place_sign").length, 1, "no sign is placed without one carried");
});

for (const below of ["air", "water"]) {
  test(`a hole under a missing wall of a standing home is filled before the wall, from a carried block: the cell below is ${below}`, async () => {
    const { runtime, context } = await builtHome();
    runtime.world.set("-1,64,2", "air");
    runtime.world.set("-1,63,2", below);
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 2 }] };
    const before = builds(runtime).length;
    const done = await runStep(AT_DOOR, context);
    assert.equal(done.status, "done", detailOf(done));
    const calls = builds(runtime).slice(before).map((build) => build.blocks.filter((cell) => cell.block_name !== "air").map((cell) => `${cell.x},${cell.y},${cell.z}`));
    const ground = calls.findIndex((call) => call.includes("-1,63,2"));
    const wall = calls.findIndex((call) => call.includes("-1,64,2"));
    assert.ok(ground >= 0, "the hole's ground takes a block");
    assert.ok(wall >= 0, "the wall is placed");
    assert.ok(ground < wall, `the ground (call ${ground}) is placed before the wall (call ${wall})`);
    assert.equal(runtime.world.get("-1,63,2"), "dirt", "the ground stands as dirt");
    assert.equal(runtime.world.get("-1,64,2"), "dirt", "the wall stands as dirt");
    assert.equal(carriedCount(runtime), 0, "both blocks come from the 2 carried dirt");
  });
}

test("a hole under a missing wall of a standing home with no block carried: the shortage counts the ground and the wall", async () => {
  const { runtime, context } = await builtHome();
  runtime.world.set("-1,64,2", "air");
  runtime.world.set("-1,63,2", "air");
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  const result = await runStep(AT_DOOR, context);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /^missing 2 full blocks of any kind for the small home \(you carry 0\): fetch 2 more \(soil or stone\), then /u);
});

test("a wall standing over a hole does not need its ground: a carried door hangs and no block is sent under the wall", async () => {
  const { runtime, context } = await builtHome();
  runtime.world.set("-1,63,2", "air");
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 1 }] };
  const before = builds(runtime).length;
  const done = await runStep(AT_DOOR, context);
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(placed(runtime).filter((cell) => cell.block_name.endsWith("_door")).length, 1, "the door hangs");
  assert.equal(context.home!()?.house.hung, true);
  const sent = builds(runtime).slice(before).flatMap((call) => call.blocks);
  assert.equal(sent.filter((cell) => cell.x === -1 && cell.y === 63 && cell.z === 2 && cell.block_name !== "air").length, 0, "no block under the standing wall");
});

const woolCount = (runtime: FakeRuntime) => runtime.snapshot.inventory.find((stack) => stack.name === "white_wool")?.count ?? 0;
const BED_RECIPE = { white_bed: { makes: 1, needs: [{ item: "white_wool", count: 3 }, { item: "oak_planks", count: 3 }] } };

test("a bed needed: the bed recipe's wool is used after the dirt, so the home is built of dirt and the wool stays carried", async () => {
  const runtime = site([{ name: "dirt", count: 26 }, { name: "white_wool", count: 30 }]);
  runtime.snapshot = { ...runtime.snapshot, bedItem: "white_bed" };
  runtime.recipes = BED_RECIPE;
  const { context } = agent(runtime);
  const result = await runStep(STEP, context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(carriedDirt(runtime), 0, "the dirt builds the home");
  assert.equal(woolCount(runtime), 30, "the recipe's wool stays carried");
});

test("a bed respawn point: no bed is needed, so the wool is not held back and the most carried, the wool, is used first", async () => {
  const runtime = site([{ name: "dirt", count: 26 }, { name: "white_wool", count: 30 }]);
  runtime.snapshot = { ...runtime.snapshot, bedItem: "white_bed", respawn:{ kind: "bed", position: { x: 0, y: 64, z: 3 }, distance: 2 } };
  runtime.recipes = BED_RECIPE;
  const { context } = agent(runtime);
  const result = await runStep(STEP, context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(carriedDirt(runtime), 26, "the dirt is not used");
  assert.equal(woolCount(runtime), 4, "26 of the 30 wool build the home");
});

test("a hole under a missing wall, the wall refused after its ground is filled: the next call places the wall and the home is done", async () => {
  const { runtime, context } = await builtHome();
  runtime.world.set("-1,64,2", "air");
  runtime.world.set("-1,63,2", "air");
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 2 }] };
  refusePart(runtime, 2);
  const first = await runStep(AT_DOOR, context);
  assert.equal(first.status, "failed", detailOf(first));
  assert.equal(runtime.world.get("-1,63,2"), "dirt", "the ground stands");
  assert.equal(runtime.world.get("-1,64,2"), "air", "the wall does not stand yet");
  const second = await runStep(AT_DOOR, context);
  assert.equal(second.status, "done", detailOf(second));
  assert.equal(runtime.world.get("-1,64,2"), "dirt", "the wall is placed on the next call");
  assert.equal(carriedCount(runtime), 0);
});

test("a standing home's door call cancelled:stopped with no note and the home kept; refused twice, the next call hangs the door", async () => {
  const { runtime, context } = await builtHome();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 1 }] };
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input) => {
    if (tool === "build_structure") controller.abort();
    return submit(tool, input);
  };
  const submitted = runtime.submitted.length;
  const stopped = await runStep(AT_DOOR, { ...context, signal: controller.signal });
  assert.equal(stopped.status, "stopped");
  assert.equal(context.building?.unfinished ?? null, null, "no note");
  assert.equal(context.home!()?.house.starter, true, "the home is kept");
  assert.deepEqual(runtime.submitted.slice(submitted).filter((call) => /release|unprotect/u.test(call.tool)), [], "the box and the plot are held");
  runtime.submit = submit;
  for (let refusal = 0; refusal < 2; refusal += 1) {
    runtime.failNext.build_structure = refusedBuild([{ x: 0, y: 64, z: 2, detail: "refused" }]);
    assert.equal((await runStep(AT_DOOR, context)).status, "failed", `refusal ${refusal + 1}`);
    assert.equal(context.home!()?.house.starter, true, "a refused cell never gives the home up");
    assert.equal(context.building?.unfinished ?? null, null, "and writes no note");
  }
  const hung = await runStep(AT_DOOR, context);
  assert.equal(hung.status, "done", detailOf(hung));
  assert.equal(context.home!()?.house.hung, true);
});

// A later call at a standing home's door, from beyond the bot's reach of it: the claim sign's cell is out of reach where the
// bot stands, so the bot walks back to the site first, as a build does (`build-house.ts`).
test("a later call from beyond reach walks back to the home first: the sign is hung, a failed walk fails, a cancelled one stops", async () => {
  const { runtime, context } = await builtHome();
  runtime.placesSigns();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 1 }] };
  assert.equal((await runStep(AT_DOOR, context)).status, "done");
  const farSign = () => {
    runtime.snapshot = { ...runtime.snapshot, position: { x: 20.5, y: 64, z: 0.5 }, inventory: [{ name: "oak_sign", count: 1, families: ["sign"] }] };
  };
  farSign();
  runtime.failNext.navigate = { error: "[TIMEOUT] the walk did not arrive" };
  assert.match(failed(await runStep(AT_DOOR, context)), /^could not reach the site of a small europe home at x=0 y=64 z=2: .*\[TIMEOUT\].*; \{"skill":"build",.*\} tries again$/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "place_sign").length, 0, "no sign placed from a failed walk");
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input) => {
    if (tool === "navigate") controller.abort();
    return submit(tool, input);
  };
  assert.equal((await runStep(AT_DOOR, { ...context, signal: controller.signal })).status, "stopped");
  runtime.submit = submit;
  farSign();
  const done = await runStep(AT_DOOR, context);
  assert.equal(done.status, "done", detailOf(done));
  assert.match(detailOf(done), /the build is complete: nothing of it is left to build$/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "place_sign").length, 1, "the sign is hung once");
});

// Another player's order (`for`) names no house of the bot's own: its step at a near spot is not the bot's standing home.
test("a build for another player near the bot's own home is not the bot's standing home", async () => {
  const { runtime, context } = await builtHome();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 1 }] };
  const other = await runStep({ ...STEP, own: false, for: "Tom" }, context);
  assert.doesNotMatch(detailOf(other), /^your small home at/u);
  assert.equal(context.home!()?.house.hung, undefined, "the bot's own home keeps its door open");
});

// A player's block in a wall cell of a standing home is not dug out by a later call (spec D2: adds what is missing, digs nothing).
test("a later call leaves a player's block in a wall cell standing and sends nothing at it", async () => {
  const { runtime, context } = await builtHome();
  runtime.world.set("-1,64,2", "crafting_table");
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 1 }] };
  const before = builds(runtime).length;
  const done = await runStep(AT_DOOR, context);
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(runtime.world.get("-1,64,2"), "crafting_table", "the player's block stands");
  const sent = builds(runtime).slice(before).flatMap((call) => call.blocks);
  const atTable = sent.filter((cell) => cell.x === -1 && cell.y === 64 && cell.z === 2);
  assert.ok(atTable.every((cell) => cell.block_name === "crafting_table"), `a cell sent there names the table, or none: ${JSON.stringify(atTable)}`);
});

// A door hung over a recorded birch door: the record keeps the door that now hangs, not the one that was taken down.
test("a replaced door is recorded as the palette door: the old birch door's wood is not kept in the record", async () => {
  const { runtime, context } = await builtHome();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "birch_door", count: 1 }] };
  assert.equal((await runStep(AT_DOOR, context)).status, "done");
  assert.equal(context.home!()?.house.materials.door, "birch_door");
  runtime.world.set("0,64,2", "air");
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 1 }] };
  const rehung = await runStep(AT_DOOR, context);
  assert.equal(rehung.status, "done", detailOf(rehung));
  // The door had hung and was gone: hung again from the bag, it is what this call gave.
  assert.match(detailOf(rehung), /^your small home at x=0 y=64 z=2 now has its door/u);
  assert.equal(context.home!()?.house.materials.door, undefined, "the palette door is not a recorded material");
});

// A step with no coordinates takes the nearest starter within RESUME_RANGE (6 blocks, the bounds of the rule; test-writing T10).
const STANDING_PREFIX = /^your small home at x=0 y=64 z=2 now /u;

test("a step with no coordinates finds its starter at 6 blocks from the bot, and not at 7", async () => {
  const { runtime, context } = await builtHome();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 6, y: 64, z: 2 } };
  assert.match(detailOf(await runStep(STEP, context)), STANDING_PREFIX);
  const { runtime: far, context: farContext } = await builtHome();
  far.snapshot = { ...far.snapshot, position: { x: 7, y: 64, z: 2 } };
  assert.doesNotMatch(detailOf(await runStep(STEP, farContext)), STANDING_PREFIX);
});

test("a step with no coordinates does not take its starter from another dimension", async () => {
  const { runtime, context } = await builtHome();
  assert.match(detailOf(await runStep(STEP, context)), STANDING_PREFIX, "in its dimension, the starter is found");
  runtime.snapshot = { ...runtime.snapshot, dimension: "the_nether" };
  assert.doesNotMatch(detailOf(await runStep(STEP, context)), STANDING_PREFIX);
});

test("two starters within reach: a step with no coordinates builds at the nearer door", async () => {
  const { runtime, context } = await builtHome();
  const home = context.home!()!;
  // Doors 10 blocks apart (at least the 9 a plot needs); the bot at x=5.5 is 5.7 from the first and 4.7 from the second.
  context.remember?.({ name: "Second", detail: "", own: true, house: { template: "small-home-europe", starter: true, door: { x: 10, y: 64, z: 2 }, facing: "north", materials: {}, dimension: home.dimension } });
  runtime.snapshot = { ...runtime.snapshot, position: { x: 5.5, y: 64, z: 0.5 } };
  assert.match(detailOf(await runStep(STEP, context)), /^your small home at x=10 y=64 z=2 now /u);
});

// A hung home whose door is gone from the world, with none carried: the record drops its hung mark, which the door hint and the
// shelter rule read, and the result names the door still to come.
test("a hung home whose door is gone with none carried: the record drops its hung mark and the result names the missing door", async () => {
  const { runtime, context } = await builtHome();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 1 }] };
  assert.equal((await runStep(AT_DOOR, context)).status, "done");
  assert.equal(context.home!()?.house.hung, true, "the door hangs");
  runtime.world.set("0,64,2", "air");
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 25 }] };
  const done = await runStep(AT_DOOR, context);
  assert.equal(done.status, "done", detailOf(done));
  assert.match(detailOf(done), new RegExp(`^your small home at x=0 y=64 z=2 now has no door; .*${NO_DOOR_YET}`, "u"));
  assert.equal(context.home!()?.house.hung, undefined, "no door hangs: the hung mark is gone");
});

// Door first (spec 2026-12-24-door-first D1) bills a normal house's door with its floor, so a house is now refused for its
// door alone, and may be started or resumed with a small home standing beside it.
/** What the small medieval house's floor takes, and a sign: everything of its first stage but the door. */
const FLOOR_BUT_DOOR = [{ name: "cobblestone", count: 16 }, { name: "oak_planks", count: 11 }, { name: "oak_sign", count: 1, families: ["sign"] }] as const;

test("a house lacking only its door offers the small home, and that step builds it with its door still to come", async () => {
  const runtime = site(FLOOR_BUT_DOOR);
  const { context } = agent(runtime);
  const refusal = failed(await runStep(NORMAL, context));
  assert.match(refusal, /^missing 1 oak_door for stage 1 of 4 \(floor\) of a small medieval house/u);
  const offered = OFFER.exec(refusal)?.[1];
  assert.ok(offered !== undefined, refusal);
  const built = await runStep(stepSchema.parse(JSON.parse(offered)), context);
  assert.equal(built.status, "done", detailOf(built));
  assert.match(detailOf(built), new RegExp(NO_DOOR_YET, "u"));
  assert.deepEqual(doorCells(runtime), []);
});

test("the build and a refused house's offer of one leave out stations, storage and owed blocks together", async () => {
  const bag = [{ name: "dirt", count: 27 }, { name: "crafting_table", count: 9 }, { name: "barrel", count: 9 }];
  for (const [owed, builds_] of [[1, true], [2, false]] as const) {
    const promised = () => [{ item: "dirt", count: owed, partner: "Tom", tradeId: "t1" }];
    const built = await runStep(STEP, agent(site(bag), { owed: promised }).context);
    assert.equal(built.status, builds_ ? "done" : "failed", `build, ${owed} owed: ${detailOf(built)}`);
    // Refused before anything is placed or claimed, with the count of the blocks that are free.
    if (!builds_) assert.equal(detailOf(built), lack(1, 25));
    const refusal = failed(await runStep(NORMAL, agent(site(bag), { owed: promised }).context));
    assert.equal(OFFER.test(refusal), builds_, `offer, ${owed} owed: ${refusal}`);
  }
});

test("beside a standing small home, a normal house is started and resumed for its door: no second small home offered, the small one untouched", async () => {
  const { runtime, context } = await builtHome();
  const small = context.home!()?.house;
  const sentBefore = builds(runtime).length;
  const whole = planTemplate(templateFor("medieval-small")!, { door: { x: 20, y: 64, z: 2 }, facing: "north" }).bill;
  runtime.snapshot = { ...runtime.snapshot, inventory: whole.filter(({ item }) => item !== "oak_door").map(({ item, count }) => ({ name: item, count })) };
  const beside = { ...NORMAL, x: 20, y: 64, z: 2 } as const;
  const refusal = failed(await runStep(beside, context));
  assert.match(refusal, /^missing 1 oak_door for stage 1 of 4 \(floor\) of a small medieval house/u);
  assert.doesNotMatch(refusal, OFFER);
  // With the door carried the house starts; its door's call is refused, so the floor stands with no door hung.
  runtime.addItem("oak_door", 1);
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input, ...rest) => {
    if (tool === "build_structure" && (input as { blocks: { block_name: string }[] }).blocks.some((cell) => cell.block_name === "oak_door")) {
      runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
      runtime.submit = submit;
    }
    return submit(tool, input, ...rest);
  };
  assert.equal((await runStep(beside, context)).status, "failed");
  assert.equal(runtime.world.get("20,64,2"), undefined, "no door hangs");
  assert.ok(context.building?.unfinished, "the normal house is noted");
  runtime.addItem("oak_door", -1);
  const resumed = failed(await runStep(beside, context));
  assert.match(resumed, /^missing 1 oak_door for stage 1 of 4 \(floor\)/u);
  runtime.addItem("oak_door", 1);
  const done = await runStep(beside, context);
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(runtime.world.get("20,64,2"), "oak_door");
  assert.deepEqual(context.home!()?.house, small, "the home is still the small one, as it was");
  assert.deepEqual(builds(runtime).slice(sentBefore).flatMap((call) => call.blocks).filter((cell) => cell.x < 10), [], "nothing is sent to the small home");
});

// Spec 2026-12-25-vg1-homes T8: the blocks are chosen again before each stage from the bag then, so what levelling or a
// walk spent after the first plan is not asked for. The spend is the test's own: made at the first call the bot sends
// (its note save, before levelling), so it falls between the two plans, not in levelling itself; the first stage's
// re-plan then sees it.
const spendAtFirstSubmit = (runtime: FakeRuntime, name: string, count: number): void => {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (tool, input, ...rest) => {
    runtime.addItem(name, -count);
    runtime.submit = submit;
    return submit(tool, input, ...rest);
  };
};

test("levelling spends the chosen block: the home is built from what is left", async () => {
  const runtime = site([{ name: "cobblestone", count: 26 }, { name: "dirt", count: 10 }]);
  spendAtFirstSubmit(runtime, "cobblestone", 4);
  const result = await runStep(STEP, agent(runtime).context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(runtime.snapshot.inventory.find((stack) => stack.name === "cobblestone")?.count ?? 0, 0, "the cobblestone is all used");
  assert.equal(carriedDirt(runtime), 10 - 4, "the four cobblestone the spend left out are dirt");
});

test("the blocks chosen again after a spend: a shortage says how many blocks of any kind, never one block's name", async () => {
  const runtime = site([{ name: "cobblestone", count: 26 }]);
  spendAtFirstSubmit(runtime, "cobblestone", 21);
  const result = await runStep(STEP, agent(runtime).context);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /^missing \d+ full blocks of any kind for the small home \(you carry 5\): fetch \d+ more \(soil or stone\), then \{"skill":"build"[^}]*\} again$/u);
});

test("a block gained after the first plan and chosen again is held from the routes", async () => {
  // The first plan is cobblestone; at the first call 20 of it are spent and 20 dirt gained, so the re-plan (most carried
  // first) chooses dirt and the bot carries no spare dirt: the dirt parts must keep dirt off the scaffold list.
  const runtime = site([{ name: "cobblestone", count: 26 }]);
  runtime.snapshot = { ...runtime.snapshot, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "cobblestone"] } };
  const submit = runtime.submit.bind(runtime);
  const seen: { blocks: string[]; scaffold: readonly string[] }[] = [];
  let gained = false;
  runtime.submit = (tool, input, ...rest) => {
    if (!gained) { gained = true; runtime.addItem("cobblestone", -20); runtime.addItem("dirt", 20); }
    if (tool === "build_structure") seen.push({ blocks: (input.blocks as { block_name: string }[]).map((c) => c.block_name), scaffold: runtime.snapshot.policy?.scaffoldBlocks ?? [] });
    return submit(tool, input, ...rest);
  };
  assert.equal((await runStep(STEP, agent(runtime).context)).status, "done");
  const firstDirt = seen.find((c) => c.blocks.includes("dirt"));
  assert.ok(firstDirt, "the re-plan chose the dirt");
  assert.ok(!firstDirt.scaffold.includes("dirt"), "the first part that places the dirt holds it off the scaffold list");
});

test("levelling a site with a rise keeps the carried dirt on the scaffold list: a block the home does not need stays scaffolding", async () => {
  const runtime = site([{ name: "cobblestone", count: 26 }, { name: "dirt", count: 10 }, SHOVEL]);
  for (let x = -2; x <= 2; x += 1) for (const y of [64, 65]) for (let z = 4; z <= 5; z += 1) runtime.world.set(`${x},${y},${z}`, "dirt");
  runtime.snapshot = { ...runtime.snapshot, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "cobblestone"] } };
  const submit = runtime.submit.bind(runtime);
  const lists: string[][] = [];
  runtime.submit = (tool, input, ...rest) => {
    if (tool === "build_structure") lists.push([...(runtime.snapshot.policy?.scaffoldBlocks ?? [])]);
    return submit(tool, input, ...rest);
  };
  const result = await runStep(STEP, agent(runtime).context);
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(lists.length > 0, "the levelling sent a build call");
  assert.ok(lists[0]!.includes("dirt"), "the first levelling call keeps dirt as scaffolding");
});

test("cancelled while the blocks are chosen again, now short: stopped, no build call", async () => {
  const runtime = site([{ name: "cobblestone", count: 26 }]);
  spendAtFirstSubmit(runtime, "cobblestone", 21);
  const controller = new AbortController();
  const families = runtime.itemFamily.bind(runtime);
  let asked = 0;
  runtime.itemFamily = (family) => {
    // the first plan asks for "station" once; the second ask is the re-plan's
    if (family === "station" && (asked += 1) === 2) controller.abort();
    return families(family);
  };
  const result = await runStep(STEP, agent(runtime, { signal: controller.signal }).context);
  assert.equal(result.status, "stopped", detailOf(result));
  assert.equal(builds(runtime).length, 0);
});

test("the sign written before the blocks are chosen again: the home keeps its sign and ends complete", async () => {
  const runtime = site([{ name: "cobblestone", count: 26 }, { name: "dirt", count: 10 }, { name: "oak_door", count: 1 }, { name: "oak_sign", count: 1, families: ["sign"] }]);
  runtime.placesSigns();
  spendAtFirstSubmit(runtime, "cobblestone", 4);
  const result = await runStep(STEP, agent(runtime).context);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /; claim sign placed: Ayla; .*; the build is complete: nothing of it is left to build$/u);
});

test("a finished home whose sign was broken, a sign carried: put back, told nothing was built", async () => {
  const { runtime, context } = await builtHome();
  runtime.placesSigns();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 1 }, { name: "oak_sign", count: 1, families: ["sign"] }] };
  await runStep(AT_DOOR, context);
  runtime.signs = [];
  runtime.world.delete("0,64,1");
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_sign", count: 1, families: ["sign"] }] };
  const again = await runStep(AT_DOOR, context);
  assert.match(detailOf(again), /^your small home at x=0 y=64 z=2: nothing was built; claim sign placed: Ayla; /u);
  assert.equal(wholeOfDone(again), true, "nothing built, the claim written again");
  assert.equal(runtime.submitted.filter((call) => call.tool === "place_sign").length, 2);
});

test("cancelled while the blocks are chosen again: stopped, and no build call follows the stop", async () => {
  const runtime = site([{ name: "cobblestone", count: 26 }, { name: "dirt", count: 10 }]);
  const controller = new AbortController();
  let buildsAtStop: number | null = null;
  spendAtFirstSubmit(runtime, "cobblestone", 4);
  const status = runtime.status.bind(runtime);
  runtime.status = async () => {
    // The first read after the spend is the re-plan's: the cancel lands there.
    if (runtime.snapshot.inventory.find((stack) => stack.name === "cobblestone")?.count === 22 && buildsAtStop === null) {
      buildsAtStop = builds(runtime).length;
      controller.abort();
    }
    return status();
  };
  const result = await runStep(STEP, agent(runtime, { signal: controller.signal }).context);
  assert.equal(result.status, "stopped", detailOf(result));
  assert.equal(builds(runtime).length, buildsAtStop, "no build call follows the stop");
});

/** The `whole` mark of a step that ended done (spec 2026-12-26-l7-goal-end D1): an own goal's end check is asked on it. */
function wholeOfDone(result: Awaited<ReturnType<typeof runStep>>): true | undefined {
  assert.equal(result.status, "done", detailOf(result));
  return result.status === "done" ? result.whole : undefined;
}

test("a standing small home that takes its door with no sign carried is not whole: the sign is still to come", async () => {
  const { runtime, context } = await builtHome();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "birch_door", count: 1 }] };
  const doorOnly = await runStep(AT_DOOR, context);
  assert.match(detailOf(doorOnly), /now has its door; it has no sign yet: /u);
  assert.equal(wholeOfDone(doorOnly), undefined);
});

// The roof cell over the door (plan 2027-01-01-small-home-door-roof Task 1): a home built before it is not short of it. It is
// filled when a block is left over from every other open cell, and never asked for.
const OVER_DOOR = "0,66,2";
/** A roof cell behind the one over the door. */
const ROOF_HOLE = "0,66,3";
const DOOR_ITEM = { name: "oak_door", count: 1 };
const SIGN_ITEM = { name: "oak_sign", count: 1, families: ["sign"] };
const HAS_NO_SIGN = `; it has no sign yet: fetch a sign, then ${REPEAT} again`;
const ROOF_CLOSED = "your small home at x=0 y=64 z=2: the roof over its door is closed now";
/** The ending of a home whose cell over the door is still open: said where the build-is-complete words would be (plan 2027-01-02-level7-round1-review-fixes Task 3). */
const OPEN_OVER_DOOR = '; the cell over its door is open: carry one full block, then {"skill":"build","template":"small-home-europe","x":0,"y":64,"z":2,"own":true} again';
/** A small home standing at {@link DOOR}, built with `has` carried too; `filled` false: the cell over its door then emptied, as in a home built before the roof covered it. The bot then carries `bag`. */
async function standingCovered(filled: boolean, bag: Parameters<typeof site>[0], has: Parameters<typeof site>[0] = []) {
  const runtime = site([{ name: "dirt", count: 26 }, ...has]);
  runtime.placesSigns();
  const { context } = agent(runtime);
  assert.equal((await runStep(STEP, context)).status, "done");
  if (!filled) runtime.world.set(OVER_DOOR, "air");
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: bag.map((stack) => ({ name: stack.name, count: stack.count, ...(stack.families !== undefined && { families: [...stack.families] }) })) };
  return { runtime, context, sent: builds(runtime).length };
}
const sentSince = (runtime: FakeRuntime, from: number) => builds(runtime).slice(from).flatMap((call) => call.blocks);
const atCell = (runtime: FakeRuntime, from: number, cell: string) => sentSince(runtime, from).filter((block) => `${block.x},${block.y},${block.z}` === cell);

for (const filled of [false, true]) {
  const which = filled ? "with the cell over its door filled" : "built before the cell over its door";
  test(`a home ${which}, no block carried: its carried door hangs and no block is asked for`, async () => {
    const { runtime, context, sent } = await standingCovered(filled, [DOOR_ITEM]);
    const done = await runStep(AT_DOOR, context);
    assert.equal(detailOf(done), `your small home at x=0 y=64 z=2 now has its door${HAS_NO_SIGN}`);
    assert.equal(done.status, "done");
    assert.equal(runtime.world.get("0,64,2"), "oak_door");
    assert.equal(runtime.world.get(OVER_DOOR), filled ? "dirt" : "air");
    if (!filled) assert.deepEqual(atCell(runtime, sent, OVER_DOOR), [], "nothing is sent over the door");
  });

  test(`a home ${which}, no block carried: its sign is hung and claimed, and again it is said finished`, async () => {
    const { runtime, context } = await standingCovered(filled, [SIGN_ITEM], [DOOR_ITEM]);
    const ending = filled ? "; the build is complete: nothing of it is left to build" : OPEN_OVER_DOOR;
    const signed = await runStep(AT_DOOR, context);
    assert.ok(detailOf(signed).includes("claim sign placed: Ayla; ") && detailOf(signed).endsWith(ending), detailOf(signed));
    assert.equal(signed.status, "done");
    assert.ok(context.home!()?.house.claim, "the claim is kept");
    const again = await runStep(AT_DOOR, context);
    assert.equal(detailOf(again), filled ? "your small home at x=0 y=64 z=2 is already finished: nothing was built" : `your small home at x=0 y=64 z=2: nothing was built${OPEN_OVER_DOOR}`);
    assert.equal(runtime.world.get(OVER_DOOR), filled ? "dirt" : "air");
  });
}

test("the open cell's own step, sent from 8.5 blocks away with one block carried, closes the cell and begins no second home", async () => {
  const { runtime, context } = await standingCovered(false, [SIGN_ITEM], [DOOR_ITEM]);
  const signed = await runStep(AT_DOOR, context);
  assert.equal(signed.status, "done", detailOf(signed));
  const text = /then (\{.*\}) again$/u.exec(detailOf(signed))?.[1];
  assert.ok(text, detailOf(signed));
  const step = stepSchema.parse(JSON.parse(text));
  const before = new Map(runtime.world);
  runtime.snapshot = { ...runtime.snapshot, position: { x: 8.5, y: 64, z: 0.5 }, inventory: [{ name: "dirt", count: 1 }] };
  const again = await runStep(step, context);
  assert.equal(again.status, "done", detailOf(again));
  assert.equal(runtime.world.get(OVER_DOOR), "dirt", detailOf(again));
  // The step re-sends the home's plan, whose standing cells stay as they were: only the cell over the door changes in the world.
  assert.deepEqual([...runtime.world].filter(([cell, block]) => before.get(cell) !== block).map(([cell]) => cell), [OVER_DOOR], detailOf(again));
});

for (const { name, hole, over } of [
  { name: "the cell is filled too", hole: false, over: "dirt" },
  { name: "a hole in its roof takes the block, not the cell over the door", hole: true, over: "air" },
]) test(`a home built before the cell over its door, one block carried: its door hangs and ${name}`, async () => {
  const { runtime, context, sent } = await standingCovered(false, [DOOR_ITEM, { name: "dirt", count: 1 }]);
  if (hole) runtime.world.set(ROOF_HOLE, "air");
  const done = await runStep(AT_DOOR, context);
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(runtime.world.get("0,64,2"), "oak_door");
  assert.equal(runtime.world.get(OVER_DOOR), over);
  assert.equal(runtime.world.get(ROOF_HOLE), "dirt");
  if (hole) assert.deepEqual(atCell(runtime, sent, OVER_DOOR), []);
});

test("a home left half built with only the cell over its door open, no block carried: it is still one block short", async () => {
  const runtime = site([{ name: "dirt", count: 26 }]);
  refusePart(runtime, 3);
  const { context } = agent(runtime);
  assert.equal((await runStep(STEP, context)).status, "failed");
  for (const cell of planTemplate(templateFor("small-home-europe")!, { door: DOOR, facing: "north" }).cells) {
    const key = `${cell.x},${cell.y},${cell.z}`;
    if (cell.block !== "air" && cell.role !== "door" && cell.y >= DOOR.y && key !== OVER_DOOR) runtime.world.set(key, "dirt");
  }
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [] };
  assert.match(failed(await runStep(STEP, fresh(context))), /^missing 1 full block of any kind for the small home \(you carry 0\): /u);
});

// A door that hung before the call is not what the home got: the answer names what was placed.
for (const { where, cell } of [{ where: "wall", cell: "-1,64,2" }, { where: "roof", cell: ROOF_HOLE }]) {
  test(`a hung home with one ${where} block out, repaired with one block: told what was placed, not that it now has its door`, async () => {
    const { runtime, context } = await standingCovered(true, [{ name: "dirt", count: 1 }], [DOOR_ITEM]);
    runtime.world.set(cell, "air");
    const done = await runStep(AT_DOOR, context);
    assert.equal(runtime.world.get(cell), "dirt");
    assert.equal(detailOf(done), `your small home at x=0 y=64 z=2: 1 dirt placed where it was open${HAS_NO_SIGN}`);
  });
}
test("a doorless home built before the cell over its door, no door carried, one block: told it has no door", async () => {
  const { runtime, context } = await standingCovered(false, [{ name: "dirt", count: 1 }]);
  const done = await runStep(AT_DOOR, context);
  assert.match(detailOf(done), /^your small home at x=0 y=64 z=2 now has no door; /u);
  assert.equal(runtime.world.get(OVER_DOOR), "dirt");
});

test("a signed home built before the cell over its door, with one block: the answer says the roof over the door is closed now", async () => {
  const { runtime, context } = await standingCovered(false, [{ name: "dirt", count: 1 }], [DOOR_ITEM, SIGN_ITEM]);
  const done = await runStep(AT_DOOR, context);
  assert.match(detailOf(done), new RegExp(`^${ROOF_CLOSED}; claim sign placed: Ayla; .*; the build is complete: nothing of it is left to build$`, "u"));
  assert.equal(wholeOfDone(done), true);
  assert.equal(runtime.world.get(OVER_DOOR), "dirt");
});
