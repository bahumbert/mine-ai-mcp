// Whether a small home can be shut for the night (review 2026-12-24 level6-fixes s6 F1 to F3, s7 S7-1): the shared
// answer, and the shut-in's ends when the walls, the doorway or who stands inside say no.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "../actions.ts";
import { runStep } from "../skills.ts";
import { digShelter } from "../skills/dig-shelter.ts";
import { markHomeHung, ownHousesOf } from "../skills/set-home.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import { homeLayout, homeShelterFlow } from "./home-shelter.ts";
import { openDoorway } from "./home-doorway.ts";
import { centre, cellKey, cut, HOME, homeRig, HOUSE, INNER, intercept, LOWER, LOWER_KEY, mocked, OUTER, RECORD, refused, run, said, UPPER, UPPER_KEY, WALLS, withDoorCover, type HomeRig } from "./home-shelter-fixtures.test.ts";
import { doorShut, shutRefusal, type DoorwayCell, type DoorwayHold } from "./home-shut.ts";

const PLAIN = 'dig in with {"skill":"dig_shelter"}';
const BUILD = '{"skill":"build","template":"small-home-europe","own":true,"x":0,"y":64,"z":0}';
const HUNG = 'my small home at x=0 y=64 z=0 has a door: {"skill":"dig_shelter","home":true} stays in it behind the door';
const HOME_STEP: Extract<Step, { skill: "dig_shelter" }> = { skill: "dig_shelter", home: true };
/** A wall beside the doorway. */
const WALL: Position = { x: -1, y: 64, z: 0 };

const LAYOUT = homeLayout(HOME)!;

/** A failed step's words without the resume count the shelter steps end with. */
const words = (result: Parameters<typeof said>[0]) => said(result).replace(/; resumes: \d+(?: \(.*\))?$/u, "");

function answer(r: HomeRig) {
  return shutRefusal(r.runtime, LAYOUT, r.runtime.snapshot, r.runtime.snapshot.inventory, new Set());
}

/** A torch or a snow layer: something that is neither air, a full cube nor a door. */
function put(r: HomeRig, cell: Position, name: string): void {
  r.runtime.blockKindOverrides = { ...r.runtime.blockKindOverrides, [name]: { fullCube: false } };
  r.runtime.world.set(cellKey(cell), name);
}

test("whole walls, an open doorway and two blocks: the home can be shut, on one read of its 28 cells", async () => {
  const r = homeRig();
  assert.equal(await answer(r), null);
  assert.deepEqual(r.runtime.cellsRead.map((cells) => cells.length), [2 + WALLS.length]);
  assert.equal(2 + WALLS.length, 28);
});

// A small home built before the roof covered its door (plan 2027-01-01-small-home-door-roof Task 1) has air over it.
for (const filled of [false, true]) {
  test(`the cell over the door ${filled ? "filled" : "empty"}: the home can be shut, and the read stays at 28 cells`, async () => {
    const r = homeRig();
    if (filled) r.runtime.world.set("0,66,0", "oak_planks");
    const layout = homeLayout({ ...HOME, template: withDoorCover(HOME.template) })!;
    assert.equal(await shutRefusal(r.runtime, layout, r.runtime.snapshot, r.runtime.snapshot.inventory, new Set()), null);
    assert.deepEqual(r.runtime.cellsRead.map((cells) => cells.length), [28]);
  });
}

// The one answer for "is the door shut" that the night menu, the stay and the cover check use (plan
// 2026-12-25-vg1-review-fixes RF1b, review r2 #3): each door half is read, and a state not told is never shut.
test("the door is shut only when a door cell is read and every door cell reads shut", () => {
  const half = (open: boolean | undefined, hold: DoorwayHold = "door"): DoorwayCell => ({ cell: LOWER, name: "oak_door", hold, ...(open !== undefined && { open }) });
  for (const [name, doorway, shut] of [
    ["both halves shut", [half(false), half(false)], true],
    ["one half read, shut", [half(false), half(undefined, "unknown")], true],
    ["one half open", [half(false), half(true)], false],
    ["both halves open", [half(true), half(true)], false],
    ["a half with no state", [half(false), half(undefined)], false],
    ["no door", [half(undefined, "open"), half(undefined, "full")], false],
    ["nothing loaded", [half(undefined, "unknown"), half(undefined, "unknown")], false],
  ] as const) assert.equal(doorShut({ doorway }), shut, name);
});

test("a door in either doorway cell is the refusal; a torch or a snow layer needs a block, as an open cell does", async () => {
  for (const cell of [LOWER, UPPER]) {
    const door = homeRig();
    door.runtime.world.set(cellKey(cell), "oak_door");
    assert.deepEqual(await answer(door), { why: "door" });
  }
  for (const name of ["torch", "snow"]) {
    const two = homeRig();
    put(two, LOWER, name);
    assert.equal(await answer(two), null, `${name}, two blocks`);
    const one = homeRig({ inventory: [{ name: "cobblestone", count: 1 }] });
    put(one, LOWER, name);
    assert.deepEqual(await answer(one), { why: "blocks", short: 1 }, `${name}, one block`);
  }
});

test("a wall open before the step: nothing placed, a doorway shut from outside dug open, the end names the wall, the dig and the build", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  for (const [name, options, digs, walk] of [
    ["inside, the doorway open", {}, [], undefined],
    ["outside, the doorway shut", { closed: true, outside: true }, [UPPER_KEY, LOWER_KEY], cellKey(OUTER)],
  ] as const) {
    const r = homeRig(options);
    r.runtime.world.set(cellKey(WALL), "air");
    const result = await run(clock, r, homeShelterFlow(r.context, HOME));
    assert.equal(result.status, "failed", name);
    assert.equal(words(result), `the wall at -1 64 0 is open; my doorway is open now; ${PLAIN} for tonight; ${BUILD} fills the wall`, name);
    assert.deepEqual([r.places(), r.digs(), r.walks()[0]], [[], digs, walk], name);
  }
});

test("a wall open and the doorway closed: a refused or an always cut dig still ends naming the wall, the dig and the build", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const next = `${PLAIN} for tonight; ${BUILD} fills the wall`;
  const stuck = homeRig({ closed: true });
  stuck.runtime.world.set(cellKey(WALL), "air");
  intercept(stuck, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? refused("the dig was refused") : null));
  assert.equal(words(await run(clock, stuck, homeShelterFlow(stuck.context, HOME))), `the wall at -1 64 0 is open; I could not open my doorway at 0 65 0: the dig was refused; it is still closed; ${next}; either step digs my doorway open first`);
  const taken = homeRig({ closed: true });
  taken.runtime.world.set(cellKey(WALL), "air");
  intercept(taken, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? cut() : null));
  const ended = words(await run(clock, taken, homeShelterFlow(taken.context, HOME)));
  assert.ok(ended.startsWith("my dig was cut; gave up after 4 resumes; ") && ended.endsWith(`; the wall at -1 64 0 is open; ${next}`), ended);
});

test("a door and an open wall: the end names the wall and the build, the door not dug, the home written hung", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  for (const cell of [LOWER, UPPER]) r.runtime.world.set(cellKey(cell), "oak_door");
  r.runtime.world.set(cellKey(WALL), "air");
  let found = 0;
  const result = await run(clock, r, homeShelterFlow({ ...r.context, onDoorFound: () => { found += 1; } }, HOME));
  assert.equal(words(result), `the wall at -1 64 0 is open; ${PLAIN} for tonight; ${BUILD} fills the wall`);
  assert.deepEqual([r.digs(), found], [[], 1]);
});

test("the build step a breach names fills the wall from where the shut-in left her", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig({ inventory: [{ name: "cobblestone", count: 4 }, { name: "oak_planks", count: 8 }] });
  r.runtime.placesBuiltBlocks();
  r.runtime.world.set(cellKey(WALL), "air");
  const ended = await run(clock, r, homeShelterFlow(r.context, HOME));
  const step = stepSchema.parse(JSON.parse(/\{"skill":"build"[^}]*\}/u.exec(said(ended))![0]));
  const place: KnownPlace = { name: RECORD.name, detail: "", own: true, house: { ...HOUSE, dimension: RECORD.dimension } };
  const built = await run(clock, r, runStep(step, contextFor(r.runtime, { body: r.context.body, ownHouses: () => [place], home: () => RECORD })), 3_600_000, 1_000);
  assert.notEqual(r.runtime.world.get(cellKey(WALL)), "air", said(built));
});

test("water in the doorway is not dug: the block goes straight into it", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  put(r, LOWER, "water");
  r.dayAt(20);
  const result = await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.equal(result.status, "done", said(result));
  assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
  assert.deepEqual(r.digs(), [UPPER_KEY, LOWER_KEY], "the doorway's two blocks at day, nothing before");
});

test("a door standing in the doorway: the home is hung, written so, and the door is neither shut over nor dug, from inside or from outside", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  for (const [name, outside] of [["inside", false], ["outside", true]] as const) {
    const r = homeRig({ outside });
    for (const cell of [LOWER, UPPER]) r.runtime.world.set(cellKey(cell), "oak_door");
    let found = 0;
    const result = await run(clock, r, homeShelterFlow({ ...r.context, onDoorFound: () => { found += 1; } }, HOME));
    assert.equal(result.status, "failed", name);
    assert.equal(words(result), HUNG, name);
    assert.deepEqual([r.places(), r.digs()], [[], []], name);
    assert.equal(r.blockAt(LOWER), "oak_door", name);
    assert.equal(found, 1, name);
  }
});

test("a door hung while she is shut in: the shut-in ends as for a hung home, the door not dug", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  let found = 0;
  clock.after(20, () => { for (const cell of [LOWER, UPPER]) r.runtime.world.set(cellKey(cell), "oak_door"); });
  const result = await run(clock, r, homeShelterFlow({ ...r.context, onDoorFound: () => { found += 1; } }, HOME));
  assert.equal(words(result), HUNG);
  assert.deepEqual(r.digs(), []);
  assert.equal(found, 1);
});

test("digging the doorway open leaves a door as it hangs", async () => {
  const r = homeRig();
  for (const cell of [LOWER, UPPER]) r.runtime.world.set(cellKey(cell), "oak_door");
  assert.equal(await openDoorway(r.context, (tool, input) => r.context.body.act(tool, input, "test", {}), LAYOUT), null);
  assert.deepEqual(r.digs(), []);
});

/** A learned note of the small home's house. */
const NOTE: KnownPlace = { name: "the house you built", detail: "door 0 64 0 facing north", own: true, house: { ...HOUSE, dimension: RECORD.dimension } };

test("the dig_shelter step writes the door it finds into the home record", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig({ clock: { phase: "night", minutesUntilChange: 5, timeOfDay: 13_000 } });
  for (const cell of [LOWER, UPPER]) r.runtime.world.set(cellKey(cell), "oak_door");
  let home: HomeRecord = RECORD;
  const places: KnownPlace[] = [];
  const context = contextFor(r.runtime, { body: r.context.body, home: () => home, setHome: (kept) => { home = kept; }, ownHouses: () => ownHousesOf([NOTE], home), remember: (kept) => { places.push(kept); } });
  const result = await run(clock, r, digShelter(context, HOME_STEP), 120_000, 1_000);
  assert.equal(words(result), HUNG);
  // The note of the home is not listed beside the record (`ownHousesOf`), so the record alone is written.
  assert.deepEqual([home.house.hung, places], [true, []]);
});

test("a door found in a small home that is not the home is written in its place", () => {
  const far = { x: 50, y: 64, z: 0 };
  const elsewhere: HomeRecord = { ...RECORD, door: far, house: { ...HOUSE, door: far } };
  const places: KnownPlace[] = [];
  markHomeHung({ home: () => elsewhere, setHome: () => assert.fail("the home's house has no door found"), ownHouses: () => ownHousesOf([NOTE], elsewhere), remember: (kept) => { places.push(kept); } }, HOUSE.door, RECORD.dimension);
  assert.deepEqual(places.map((kept) => [kept.name, kept.house?.hung]), [[NOTE.name, true]]);
});

test("a torch or a snow layer in the lower cell is dug before the doorway is shut; a refused dig names the plain step", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  for (const name of ["torch", "snow"]) {
    const r = homeRig();
    put(r, LOWER, name);
    r.dayAt(20);
    const result = await run(clock, r, homeShelterFlow(r.context, HOME));
    assert.equal(result.status, "done", said(result));
    assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY], name);
    assert.deepEqual(r.digs(), [LOWER_KEY, UPPER_KEY, LOWER_KEY], `${name}: cleared first, the doorway dug open at day`);

    const stuck = homeRig();
    put(stuck, LOWER, name);
    intercept(stuck, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? refused("the dig was refused") : null));
    const failed = await run(clock, stuck, homeShelterFlow(stuck.context, HOME));
    assert.equal(words(failed), `could not clear my doorway at 0 64 0: the dig was refused; ${PLAIN} instead`, name);
    assert.deepEqual(stuck.places(), [], name);
  }
});

test("a dig cut while the doorway is cleared is sent again, then the doorway is shut", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  put(r, LOWER, "torch");
  let cuts = 1;
  intercept(r, (tool, input) => (tool === "raw_action" && input.operation === "dig" && cuts-- > 0 ? cut() : null));
  r.dayAt(200);
  const result = await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.equal(result.status, "done", said(result));
  assert.match(said(result), /resumes: 1 \(my dig was cut/u);
  assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
});

test("a shut-in begun by day ends naming the dig with minutes", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const byDay = 'dig in with {"skill":"dig_shelter","minutes":<1-15>}';
  for (const [name, options, prepare, ending] of [
    ["a wall open", {}, (r: HomeRig) => { r.runtime.world.set(cellKey(WALL), "air"); }, `the wall at -1 64 0 is open; my doorway is open now; ${byDay} for now; ${BUILD} fills the wall`],
    ["blocks short", { inventory: [] as { name: string; count: number }[] }, () => {},`missing 2 full blocks to shut my doorway (I carry 0); ${byDay} instead`],
    ["a zombie in the room", { closed: true }, (r: HomeRig) => { r.runtime.snapshot = { ...r.runtime.snapshot, hostiles: [{ name: "zombie", position: centre(INNER) }] }; }, `hostile zombie is in my small home; my doorway is open now; ${byDay} instead`],
    ["a door hung", {}, (r: HomeRig) => { for (const cell of [LOWER, UPPER]) r.runtime.world.set(cellKey(cell), "oak_door"); }, 'my small home at x=0 y=64 z=0 has a door: {"skill":"dig_shelter","home":true,"minutes":<1-15>} stays in it behind the door'],
  ] as const) {
    const r = homeRig(options);
    prepare(r);
    assert.equal(words(await run(clock, r, homeShelterFlow({ ...r.context, dayCame: async () => true }, HOME, { minutes: 5 }))), ending, name);
  }
});

test("the dig_shelter step shuts a home recorded hung whose door is gone, and no record or note says hung", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  let home: HomeRecord = { ...RECORD, house: { ...HOUSE, hung: true } };
  const far: KnownPlace = { ...NOTE, house: { ...NOTE.house!, hung: true } };
  const places: KnownPlace[] = [];
  const context = contextFor(r.runtime, { body: r.context.body, home: () => home, setHome: (kept) => { home = kept; }, ownHouses: () => [far], remember: (kept) => { places.push(kept); } });
  // Day comes as the first block goes into the doorway: she is shut in, then opens it again.
  intercept(r, (tool, input) => {
    if (tool === "raw_action" && input.operation === "place") r.runtime.snapshot = { ...r.runtime.snapshot, clock: { phase: "day", minutesUntilChange: 5, timeOfDay: 1_000 } };
    return null;
  });
  const result = await run(clock, r, digShelter(context, HOME_STEP), 120_000, 1_000);
  assert.equal(result.status, "done", said(result));
  assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
  assert.deepEqual([home.house.hung, places.map((kept) => kept.house?.hung)], [undefined, [undefined]]);
});

test("someone in the home with the doorway shut: every end names the plain dig, a refused dig too", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const zombie = (r: HomeRig) => { r.runtime.snapshot = { ...r.runtime.snapshot, hostiles: [{ name: "zombie", position: centre(INNER) }] }; };
  const out = homeRig({ closed: true });
  zombie(out);
  assert.equal(words(await run(clock, out, homeShelterFlow(out.context, HOME))), `hostile zombie is in my small home; my doorway is open now; ${PLAIN} instead`);
  const stuck = homeRig({ closed: true });
  zombie(stuck);
  intercept(stuck, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? refused("the dig was refused") : null));
  assert.equal(words(await run(clock, stuck, homeShelterFlow(stuck.context, HOME))), `hostile zombie is in my small home; I could not open my doorway at 0 65 0: the dig was refused; it is still closed; ${PLAIN}, which digs my doorway open first`);
});

test("a way in refused at the dig names the plain dig", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig({ closed: true, outside: true });
  intercept(r, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? refused("the dig was refused") : null));
  assert.equal(words(await run(clock, r, homeShelterFlow(r.context, HOME))), `could not open my doorway at 0 65 0: the dig was refused; it is still closed; ${PLAIN} instead`);
});

test("a morning dig refused, or cut past the resume bound, says the next walking step opens the doorway", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const day = { phase: "day", minutesUntilChange: 5, timeOfDay: 1_000 } as const;
  const ends = () => true;
  const refusedRig = homeRig({ inventory: [], closed: true, clock: day });
  intercept(refusedRig, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? refused("the dig was refused") : null));
  const refusedEnd = await run(clock, refusedRig, homeShelterFlow(refusedRig.context, HOME, { minutes: 1 }, ends));
  assert.equal(words(refusedEnd),"the time in my small home ended but I could not open my doorway at 0 65 0: the dig was refused; it is still closed; my next walking step digs it open first");

  const cutRig = homeRig({ inventory: [], closed: true, clock: day });
  intercept(cutRig, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? cut() : null));
  const cutEnd = await run(clock, cutRig, homeShelterFlow(cutRig.context, HOME, { minutes: 1 }, ends));
  assert.match(said(cutEnd), /gave up after 4 resumes; now at 0 64 1; my next walking step digs my doorway open first/u);
  assert.doesNotMatch(said(cutEnd), /dig_shelter/u, "by day the plain dig without minutes is refused");
});
