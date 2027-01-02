// What a build step meets where the bot's small home stands or is half built (review 2026-12-24 level6-fixes s5 S2, S3, S4): a normal house beside it, the small home a refused house offers, the starter of another family at its door.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { runStep, type SkillContext, type UnfinishedHouse } from "../skills.ts";
import { SMALL_MEDIEVAL_HOUSE } from "../testing.ts";
import { farAway } from "./skill-fixtures.test.ts";
import type { FakeRuntime } from "../testing.ts";
import { agent, AT_DOOR, builtHome, failed, NORMAL, OFFER, partlyBuilt, refusePart, site, STEP } from "./small-home-fixtures.test.ts";
import { detailOf, fresh, noted } from "./unfinished-note-fixtures.test.ts";

/** Where a refusal says the nearest clear site has its door. */
const CLEAR_SITE = /the nearest site clear of them has its door .*? at x=(-?\d+) y=(-?\d+) z=(-?\d+): build there/u;

// S2: told only "yours: the house you built there", a bot standing at its small home had no next step, and the offer came back.
test("a normal house asked from the front of the small home names the nearest clear site, and the house builds there", async () => {
  const { runtime, context } = await builtHome();
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL_HOUSE };
  const refusal = failed(await runStep(NORMAL, fresh(context)));
  const [, x, y, z] = CLEAR_SITE.exec(refusal) ?? [];
  assert.ok(x !== undefined, refusal);
  assert.doesNotMatch(refusal, /improve_house/u, "improving the small home makes no room for a second house");
  const built = await runStep({ ...NORMAL, x: Number(x), y: Number(y), z: Number(z) }, fresh(context));
  assert.equal(built.status, "done", detailOf(built));
});

// The other side of the S2 bound: one of the houses the site overlaps is a normal one, so the site is told as hers.
test("a site over a normal house of hers and over her small home is still told as hers", async () => {
  const { runtime, context } = await builtHome();
  const door = { x: 12, y: 64, z: 2 };
  context.remember?.({ name: "House", detail: "", own: true, house: { template: "medieval-small", family: "europe", door, facing: "north", materials: {}, dimension: "overworld" } });
  runtime.areas.push({ regionId: 90, label: "small medieval house", owner: "Ayla", min: { x: 7, y: 63, z: 2 }, max: { x: 17, y: 72, z: 12 } });
  runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL_HOUSE };
  const refusal = failed(await runStep({ ...NORMAL, x: 6, y: 64, z: 2 }, fresh(context)));
  assert.match(refusal, /#90 "small medieval house" \(yours: the house you built there\)/u);
  assert.doesNotMatch(refusal, CLEAR_SITE);
});

// S3: one refusal held "goes on with it" for the half-built home and, last, the step that starts a second one.
test("with a small home half built far away, a refused normal house names its resume step and offers no second small home", async () => {
  const { runtime, context } = await partlyBuilt();
  farAway(runtime, [{ name: "dirt", count: 30 }]);
  const refusal = failed(await runStep(NORMAL, fresh(context)));
  assert.match(refusal, /\{"skill":"build","template":"small-home-europe","x":0,"y":64,"z":2[^}]*\} goes on with it/u);
  assert.doesNotMatch(refusal, OFFER);
});

test("only a half-built small home of her own in this dimension takes the offer of one away", async () => {
  const halfBuilt: UnfinishedHouse = { kind: "small europe home", template: "small-home-europe", site: { door: { x: 400, y: 64, z: 2 }, facing: "north" }, part: 0, dimension: "overworld" };
  const rows: readonly (readonly [string, UnfinishedHouse, boolean])[] = [
    ["hers, her name in another case", { ...halfBuilt, owner: "AYLA" }, false],
    ["no owner and no dimension on record", { kind: halfBuilt.kind, template: "small-home-europe", site: halfBuilt.site, part: 0 }, false],
    ["another player's", { ...halfBuilt, owner: "Tom" }, true],
    ["in another dimension", { ...halfBuilt, owner: "Ayla", dimension: "the_nether" }, true],
    ["a normal house", noted(400), true],
  ];
  for (const [name, unfinished, offered] of rows) {
    const runtime = site([{ name: "dirt", count: 30 }]);
    const { context } = agent(runtime);
    context.building!.unfinished = unfinished;
    const refusal = failed(await runStep(NORMAL, context));
    assert.equal(OFFER.test(refusal), offered, `${name}: ${refusal}`);
  }
});

/** A move to Bruno's home, 40 blocks east of the small home, agreed and not made. */
const toBruno = (partnerOnline: boolean) => ({ pendingMove: () => ({ partner: "Bruno", door: { x: 40, y: 64, z: 2 }, partnerOnline, dimension: "overworld" }), moveDone: () => {} });

// Join review B3: the move is agreed while the bot stands at home, and its build step there finished the old home instead.
test("with a move pending, a build beside the partner or with no x y z builds beside them; with the partner away, or x y z at the old door, main's rule finishes the old small home", async () => {
  const rows = [
    [{ ...STEP, beside: "Bruno's home" }, true, "moves"],
    [{ ...STEP, side: "west" }, true, "moves"],
    [STEP, true, "moves"],
    [STEP, false, "stays"],
    [AT_DOOR, true, "stays"],
  ] as const;
  for (const [step, partnerOnline, then] of rows) {
    const { context } = await builtHome();
    const result = await runStep(step, { ...fresh(context), villageMove: toBruno(partnerOnline) });
    const name = `${JSON.stringify(step)}, partner online ${partnerOnline}`;
    if (then === "moves") {
      assert.doesNotMatch(detailOf(result), /already finished/u, name);
      assert.equal(result.status, "done", detailOf(result));
      assert.ok(Math.abs(context.home!()!.door.x - 40) <= 21, `${name}: the new home stands beside Bruno, at x ${context.home!()!.door.x}`);
    } else {
      assert.match(detailOf(result), /^your small home at x=0 y=64 z=2 /u, `${name}: that home is gone on with`);
      assert.deepEqual(context.home!()!.door, { x: 0, y: 64, z: 2 }, name);
    }
  }
});

const RESUMED = /resumed your unfinished small europe home/u;

// The same rule as a finished home's: the old small home left half built is not gone on with by a move's build.
test("with a small home half built, a build beside the partner or with no x y z builds beside them and keeps the old record; a later plain build resumes it", async () => {
  for (const step of [{ ...STEP, beside: "Bruno's home" }, { ...STEP, side: "west" }, STEP] as const) {
    const { runtime, context } = await partlyBuilt();
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 40 }] };
    const old = structuredClone(context.building!.unfinished!);
    const moved = await runStep(step, { ...fresh(context), villageMove: toBruno(true) });
    const name = JSON.stringify(step);
    assert.equal(moved.status, "done", `${name}: ${detailOf(moved)}`);
    assert.doesNotMatch(detailOf(moved), RESUMED, name);
    assert.ok(Math.abs(context.home!()!.door.x - 40) <= 21, `${name}: the new home stands beside Bruno, at x ${context.home!()!.door.x}`);
    assert.deepEqual(context.building!.unfinished, old, `${name}: the old home's record stays`);
    runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "dirt", count: 40 }] };
    const later = await runStep(STEP, fresh(context));
    assert.match(detailOf(later), RESUMED, `${name}: a later plain build`);
  }
});

// The move holds the bot's own goal only: a player who orders a house gets main's rule at the home, half built or not.
test("with a move pending and the partner here, a player's order with no beside or side goes on with the bot's own small home", async () => {
  const orders = [
    ["asked by Tom", STEP, { requester: "Tom" }],
    ["for Tom", { ...STEP, for: "Tom" }, {}],
  ] as const;
  for (const [name, step, asked] of orders) {
    const { runtime, context } = await partlyBuilt();
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 40 }] };
    const resumed = await runStep(step, { ...fresh(context), ...asked, villageMove: toBruno(true) });
    assert.match(detailOf(resumed), RESUMED, `${name}: ${detailOf(resumed)}`);
  }
  // A step that names the bot itself in `for` is its own goal, held to the move as one with no `for`.
  const own = await partlyBuilt();
  const moved = await runStep({ ...STEP, for: own.context.self! }, { ...fresh(own.context), villageMove: toBruno(true) });
  assert.doesNotMatch(detailOf(moved), RESUMED, `for itself: ${detailOf(moved)}`);
  const { context } = await builtHome();
  const finished = await runStep(STEP, { ...fresh(context), requester: "Tom", villageMove: toBruno(true) });
  assert.match(detailOf(finished), /^your small home at x=0 y=64 z=2 /u, "the finished one too");
});

/** A normal house of the bot's own left half built at x 0, its third part refused, the bot beside it with a house's blocks. */
async function halfBuiltNormal(): Promise<{ readonly runtime: FakeRuntime; readonly context: SkillContext; readonly old: UnfinishedHouse }> {
  const runtime = site(SMALL_MEDIEVAL_HOUSE);
  const { context } = agent(runtime);
  refusePart(runtime, 3);
  assert.equal((await runStep({ ...NORMAL, x: 0, y: 64, z: 2 }, context)).status, "failed");
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL_HOUSE };
  return { runtime, context, old: structuredClone(context.building!.unfinished!) };
}

test("release_area of the old home kept behind the house of the move promises no step that goes on with it", async () => {
  const { runtime, context, old } = await halfBuiltNormal();
  context.building!.unfinished = { ...old, site: { ...old.site, door: { ...old.site.door, x: 40 } }, previous: old };
  const plot = runtime.areas.find((area) => area.plot?.kind === "home")!;
  const release = async (moving: boolean) => failed(await runStep({ skill: "release_area", area: plot.regionId }, { ...fresh(context), ...(moving && { villageMove: toBruno(true) }) }));
  const holds = `area #${plot.regionId} holds your unfinished small medieval house (door at x=0 y=64 z=2), kept behind the small medieval house you began after it: its home plot stays with it; finish that one or {"skill":"abandon_house"} gives it up, then`;
  assert.equal(await release(true), `${holds} {"skill":"abandon_house"} gives this one up`);
  assert.equal(await release(false), `${holds} go on with this one`);
});

// The move's ready step names no template: the persona's small classic house, which is the half-built one's own.
test("with a normal house half built on the old land, the move's build starts beside the partner and keeps its record; with the partner away, or x y z at its door, it is resumed", async () => {
  const ready = { skill: "build", structure: "house", own: true, beside: "Bruno's home", side: "east" } as const;
  for (const [step, partnerOnline, then] of [
    [ready, true, "moves"],
    [NORMAL, true, "moves"],
    [NORMAL, false, "resumes"],
    [{ ...NORMAL, x: 0, y: 64, z: 2 }, true, "resumes"],
  ] as const) {
    const { context, old } = await halfBuiltNormal();
    const result = await runStep(step, { ...fresh(context), villageMove: toBruno(partnerOnline) });
    const name = `${JSON.stringify(step)}, partner online ${partnerOnline}: ${detailOf(result)}`;
    assert.equal(result.status, "done", name);
    if (then === "moves") {
      assert.doesNotMatch(detailOf(result), /resumed your unfinished/u, name);
      assert.ok(Math.abs(context.home!()!.door.x - 40) <= 21 && context.home!()!.door.x !== old.site.door.x, `${name}: the new home stands beside Bruno, at x ${context.home!()!.door.x}`);
      assert.deepEqual(context.building!.unfinished, old, `${name}: the old house's record stays`);
    } else assert.match(detailOf(result), /resumed your unfinished small medieval house/u, name);
  }
});

test("with a move pending, a step with as goes on with its own half-built house", async () => {
  const { context, old } = await halfBuiltNormal();
  context.building!.unfinished = { ...old, as: "free" };
  const result = await runStep({ ...NORMAL, as: "free" }, { ...fresh(context), villageMove: toBruno(true) });
  assert.match(detailOf(result), /resumed your unfinished/u, detailOf(result));
});

const OLD_STEP = `\\{"skill":"build","template":"small-home-europe","x":0,"y":64,"z":2[^}]*\\}`;

// A refusal or a release during the move names the old home, but no step that builds there.
test("with a move pending and the partner here, no refusal or release names the step that finishes the half-built home", async () => {
  for (const partnerOnline of [true, false]) {
    const { runtime, context } = await partlyBuilt();
    const moving: SkillContext = { ...fresh(context), villageMove: toBruno(partnerOnline) };
    const told = !partnerOnline;
    const name = `partner online ${partnerOnline}`;
    // A new house named far off, with nothing to build it from.
    runtime.snapshot = { ...runtime.snapshot, inventory: [] };
    const short = failed(await runStep({ ...NORMAL, x: 200, y: 64, z: 2 }, moving));
    assert.match(short, /; this would be a new house here: your unfinished small europe home is [^(]+\(door 0 64 2\)/u, name);
    assert.match(short, told ? new RegExp(`\\), and ${OLD_STEP} goes on with it; a new house here leaves it untracked`, "u") : /\(door 0 64 2\); a new house here leaves it untracked/u, `${name}: ${short}`);
    // A house named over the old home's own area.
    const over = failed(await runStep({ ...NORMAL, x: 6, y: 64, z: 2 }, moving));
    assert.match(over, told ? new RegExp(`an area of yours, that is your unfinished small europe home \\([^)]*\\): ${OLD_STEP} goes on with it, or \\{"skill":"abandon_house"\\} to give it up`, "u") : /an area of yours, that is your unfinished small europe home \([^)]*\): \{"skill":"abandon_house"\} gives it up/u, `${name}: ${over}`);
    assert.equal(new RegExp(OLD_STEP, "u").test(over), told, `${name}: ${over}`);
    const plot = runtime.areas.find((area) => area.plot?.kind === "home")!;
    const kept = failed(await runStep({ skill: "release_area", area: plot.regionId }, moving));
    assert.equal(kept, told
      ? `area #${plot.regionId} holds your unfinished small europe home (door at x=0 y=64 z=2): build it there with those coordinates to finish it`
      : `area #${plot.regionId} holds your unfinished small europe home (door at x=0 y=64 z=2): its home plot stays with it; {"skill":"abandon_house"} gives the house up`, name);
  }
});

test("a half-built small home is resumed as today with the partner away, with x y z at its door, or when it is the move's own", async () => {
  /** Bruno's home close enough that the half-built home at x 0 is already beside their land. */
  const nextDoor = { pendingMove: () => ({ partner: "Bruno", door: { x: 21, y: 64, z: 2 }, partnerOnline: true, dimension: "overworld" }), moveDone: () => {} };
  for (const [name, step, villageMove] of [
    ["the partner away", STEP, toBruno(false)],
    ["x y z at its door", AT_DOOR, toBruno(true)],
    ["the move's own", STEP, nextDoor],
    ["the move's own, with a side", { ...STEP, side: "west" }, nextDoor],
  ] as const) {
    const { runtime, context } = await partlyBuilt();
    runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "dirt", count: 40 }] };
    const resumed = await runStep(step, { ...fresh(context), villageMove });
    assert.match(detailOf(resumed), RESUMED, `${name}: ${detailOf(resumed)}`);
  }
});

// "beside" and "side" are a move's words: with none agreed they no longer go on with the half-built home unread.
test("with no move agreed, a build with a side does not resume the half-built small home and says what side is for", async () => {
  const { context } = await partlyBuilt();
  const old = structuredClone(context.building!.unfinished!);
  const refusal = failed(await runStep({ ...STEP, side: "west" }, fresh(context)));
  assert.match(refusal, /beside and side are for moving next to someone you agreed to live with/u);
  assert.deepEqual(context.building!.unfinished, old);
});

// The offer says "from the blocks you carry": under a door on ground that cannot be kept, the build takes one more.
test("a refused house offers the small home only when the blocks carried cover its ground too", async () => {
  for (const [ground, blocks, offered] of [["grass_block", 26, true], ["sand", 26, false], ["sand", 27, true]] as const) {
    const { context } = agent(site([{ name: "dirt", count: blocks }], ground));
    const refusal = failed(await runStep(NORMAL, context));
    assert.equal(OFFER.test(refusal), offered, `${ground}, ${blocks}: ${refusal}`);
  }
});

// S4: the hint and the `build` line name the persona's starter, the refusal named the refused house's.
test("a japanese persona refused a medieval house is offered the japanese small home, and that step builds it", async () => {
  const runtime = site([{ name: "dirt", count: 30 }]);
  const { context } = agent(runtime, { style: "japanese" });
  const offered = OFFER.exec(failed(await runStep(NORMAL, context)))?.[1];
  assert.ok(offered !== undefined, "no small home is offered");
  assert.equal((JSON.parse(offered) as { template: string }).template, "small-home-east-asia");
  const built = await runStep(stepSchema.parse(JSON.parse(offered)), context);
  assert.equal(built.status, "done", detailOf(built));
});

// S4: another family's starter at the home's own door was refused as an overlap, with no next step.
test("the starter of another family asked at the small home's door hangs that home's door; one cell off it is not that home", async () => {
  const other = { ...AT_DOOR, template: "small-home-africa" } as const;
  const { runtime, context } = await builtHome();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 1 }] };
  const done = await runStep(other, fresh(context));
  assert.equal(done.status, "done", detailOf(done));
  assert.match(detailOf(done), /^your small home at x=0 y=64 z=2 now has its door/u);
  const home = context.home!()?.house;
  assert.deepEqual([home?.template, home?.hung], ["small-home-europe", true]);
  // Built from the home's own template: the africa one, whose door is another wood, would record the carried oak door as a substitute.
  assert.deepEqual(home?.materials, { wall: "dirt", roof: "dirt" });
  const { context: beside } = await builtHome();
  const off = failed(await runStep({ ...other, x: 1 }, fresh(beside)));
  assert.match(off, /overlaps protected areas? .*\(yours: the house you built there\)/u);
  // With no cell named, only the asked starter's own home is taken for it.
  const near = await runStep({ ...STEP, template: "small-home-africa" }, fresh(beside));
  assert.doesNotMatch(detailOf(near), /^your small home at /u);
});
