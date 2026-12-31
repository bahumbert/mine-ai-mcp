// A new house of the bot's own keeps its distance from another's land: the nearest site a refusal names, its height, and the
// words when there is none (plan 2026-12-23-collab-s1c-zone-known Task 4b-2, spec D8 "Home sites").
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { buildStepIn } from "../carried-now-note.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillContext, type UnfinishedHouse } from "../skills.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const HOUSE = { skill: "build", structure: "house", size: "small" } as const;
const ASKED = { ...HOUSE, x: 0, y: 64, z: 0 } as const;
const AYLA_DOOR: Position = { x: 0, y: 64, z: 0 };
const KEPT = "the nearest site clear of them and 60 free blocks from another's land has its door";

/** A bot at 0.5 64 0.5; with nothing carried, a build past the site check stops at its first stage's shortfall. */
function botAtOrigin(inventory: FakeRuntime["snapshot"]["inventory"] = []): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory };
  return runtime;
}

const tom = (runtime: FakeRuntime, extra: Partial<SkillContext> = {}) => contextFor(runtime, { style: "medieval", self: "Tom", ...extra });

const detailText = (result: Awaited<ReturnType<typeof runStep>>): string => result.status === "stopped" ? "stopped" : result.detail ?? "";
const detailOf = async (step: Parameters<typeof runStep>[0], context: SkillContext): Promise<string> => detailText(await runStep(step, context));

/** The build passes the site check: nothing carried, so it stops at the first stage's shortfall before any write. */
async function assertStarts(step: Parameters<typeof runStep>[0], context: SkillContext): Promise<void> {
  const detail = await detailOf(step, context);
  assert.doesNotMatch(detail, /^the site of/u, detail);
  assert.match(detail, /get_items/u, detail);
}

/** A box of another's that is no plot row: a base only when `seen`. */
function box(owner: string, min: Position, max: Position, extra: Partial<ProtectedArea> = {}): ProtectedArea {
  return { regionId: 99, label: "box", owner, min, max, dimension: "overworld", ...extra };
}

/** Ayla's home rows on `doors`, each a land of its own. */
function aylaHomes(runtime: FakeRuntime, doors: readonly (readonly [number, number])[]): void {
  for (const [x, z] of doors) runtime.seedLand({ home: { x, y: 64, z }, owner: "Ayla" });
}

/** A door every 80 blocks around the asked one: every home plot within 126 blocks lies too close to one. */
const AYLA_ALL_AROUND = [[75, 0], [-80, 0], [0, 80], [0, -80], [80, 80], [80, -80], [-80, 80], [-80, -80]] as const;

test("a given site 5 free blocks from a seen land, or sharing a side with it, is built: the distance binds only the search", async () => {
  for (const centre of [26, 21]) {
    const runtime = botAtOrigin();
    runtime.seedLand({ home: { x: centre, y: 64, z: 0 }, owner: "Ayla", seen: true });
    await assertStarts(ASKED, tom(runtime));
  }
});

/** Ayla's home 30 blocks east of the bot: clear of it where it stands, but closer than the distance kept. */
const AYLA_NEAR: Position = { x: 30, y: 64, z: 0 };
const MOVED = `not built where you stood: "Ayla"'s land lies 30 blocks east of that spot, and a house of yours keeps 60 free blocks from it`;

function besideAyla(inventory: FakeRuntime["snapshot"]["inventory"] = []): FakeRuntime {
  const runtime = botAtOrigin(inventory);
  runtime.seedLand({ home: AYLA_NEAR, owner: "Ayla", seen: true });
  return runtime;
}

test("an own new house that names no site keeps its distance from another's land too, and says why it is not where the bot stands (run Z3)", async () => {
  const built = await runStep(HOUSE, tom(besideAyla(SMALL_MEDIEVAL_HOUSE)));
  assert.equal(built.status, "done", JSON.stringify(built));
  const door = /door at x=(-?\d+) y=64 z=(-?\d+)/u.exec(detailText(built))!;
  assert.ok(Math.max(Math.abs(Number(door[1]) - AYLA_NEAR.x), Math.abs(Number(door[2]) - AYLA_NEAR.z)) >= 81, detailText(built));
  assert.ok(detailText(built).endsWith(`; ${MOVED}`), detailText(built));
  // Short of blocks, a house or a starter: the step to repeat names the door taken, never the spot the bot stands on.
  for (const step of [HOUSE, { skill: "build", structure: "house", template: "small-home-europe", own: true }] as const) {
    const short = await detailOf(step, tom(besideAyla()));
    assert.match(short, /"x":-\d+,/u, short);
    assert.ok(short.endsWith(`; ${MOVED}`), short);
  }
});

test("an own house that names no site stays where the bot stands far enough from another's land, and at night; with no site it is refused", async () => {
  const far = botAtOrigin();
  far.seedLand({ home: { x: 100, y: 64, z: 0 }, owner: "Ayla", seen: true });
  const dark = besideAyla();
  dark.snapshot = { ...dark.snapshot, clock: { phase: "night", minutesUntilChange: 5 } };
  // The shelter night begins at dusk, before the game's night: a walk to a far site would end in the dark.
  const dusk = besideAyla();
  dusk.snapshot = { ...dusk.snapshot, clock: { phase: "day", minutesUntilChange: 0.5, timeOfDay: 12_400 } };
  assert.match(await detailOf(HOUSE, tom(far)), /"x":0,"y":64,/u);
  for (const runtime of [dark, dusk]) {
    runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL_HOUSE };
    const detail = await detailOf(HOUSE, tom(runtime));
    assert.doesNotMatch(detail, /not built where you stood/u);
    assert.match(detail, /door at x=0 y=64 z=2/u);
  }
  const around = botAtOrigin();
  aylaHomes(around, AYLA_ALL_AROUND);
  const refused = await detailOf(HOUSE, tom(around));
  assert.ok(refused.startsWith("the site of a ") && refused.endsWith(`no site within 126 blocks is both clear and 60 free blocks from another's land: "Ayla"'s lies 75 blocks east; walk away from it and build there`), refused);
});

test("an own house that names no site, whose site found has no ground read, is told to walk there first", async () => {
  const runtime = besideAyla();
  for (let y = 48; y <= 80; y += 1) runtime.world.set(`-51,${y},2`, "unloaded");
  const detail = await detailOf(HOUSE, tom(runtime));
  assert.match(detail, /too close to another's land; the nearest site clear of them and 60 free blocks from another's land has its door .*\(height not read\): walk there with go_to -\d+ -?\d+, then send build without coordinates$/u);
});

test("an own house whose site found has water or lava at its door is refused with no coordinates, and nothing is built", async () => {
  for (const [liquid, held] of [["water", "water"], ["lava", "lava"], ["seagrass", "water"]] as const) {
    const runtime = besideAyla(SMALL_MEDIEVAL_HOUSE);
    // The ground under the liquid is read as the door's height: the sea or lava bed. Seagrass is no solid block.
    runtime.blockKindOverrides = { seagrass: { solid: false, fullCube: false } };
    runtime.world.set("-51,55,2", "stone");
    for (let y = 56; y <= 63; y += 1) runtime.world.set(`-51,${y},2`, held);
    runtime.world.set("-51,56,2", liquid);
    if (held === "water") runtime.waterCells.add("-51,56,2");
    const detail = await detailOf(HOUSE, tom(runtime));
    assert.match(detail, new RegExp(`too close to another's land; the nearest site clear of them and 60 free blocks from another's land, 51 blocks west, is under a liquid: walk away from "Ayla"'s land and build there$`, "u"));
    assert.deepEqual(runtime.submitted.filter((call) => call.tool === "build_structure"), [], liquid);
  }
});

const STARTER = { skill: "build", structure: "house", template: "small-home-europe", own: true } as const;

/** The same bot in the evening of the shelter night: dusk, the game's day still on. */
function atDusk(runtime: FakeRuntime): FakeRuntime {
  runtime.snapshot = { ...runtime.snapshot, clock: { phase: "day", minutesUntilChange: 0.5, timeOfDay: 12_400 } };
  return runtime;
}

/** The next day, the bot where it was, carrying `inventory`. */
function nextMorning(runtime: FakeRuntime, inventory: FakeRuntime["snapshot"]["inventory"]): FakeRuntime {
  runtime.snapshot = { ...runtime.snapshot, clock: { phase: "day", minutesUntilChange: 8, timeOfDay: 1_000 }, inventory };
  return runtime;
}

/** The build step `detail` quotes, as the model sends it. */
const quotedStep = (detail: string) => stepSchema.parse(JSON.parse(buildStepIn(detail)!));

test("a build refused for blocks near another's land names no coordinates, and the step it quotes is judged by the rule of its moment (run Z3)", async () => {
  for (const step of [HOUSE, STARTER]) {
    const runtime = atDusk(besideAyla());
    const short = await detailOf(step, tom(runtime));
    assert.doesNotMatch(short, /"[xyz]":|x=-?\d/u, short);
    assert.ok(short.includes("} (add no coordinates) again"), short);
    const again = quotedStep(short);
    // Sent again at once, still in the shelter night: it is built where the bot stands.
    runtime.snapshot = { ...runtime.snapshot, inventory: SMALL_MEDIEVAL_HOUSE };
    const tonight = await runStep(again, tom(runtime));
    assert.equal(tonight.status, "done", JSON.stringify(tonight));
    assert.match(detailText(tonight), /door at x=0 y=64 z=2/u);
    // Sent again the next morning: it stands far enough from that land.
    const morning = await runStep(again, tom(nextMorning(atDusk(besideAyla()), SMALL_MEDIEVAL_HOUSE)));
    assert.equal(morning.status, "done", JSON.stringify(morning));
    const door = /door at x=(-?\d+) y=64 z=(-?\d+)/u.exec(detailText(morning))!;
    assert.ok(Math.max(Math.abs(Number(door[1]) - AYLA_NEAR.x), Math.abs(Number(door[2]) - AYLA_NEAR.z)) >= 81, detailText(morning));
    assert.ok(detailText(morning).endsWith(`; ${MOVED}`), detailText(morning));
    // With no site in reach the next morning, it is refused with the reason.
    const around = nextMorning(besideAyla(), SMALL_MEDIEVAL_HOUSE);
    aylaHomes(around, AYLA_ALL_AROUND);
    const refused = await detailOf(again, tom(around));
    assert.match(refused, /no site within 126 blocks is both clear and 60 free blocks from another's land/u, refused);
  }
});

test("a preparation that fails and puts an older note back quotes no coordinates code chose", async () => {
  const runtime = atDusk(besideAyla([...SMALL_MEDIEVAL_HOUSE, { name: "wooden_shovel", count: 1 }]));
  runtime.world.set("1,64,2", "grass_block");
  runtime.failNext.build_structure = { error: "[BUILD_STOPPED] A fight interrupted the build." };
  const old: UnfinishedHouse = { kind: "small europe home", template: "small-home-europe", family: "europe", site: { door: { x: 500, y: 64, z: 500 }, facing: "north" }, part: 1, prepared: true, materials: {}, owner: "Tom", dimension: "overworld" };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: old };
  const detail = await detailOf(HOUSE, tom(runtime, { building }));
  assert.ok(detail.startsWith("could not prepare the site of a small medieval house: "), detail);
  assert.equal(building.unfinished, old);
  assert.ok(detail.endsWith("} (add no coordinates) tries again"), detail);
});

test("an own house whose planned door is under water names no coordinates", async () => {
  const runtime = botAtOrigin();
  runtime.waterCells.add("0,64,2");
  const short = await detailOf(HOUSE, tom(runtime));
  assert.ok(short.includes("} (add no coordinates) again"), short);
});

test("inside a village, beside a member, with coordinates of the model's own, and once a build is begun, the step names them", async () => {
  const village = atDusk(besideAyla());
  village.areas.push(box("Ayla", { x: 41, y: 60, z: -10 }, { x: 61, y: 70, z: 10 }, { regionId: 50, village: true }));
  for (const [step, runtime] of [[HOUSE, village], [STARTER, village], [ASKED, atDusk(besideAyla())]] as const) {
    const short = await detailOf(step, tom(runtime));
    assert.match(short, /"x":0,"y":64,/u, short);
    assert.doesNotMatch(short, /add no coordinates/u, short);
  }
  // Begun near another's land (parts refused): the house keeps its place, and its resume step names it.
  const begun = atDusk(besideAyla(SMALL_MEDIEVAL_HOUSE));
  begun.failures.build_structure = "[BUILD_STOPPED] The build stopped: no progress in two passes.";
  const detail = await detailOf(HOUSE, tom(begun, { building: { unfinished: null } }));
  assert.match(detail, /"x":0,"y":64,"z":2\b.*resumes it/u, detail);
});

test("a small home's site that cannot be read, near another's land, is not named", async () => {
  const runtime = atDusk(besideAyla());
  runtime.world.set("0,63,2", "unloaded");
  const detail = await detailOf(STARTER, tom(runtime));
  assert.ok(detail.startsWith("the blocks of the site of a small europe home could not all be read: {"), detail);
  assert.ok(detail.endsWith("} (add no coordinates) tries again"), detail);
});

test("a taken spot near another's land is told without its coordinates, and the clear site it names is taken as given", async () => {
  const clash = botAtOrigin();
  clash.seedLand({ home: { x: 19, y: 64, z: 0 }, owner: "Ayla", seen: true });
  const plot = await detailOf(HOUSE, tom(clash));
  assert.match(plot, /^the site of a small medieval house: its home plot would overlap #1 "home" \(owned by "Ayla"\)/u);
  assert.doesNotMatch(plot, /x=0 y=64 z=2/u, plot);
  assert.match(plot, /at x=-62 y=64 z=\d+: build there with those coordinates/u, plot);

  const held = besideAyla();
  held.areas.push(box("Bob", { x: -2, y: 60, z: -2 }, { x: 2, y: 70, z: 8 }));
  const taken = await detailOf(HOUSE, tom(held));
  assert.match(taken, /^the site of a small medieval house overlaps protected area/u, taken);
  assert.doesNotMatch(taken, /x=0 y=64 z=2/u, taken);
});

test("a clear site under water is not named by a taken spot's refusal, for a house of the bot's own or for another's", async () => {
  for (const extra of [{}, { for: "Ayla" }] as const) {
    const runtime = botAtOrigin();
    runtime.seedLand({ home: AYLA_DOOR, owner: "Ayla" });
    const dry = await detailOf({ ...ASKED, ...extra }, tom(runtime));
    const at = /at x=(-?\d+) y=64 z=(-?\d+): build there/u.exec(dry)!;
    runtime.waterCells.add(`${at[1]},64,${at[2]}`);
    const wet = await detailOf({ ...ASKED, ...extra }, tom(runtime));
    assert.doesNotMatch(wet, /at x=-?\d+ y=64 z=-?\d+: build there/u, wet);
    assert.match(wet, /is under a liquid: walk on to dry ground and send build with no coordinates/u, wet);
  }
});

test("while a move to a partner is pending and they are away, the partner's land keeps no distance", async () => {
  const detail = await detailOf(HOUSE, tom(besideAyla(), { villageMove: { pendingMove: () => ({ partner: "Ayla", partnerOnline: false }) } as never }));
  assert.match(detail, /"x":0,"y":64,/u, detail);
  assert.doesNotMatch(detail, /not built where you stood/u);
});

// Review S1: the taken spot's search kept the partner's distance, and sent the mover 60 blocks from them.
test("a taken spot beside the partner of a pending move who is away names a site next to their land, and that build is finished", async () => {
  for (const centre of [19, 5]) {
    const runtime = botAtOrigin(SMALL_MEDIEVAL_HOUSE);
    runtime.seedLand({ home: { x: centre, y: 64, z: 0 }, owner: "Ayla", seen: true });
    const context = tom(runtime, { villageMove: { pendingMove: () => ({ partner: "Ayla", partnerOnline: false }) } as never });
    const detail = await detailOf(HOUSE, context);
    // At 19 only the home plots clash; at 5 the spot is on their house's area.
    assert.match(detail, /(its home plot would overlap|overlaps protected area) #1 "home" \(owned by "Ayla"\)/u, detail);
    assert.doesNotMatch(detail, /60 free blocks/u, detail);
    const at = /at x=(-?\d+) y=64 z=(-?\d+): build there/u.exec(detail);
    assert.ok(at, detail);
    // Beside them: clear of their 21 x 21 plot, and no further than one plot from it.
    const apart = Math.max(Math.abs(Number(at[1]) - centre), Math.abs(Number(at[2])));
    assert.ok(apart >= 21 && apart <= 42, detail);
    const built = await runStep({ ...HOUSE, x: Number(at[1]), y: 64, z: Number(at[2]) }, context);
    assert.equal(built.status, "done", JSON.stringify(built));
  }
});

test("near another's land, a house for another player stays where the bot stands, and a taken spot keeps its own refusal", async () => {
  const theirs = await detailOf(HOUSE, tom(besideAyla(), { requester: "Bob" }));
  assert.match(theirs, /"x":0,"y":64,/u, theirs);
  assert.doesNotMatch(theirs, /not built where you stood/u);
  const runtime = besideAyla();
  runtime.areas.push(box("Bob", { x: -2, y: 60, z: -2 }, { x: 2, y: 70, z: 8 }));
  const taken = await detailOf(HOUSE, tom(runtime));
  assert.match(taken, /overlaps protected area/u, taken);
});

test("a site asked on Ayla's door names the nearest door 60 free blocks from that land, and a build there is finished", async () => {
  const runtime = botAtOrigin(SMALL_MEDIEVAL_HOUSE);
  runtime.seedLand({ home: AYLA_DOOR, owner: "Ayla" });
  const detail = await detailOf(ASKED, tom(runtime));
  assert.ok(detail.endsWith(`; ${KEPT} 81 blocks west of this one's door, at x=-81 y=64 z=0: build there with those coordinates`), detail);
  const built = await runStep({ ...ASKED, x: -81 }, tom(runtime));
  assert.equal(built.status, "done", JSON.stringify(built));
});

test("Ayla's farms push the named door past the land they make: 17 east, west, north and south, then the four corners too", async () => {
  const sides = [{ x: 17, y: 64, z: 0 }, { x: -17, y: 64, z: 0 }, { x: 0, y: 64, z: -17 }, { x: 0, y: 64, z: 17 }];
  const corners = [{ x: 17, y: 64, z: 17 }, { x: -17, y: 64, z: 17 }, { x: 17, y: 64, z: -17 }, { x: -17, y: 64, z: -17 }];
  for (const [farms, at] of [[sides, "x=-81 y=64 z=-77"], [[...sides, ...corners], "x=-94 y=64 z=0"]] as const) {
    const runtime = botAtOrigin();
    runtime.seedLand({ home: AYLA_DOOR, farms, owner: "Ayla" });
    const detail = await detailOf(ASKED, tom(runtime));
    assert.ok(detail.includes(`${KEPT} `) && detail.includes(`at ${at}: build there`), detail);
  }
});

/** The named door's column (-81, 0), as the fake's box read answers it, with cells `from`..`to` set to `name`. */
function column(runtime: FakeRuntime, from: number, to: number, name: string): void {
  for (let y = from; y <= to; y += 1) runtime.world.set(`-81,${y},0`, name);
}

for (const [ground, set] of [
  ["26 higher", (runtime: FakeRuntime) => column(runtime, 64, 89, "dirt")],
  ["26 lower", (runtime: FakeRuntime) => column(runtime, 38, 63, "air")],
  ["not read", (runtime: FakeRuntime) => column(runtime, 48, 80, "unloaded")],
] as const) {
  test(`a named door whose ground is ${ground} is told by x and z only, and go_to there then build starts`, async () => {
    const runtime = botAtOrigin();
    runtime.seedLand({ home: AYLA_DOOR, owner: "Ayla" });
    set(runtime);
    const detail = await detailOf(ASKED, tom(runtime));
    assert.ok(detail.endsWith(`; ${KEPT} 81 blocks west of this one's door, at x=-81 z=0 (height not read): walk there with go_to -81 0, then send build without coordinates`), detail);
    const walked = await runStep({ skill: "go_to", x: -81, z: 0 }, tom(runtime));
    assert.equal(walked.status, "done", JSON.stringify(walked));
    await assertStarts(HOUSE, tom(runtime));
  });
}

test("ground one row under the top of the range searched is told with its height, ground at the top row is not", async () => {
  for (const [top, at] of [[79, "at x=-81 y=80 z=0: build there"], [80, "at x=-81 z=0 (height not read)"]] as const) {
    const runtime = botAtOrigin();
    runtime.seedLand({ home: AYLA_DOOR, owner: "Ayla" });
    column(runtime, 64, top, "dirt");
    const detail = await detailOf(ASKED, tom(runtime));
    assert.ok(detail.includes(at), detail);
  }
});

test("with no site within 126 blocks, the refusal names the land nearest the asked plot: how far and which way, or that the site is on it", async () => {
  const none = "no site within 126 blocks is both clear and 60 free blocks from another's land: ";
  const around = botAtOrigin();
  aylaHomes(around, AYLA_ALL_AROUND);
  around.areas.push(box("Ayla", { x: -10, y: 60, z: -10 }, { x: 10, y: 70, z: 10 }));
  const far = await detailOf(ASKED, tom(around));
  assert.ok(far.endsWith(`; ${none}"Ayla"'s lies 75 blocks east; walk away from it and build there`), far);
  const asked = await detailOf({ ...ASKED, own: true }, tom(around, { requester: "Bob" }));
  assert.ok(asked.endsWith(`; ${none}"Ayla"'s lies 75 blocks east; give the order up saying why: Bob hears your reason, or walk away from it and build there`), asked);

  const on = botAtOrigin();
  on.areas.push(box("Ayla", { x: -150, y: 40, z: -150 }, { x: 150, y: 90, z: 150 }, { seen: true }));
  const detail = await detailOf(ASKED, tom(on));
  assert.ok(detail.endsWith(`; ${none}this site is on "Ayla"'s land; walk off it and look again`), detail);
});

test("a home plot that would overlap another's seen land names the nearest door 60 free blocks away, and that build starts", async () => {
  const runtime = botAtOrigin();
  runtime.seedLand({ home: { x: 19, y: 64, z: 0 }, owner: "Ayla", seen: true });
  const detail = await detailOf(ASKED, tom(runtime));
  assert.match(detail, /its home plot would overlap #1 "home" \(owned by "Ayla"\)/u);
  assert.ok(detail.endsWith(`; ${KEPT} 63 blocks west, at x=-62 y=64 z=0: build there with those coordinates, or ask whoever asked you`), detail);
  await assertStarts({ ...ASKED, x: -62 }, tom(runtime));
});

test("a home plot over the bot's own home with no site clear of another's lands says which land and the way off", async () => {
  const runtime = botAtOrigin();
  runtime.seedLand({ home: { x: 19, y: 64, z: 0 }, owner: "Tom" });
  aylaHomes(runtime, AYLA_ALL_AROUND);
  const detail = await detailOf(ASKED, tom(runtime));
  assert.ok(detail.endsWith(`; no site within 126 blocks is both clear and 60 free blocks from another's land: "Ayla"'s lies 75 blocks east; ask whoever asked you, or walk away from it and build there`), detail);
});

test("a house for another player beside that player's land is told today's site: the distance is for the bot's own house", async () => {
  const runtime = botAtOrigin();
  runtime.seedLand({ home: AYLA_DOOR, owner: "Tom" });
  const detail = await detailOf({ ...ASKED, for: "Tom" }, contextFor(runtime, { style: "medieval", self: "Ayla" }));
  assert.ok(detail.endsWith("; the nearest site clear of them has its door 13 blocks south of this one's door, at x=0 y=64 z=13: build there with those coordinates"), detail);
});

test("with no base of others (a village row, another dimension's seen row, a plain box) the words stay today's, within 32", async () => {
  const runtime = botAtOrigin();
  runtime.areas.push(box("Ayla", { x: -150, y: 40, z: -150 }, { x: 150, y: 90, z: 150 }));
  runtime.areas.push(box("Ayla", { x: -10, y: 60, z: -10 }, { x: 10, y: 70, z: 10 }, { regionId: 2, seen: true, dimension: "the_nether" }));
  runtime.areas.push(box("Ayla", { x: -10, y: 60, z: -10 }, { x: 10, y: 70, z: 10 }, { regionId: 3, seen: true, village: true }));
  const detail = await detailOf(ASKED, tom(runtime));
  assert.ok(detail.endsWith("; no site clear of protected areas within 32 blocks: build somewhere else"), detail);
});
