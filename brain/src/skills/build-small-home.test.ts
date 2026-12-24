// The first build of a small home (spec 2026-12-24-small-homes D1, D2 step 1): filled from any full blocks carried, its door and sign only when carried.
import assert from "node:assert/strict";
import test from "node:test";
import { BodyDown, type Position } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { UNKNOWN_BOX_KIND } from "../testing-block-facts.ts";
import { ownHousesOf } from "./set-home.ts";
import { builds, refusedBuild } from "./skill-fixtures.test.ts";
import { abortAtBuild, brain, detailOf, fresh, noted } from "./unfinished-note-fixtures.test.ts";

const STEP = { skill: "build", structure: "house", template: "small-home-europe", own: true } as const;
/** The bot stands at the origin, so its starter's door is two blocks south, on the ground cell below it. */
const DOOR: Position = { x: 0, y: 64, z: 2 };
const GROUND_UNDER_DOOR = "0,63,2";

/** A standing bot with the given inventory on flat dirt, grass under the door of the home it will build. */
function site(inventory: readonly { readonly name: string; readonly count: number; readonly families?: readonly string[] }[], ground = "grass_block"): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.placesBuiltBlocks();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: inventory.map((stack) => ({ ...stack, ...(stack.families !== undefined && { families: [...stack.families] }) })) };
  runtime.world.set(GROUND_UNDER_DOOR, ground);
  runtime.blockTags = { air: ["air"], oak_planks: ["planks"], oak_log: ["logs"], oak_door: ["doors", "mob_interactable_doors"], birch_door: ["doors", "mob_interactable_doors"], oak_sign: ["standing_signs"] };
  runtime.itemFamilies = { station: ["crafting_table", "furnace"], storage: ["chest", "barrel"], sign: ["oak_sign"] };
  // The fake's default kind is a full cube: a tool is no block at all, and a sign no full one.
  runtime.notBlocks = new Set(["wooden_shovel"]);
  runtime.blockKindOverrides = { oak_sign: { fullCube: false } };
  return runtime;
}

/** One brain run over `runtime`, its home and known houses wired to the memory as the step runner wires them. */
function agent(runtime: FakeRuntime, extra: Partial<SkillContext> = {}) {
  const { memory, context } = brain(runtime, extra);
  const wired: SkillContext = {
    ...context, remember: (place) => memory.learnPlace(place), setHome: (home) => memory.setHome(home), home: () => memory.home,
    ownHouses: () => ownHousesOf(memory.places, memory.home), ownHouse: () => memory.houseToImprove(),
  };
  return { memory, context: wired };
}

/** Every block cell the builder was asked to place, air left out. */
const placed = (runtime: FakeRuntime) => builds(runtime).flatMap((call) => call.blocks).filter((cell) => cell.block_name !== "air");
const lack = (short: number, carried: number) => `missing ${short} full blocks of any kind for the small home (you carry ${carried})`;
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
  assert.equal(detailOf(result), "built a small europe home, door at x=0 y=64 z=2 facing north; it has no door yet: fetch a door, then build again at x=0 y=64 z=2");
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
  assert.equal(carriedCount(runtime), 31 - 25, "25 carried blocks, none for the ground under the door");
  assert.equal(runtime.plotRequests[0]?.small, true);
  const recalled = agent(runtime);
  await recalled.memory.recallMemory();
  assert.equal(recalled.memory.home?.house.starter, true, "the note keeps the starter mark");
});

test("a carried door hangs (hung record, its wood remembered); the build is told complete only once a sign of her own is placed", async () => {
  const sign = { name: "oak_sign", count: 1, families: ["sign"] };
  const open = /^built a small europe home, door at x=0 y=64 z=2 facing north; it has no sign yet: fetch a sign, then build again at x=0 y=64 z=2$/u;
  for (const { name, door, extra, owed, signs, detail } of [
    { name: "no sign: the words of a finished build wait for it", door: "birch_door", extra: [], owed: [], signs: 0, detail: open },
    { name: "a carried sign", door: "oak_door", extra: [sign], owed: [], signs: 1, detail: /; claim sign placed: Ayla; .*; the build is complete: nothing of it is left to build$/u },
    { name: "a sign a trade owes stays in the bag", door: "oak_door", extra: [sign], owed: [{ item: "oak_sign", count: 1, partner: "Tom", tradeId: "t1" }], signs: 0, detail: open },
  ]) {
    const runtime = site([{ name: "dirt", count: 25 }, { name: door, count: 1 }, ...extra]);
    const { context } = agent(runtime, { owed: () => owed });
    const result = await runStep(STEP, context);
    assert.equal(result.status, "done", `${name}: ${detailOf(result)}`);
    assert.match(detailOf(result), detail, name);
    assert.equal(runtime.submitted.filter((call) => call.tool === "place_sign").length, signs, name);
    assert.equal(doorCells(runtime).at(-1)?.block_name, door, name);
    const recalled = agent(runtime);
    await recalled.memory.recallMemory();
    for (const house of [context.home!()?.house, recalled.memory.home?.house]) assert.deepEqual([house?.hung, house?.materials.door], [true, door === "oak_door" ? undefined : door], name);
  }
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

test("25 dirt and a two-high rise in the box: 25 are needed, and the hill cells are not counted as walls", async () => {
  const hill = (runtime: FakeRuntime) => {
    for (let x = -2; x <= 2; x += 1) for (const y of [64, 65]) for (let z = 4; z <= 5; z += 1) runtime.world.set(`${x},${y},${z}`, "dirt");
  };
  const short = site([{ name: "dirt", count: 24 }, SHOVEL]);
  hill(short);
  const refused = await runStep(STEP, agent(short).context);
  assert.equal(detailOf(refused), lack(1, 24));
  const enough = site([{ name: "dirt", count: 25 }, SHOVEL]);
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
    assert.equal(detailOf(result), lack(7, 18), name);
    assert.deepEqual(runtime.plotRequests, [], name);
    assert.ok(!runtime.submitted.some((call) => call.tool === "protect_region" || call.tool === "build_structure"), name);
    assert.equal(context.building!.unfinished, null, name);
  }
});

test("sand under the door cannot be kept: the ground takes a carried block too", async () => {
  const short = await runStep(STEP, agent(site([{ name: "dirt", count: 25 }], "sand")).context);
  assert.equal(detailOf(short), lack(1, 25));
  const runtime = site([{ name: "dirt", count: 26 }], "sand");
  const { context } = agent(runtime);
  const done = await runStep(STEP, context);
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(runtime.world.get(GROUND_UNDER_DOOR), "dirt");
  assert.equal(carriedCount(runtime), 0);
  assert.equal(context.home!()?.house.materials.floor, undefined, "the floor is not a temporary part");
});

test("a ground read that fails budgets a block for the ground; a body that is down is thrown on", async () => {
  const failing = (error: Error) => {
    const runtime = site([{ name: "dirt", count: 25 }]);
    const read = runtime.blocksIn.bind(runtime);
    runtime.blocksIn = async (min, max) => {
      if (`${min.x},${min.y},${min.z}` === GROUND_UNDER_DOOR) throw error;
      return read(min, max);
    };
    return runtime;
  };
  assert.equal(detailOf(await runStep(STEP, agent(failing(new Error("[SIM] read failed"))).context)), lack(1, 25));
  await assert.rejects(async () => runStep(STEP, agent(failing(new BodyDown(null, new Error("[RUNTIME_UNRESPONSIVE] gone")))).context), BodyDown);
});

/** Fails the `nth` part call (a call with a block of the house) with a refused cell, so the build stops with its earlier parts standing. */
function refusePart(runtime: FakeRuntime, nth: number): void {
  const submit = runtime.submit.bind(runtime);
  let parts = 0;
  runtime.submit = (tool, input) => {
    const blocks = (input.blocks ?? []) as { block_name: string }[];
    if (tool === "build_structure" && blocks.some((cell) => cell.block_name !== "air") && (parts += 1) === nth) {
      runtime.failNext.build_structure = refusedBuild([{ x: 0, y: 66, z: 3, detail: "refused" }]);
    }
    return submit(tool, input);
  };
}

test("a part refused mid-build: the same step again bills only the empty cells", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  // The parts: the ground under the door, the walls' two layers, the roof, the doorway; the second wall layer is refused.
  refusePart(runtime, 3);
  const { context } = agent(runtime);
  const stopped = await runStep(STEP, context);
  assert.equal(stopped.status, "failed", detailOf(stopped));
  assert.ok(carriedCount(runtime) > 0 && carriedCount(runtime) < 25, `parts stand and blocks are left: ${carriedCount(runtime)}`);
  assert.equal(context.building!.unfinished?.template, "small-home-europe");
  const done = await runStep(STEP, fresh(context));
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(carriedCount(runtime), 0);
});

test("cancelled while the home is planned: stopped, nothing protected, built or noted", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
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
  const runtime = site([{ name: "dirt", count: 25 }]);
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
  const runtime = site([{ name: "dirt", count: 25 }, SHOVEL]);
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
  assert.equal(detailOf(await runStep(STEP, fresh(context))), lack(3, 22));
  runtime.addItem("dirt", 3);
  const done = await runStep(STEP, fresh(context));
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(carriedDirt(runtime), 0, "every one of the 25 cells took a carried block");
});

test("an unfinished normal house on record and no own house: the small home is built, and the old note stays", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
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

/** A box read from more than 160 blocks away answers as the runtime does for chunks not loaded: every cell "unloaded", its kind unknown (`view-blocks.ts`). */
function unloadedWhenFar(runtime: FakeRuntime): void {
  const read = runtime.blocksIn.bind(runtime);
  runtime.blocksIn = async (min, max) => {
    const area = await read(min, max);
    if (Math.abs(runtime.snapshot.position.x - min.x) <= 160) return area;
    return { blocks: new Map([...area.blocks.keys()].map((cell) => [cell, "unloaded"])), kinds: { unloaded: UNKNOWN_BOX_KIND } };
  };
}
/** Puts the bot 400 blocks from the home, with `inventory`. */
function farAway(runtime: FakeRuntime, inventory = runtime.snapshot.inventory): void {
  runtime.snapshot = { ...runtime.snapshot, position: { x: 400.5, y: 64, z: 0.5 }, inventory };
}
/** The step that names the door, as a resume or a distant order does. */
const AT_DOOR = { ...STEP, x: 0, y: 64, z: 2 } as const;
/** The world cells above the ground that hold `block`. */
const standing = (runtime: FakeRuntime, block: string) => [...runtime.world].filter(([cell, name]) => name === block && Number(cell.split(",")[1]) >= 64).map(([cell]) => cell);
const protectsOrBuilds = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "protect_region" || call.tool === "build_structure");
/** A home left with walls standing after a refused part. */
async function partlyBuilt(): Promise<{ readonly runtime: FakeRuntime; readonly context: SkillContext }> {
  const runtime = site([{ name: "dirt", count: 25 }]);
  refusePart(runtime, 3);
  const { context } = agent(runtime);
  assert.equal((await runStep(STEP, context)).status, "failed");
  return { runtime, context };
}

test("a resume sent from too far to read the home walks there first: what stands is kept and only the rest is billed", async () => {
  for (const other of [null, { name: "cobblestone", count: 40 }]) {
    const { runtime, context } = await partlyBuilt();
    const walls = standing(runtime, "dirt");
    // What still has to be placed: the 25 cells but those standing (the ground under the door is kept).
    const lacking = carriedDirt(runtime);
    assert.ok(walls.length > 0 && lacking === 25 - walls.length, `${walls.length} stand, ${lacking} are carried`);
    unloadedWhenFar(runtime);
    farAway(runtime, other === null ? runtime.snapshot.inventory : [other]);
    const done = await runStep(AT_DOOR, fresh(context));
    assert.equal(done.status, "done", detailOf(done));
    for (const cell of walls) assert.equal(runtime.world.get(cell), "dirt", `the standing wall at ${cell} stays`);
    assert.equal(carriedCount(runtime), other === null ? 0 : other.count - lacking);
  }
});

test("a new site too far to read is walked to before it is planned, and its ground is kept", async () => {
  const runtime = site([{ name: "dirt", count: 25 }]);
  unloadedWhenFar(runtime);
  farAway(runtime);
  const done = await runStep(AT_DOOR, agent(runtime).context);
  assert.equal(done.status, "done", detailOf(done));
  assert.equal(runtime.world.get(GROUND_UNDER_DOOR), "grass_block");
});

test("a home whose cells cannot be read is not planned: the step to repeat is named and nothing is protected or built", async () => {
  const unreadable = /^the blocks of the site of a small europe home at x=0 y=64 z=2 could not all be read: \{"skill":"build",.*"x":0,"y":64,"z":2.*\} tries again$/u;
  const unloaded = site([{ name: "dirt", count: 25 }]);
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
    const runtime = site([{ name: "dirt", count: 25 }]);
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

/** A small home built at the origin, the bot's memory and the runtime it stands in. */
async function builtHome(): Promise<{ readonly runtime: FakeRuntime; readonly context: SkillContext }> {
  const runtime = site([{ name: "dirt", count: 25 }]);
  const { context } = agent(runtime);
  assert.equal((await runStep(STEP, context)).status, "done");
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "dirt", count: 25 }] };
  return { runtime, context };
}

/** The result's detail, which must be a failure's. */
const failed = (result: SkillResult) => {
  assert.equal(result.status, "failed", JSON.stringify(result));
  return detailOf(result);
};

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
  assert.equal(done.status, "done", detailOf(done));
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
  assert.equal(again.status, "done", detailOf(again));
  assert.match(detailOf(again), /^your small home at x=0 y=64 z=2 now has its door/u);
  const resent = builds(runtime).slice(after).flatMap((call) => call.blocks);
  assert.ok(resent.every((cell) => runtime.world.get(`${cell.x},${cell.y},${cell.z}`) === cell.block_name), "nothing placed: every cell sent already stands");
  assert.equal(runtime.submitted.filter((call) => call.tool === "place_sign").length, 1);
  assert.equal(context.building?.unfinished ?? null, null, "no unfinished house note");
});

test("a standing home's door call cancelled: stopped with no note and the home kept; refused twice, the next call hangs the door", async () => {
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

// A signed home told on a later call: its claim sign stands and the sign it was placed with is no longer carried, so the
// build is complete with no fetch of a sign.
test("a home whose claim sign stands is told the build is complete on a later call, not to fetch a sign", async () => {
  const { runtime, context } = await builtHome();
  runtime.placesSigns();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 1 }, { name: "oak_sign", count: 1, families: ["sign"] }] };
  assert.equal((await runStep(AT_DOOR, context)).status, "done");
  assert.deepEqual(runtime.snapshot.inventory.filter((stack) => stack.name === "oak_sign"), [], "the sign was placed and is no longer carried");
  const again = await runStep(AT_DOOR, context);
  assert.equal(again.status, "done", detailOf(again));
  assert.doesNotMatch(detailOf(again), /fetch a sign/u);
  assert.match(detailOf(again), /the build is complete: nothing of it is left to build$/u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "place_sign").length, 1, "no second sign");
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
  assert.equal((await runStep(AT_DOOR, context)).status, "done");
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
