// A farm on the village (plan 2026-12-23-collab-s1-move-in Task 7): another member's farm is tended only, never protected or
// made over; a member's bare plot is not offered; a farm note on the land a moved home left is no farm of the bot's here.
import assert from "node:assert/strict";
import test from "node:test";
import { PLOT_CONTACT, plotBox, sharedSide } from "../../../src/world/plots.ts";
import type { Step } from "../actions.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { prepareGoalInput } from "../agent/goal-input.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { plotStepNotice } from "../land/plot-step-notice.ts";
import { ownPlots } from "../land/plots.ts";
import type { KnownFarm } from "../memory.ts";
import type { HomeRecord, WorkInput } from "../mind.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { freeHouseRoom, warehouseRoom } from "../village/village-site.ts";
import { homeAt } from "../village/village-fixtures.test.ts";
import { whenFull } from "./farm-growth.ts";
import { keptFarmsText } from "./farm-take-up.ts";
import type { FarmSize } from "./plot.ts";

const DIM = "minecraft:overworld";
const DOOR: Position = { x: 0, y: 64, z: 0 };
const FARM: Position = { x: 17, y: 63, z: 0 };
const NEW_DOOR: Position = { x: 200, y: 64, z: 0 };
/** The home after a move: the house built at NEW_DOOR. */
const MOVED: HomeRecord = { name: "new home", door: NEW_DOOR, facing: "south", dimension: "overworld", min: { x: 196, y: 63, z: -8 }, max: { x: 204, y: 70, z: 0 }, house: { size: "small", style: "medieval", door: NEW_DOOR, facing: "south", materials: { wall: "dirt" } }, moved: true };
const THEO = "Theo";
const CARRIED = [{ name: "stone_hoe", count: 1 }, { name: "wooden_shovel", count: 1 }, { name: "wheat_seeds", count: 20 }, { name: "water_bucket", count: 1 }, { name: "dirt", count: 32 }];
const SOURCES = {
  wheat_seeds: [{ block: "wheat", chance: 0.5, planted: true, seed: "wheat_seeds" }],
  wheat: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }],
};

/** A bot on flat dirt at `position` with its own land: a home plot on `door`, and the farms `farms` (own plots, noted or not). */
function runtimeAt(position: Position, land: { home: Position; farms?: readonly Position[] } = { home: DOOR }): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.dropSources = SOURCES;
  runtime.snapshot = { ...runtime.snapshot, position, inventory: CARRIED };
  runtime.seedLand(land);
  return runtime;
}

/** A planted field of 5x5 around `centre`: farmland under wheat, water in the middle. */
function field(runtime: FakeRuntime, centre: Position, size: FarmSize = 5): void {
  const half = (size - 1) / 2;
  for (let dx = -half; dx <= half; dx += 1) for (let dz = -half; dz <= half; dz += 1) {
    const isMiddle = dx === 0 && dz === 0;
    runtime.world.set(`${centre.x + dx},${centre.y},${centre.z + dz}`, isMiddle ? "water" : "farmland");
    runtime.world.set(`${centre.x + dx},${centre.y + 1},${centre.z + dz}`, isMiddle ? "air" : "wheat");
  }
}

/** Another member's farm plot at `centre` on the land of the bot's home (the plot shares its land id), with no field yet. */
function theoFarm(runtime: FakeRuntime, centre: Position): ProtectedArea {
  const home = runtime.areas.find((area) => area.plot?.kind === "home");
  assert.ok(home, "the bot has a home plot");
  const box = plotBox("farm", centre);
  return { regionId: 101, label: `${THEO}'s farm`, owner: THEO, min: box.min, max: box.max, plot: { kind: "farm", centre }, landId: home.landId ?? home.regionId, dimension: DIM, village: true };
}

const note = (centre: Position): KnownFarm => ({ crop: "wheat_seeds", size: 5, centre, madeAt: "t0", tendedAt: "t0", state: { planted: 8, ripe: 0, empty: 0 } });

/** One step by the bot "self" (the farms it keeps are `farms`; `extra` replaces its context's parts). */
async function farmAs(runtime: FakeRuntime, step: Step, farms: KnownFarm[] = [], extra: Partial<SkillContext> = {}): Promise<SkillResult> {
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "self", farms, rememberFarm: () => undefined, ...extra };
  return runStep(step, context);
}

/** One bare farm step by the bot "self". */
const farmStep = (runtime: FakeRuntime, farms: KnownFarm[] = [], extra: Partial<SkillContext> = {}): Promise<SkillResult> => farmAs(runtime, { skill: "farm", crop: "wheat_seeds" }, farms, extra);

/** The blocks between two plot boxes along each axis: 1 when they are next to each other, 0 or less when they overlap on it. */
function gaps(a: ProtectedArea, b: ProtectedArea): { x: number; z: number } {
  return { x: Math.max(a.min.x - b.max.x, b.min.x - a.max.x), z: Math.max(a.min.z - b.max.z, b.min.z - a.max.z) };
}

const detail = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);
const writes = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool);

test("a planted farm of another member is tended, noted or not, its land joined by id or by contact only; its box is never protected nor made over (Task 7 item 2)", async () => {
  for (const [farms, plot] of [[[], theoFarm], [[note(FARM)], theoFarm], [[], theoLand]] as const) {
    // Within FARM_RANGE (8) of the farm's middle, so a noted farm is in reach (16.5 blocks away it is not).
    const runtime = runtimeAt({ x: 9.5, y: 64, z: 0.5 });
    runtime.areas.push(plot(runtime, FARM));
    field(runtime, FARM);
    runtime.tendHarvest = { harvested: 7, gained: { wheat: 7 } };
    const result = await farmStep(runtime, [...farms]);
    assert.equal(result.status, "done", `${plot.name}, ${farms.length} notes: ${detail(result)}`);
    assert.match(detail(result), /farm around 17 63 0/u);
    assert.deepEqual(writes(runtime, "protect_region"), [], "no protect_region on another member's farm");
    assert.deepEqual(writes(runtime, "build_structure"), [], "no new farm is built over it");
    assert.deepEqual(writes(runtime, "unprotect_region"), [], "nothing released");
    assert.equal(runtime.areas.filter((area) => area.owner === "self" && area.plot?.kind === "farm").length, 0, "the bot makes no farm plot of its own");
  }
});

test("what is reaped on another member's farm is said to be that member's, noted or not; a tend that reaped nothing says none of it (runs 13, 14, 17)", async () => {
  for (const farms of [[], [note(FARM)]]) {
    for (const [harvest, told] of [
      [{ harvested: 24, gained: { wheat: 24 } }, /: harvested 24 ripe crops from "Theo"'s farm \(got 24 wheat\): that harvest is "Theo"'s; now /u],
      [{ harvested: 0 }, /: nothing was ripe; now /u],
    ] as const) {
      const runtime = runtimeAt({ x: 9.5, y: 64, z: 0.5 });
      runtime.areas.push(theoFarm(runtime, FARM));
      field(runtime, FARM);
      runtime.tendHarvest = harvest;
      const result = await farmStep(runtime, [...farms]);
      assert.match(detail(result), told);
      assert.equal(detail(result).includes("that harvest is"), harvest.harvested > 0, detail(result));
    }
  }
});

test("a bare farm plot of another member is not offered: the bot's own farm is made, and the other plot is left as it is (Task 7 item 3)", async () => {
  const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 });
  const theo = theoFarm(runtime, FARM);
  runtime.areas.push(theo);
  const result = await farmStep(runtime);
  assert.equal(result.status, "done", detail(result));
  assert.match(detail(result), /^made a 3x3 wheat_seeds farm/u);
  const asked = runtime.plotRequests.filter((request) => request.kind === "farm").map((request) => request.centre);
  assert.equal(asked.some((centre) => centre.x === FARM.x && centre.z === FARM.z), false, "the other member's plot is not reserved for a new farm");
  assert.equal(runtime.areas.filter((area) => area.regionId === theo.regionId && area.owner === THEO).length, 1, "the other member's plot is still there");
  assert.deepEqual(runtime.areas.find((area) => area.regionId === theo.regionId)?.min, theo.min);
  // Its own farm plot never overlaps the community plot (the test of plan step 3 puts one against it by name).
  const own = runtime.areas.find((area) => area.owner === "self" && area.plot?.kind === "farm");
  assert.ok(own, "the bot's own farm plot is stored");
  const apart = gaps(own, theo);
  assert.ok(apart.x >= 1 || apart.z >= 1, `the own farm ${JSON.stringify(own.min)}..${JSON.stringify(own.max)} does not overlap the community plot`);
});

test("a member's farm with a dry middle is not offered: the bare step makes the bot's own farm (Task 7 item 1)", async () => {
  const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 });
  runtime.areas.push(theoFarm(runtime, FARM));
  field(runtime, FARM);
  runtime.world.set(`${FARM.x},${FARM.y},${FARM.z}`, "air");
  const result = await farmStep(runtime);
  assert.equal(result.status, "done", detail(result));
  assert.match(detail(result), /^made a /u);
  assert.equal(runtime.areas.filter((area) => area.owner === THEO).length, 1, "the other member's farm is still there");
});

test("a bare plot of another member named by beside is refused with its reason, and nothing is protected or built (Task 7 item 2)", async () => {
  const runtime = runtimeAt({ x: 9.5, y: 64, z: 0.5 });
  runtime.areas.push(theoFarm(runtime, FARM));
  const result = await farmAs(runtime, { skill: "farm", crop: "wheat_seeds", beside: "farm" });
  assert.equal(result.status, "failed", detail(result));
  assert.match(detail(result), /is another member's and has no farmland: not yours to make; say farm with no "beside"/u);
  assert.deepEqual(writes(runtime, "protect_region"), []);
  assert.deepEqual(writes(runtime, "build_structure"), []);
});

test("a dry-middle farm of another member named by beside is refused with its reason, and no water is poured (Task 7 item 2)", async () => {
  const runtime = runtimeAt({ x: 9.5, y: 64, z: 0.5 });
  runtime.areas.push(theoFarm(runtime, FARM));
  field(runtime, FARM);
  runtime.world.set(`${FARM.x},${FARM.y},${FARM.z}`, "air");
  const result = await farmAs(runtime, { skill: "farm", crop: "wheat_seeds", beside: "farm" });
  assert.equal(result.status, "failed", detail(result));
  assert.match(detail(result), /is another member's and its middle is dry: not yours to water/u);
  assert.deepEqual(writes(runtime, "use_bucket"), []);
  assert.deepEqual(writes(runtime, "tend_crops"), []);
});

test("a noted farm of another member gets no water poured into its middle (Task 7 item 2)", async () => {
  const runtime = runtimeAt({ x: 9.5, y: 64, z: 0.5 });
  runtime.areas.push(theoFarm(runtime, FARM));
  field(runtime, FARM);
  runtime.world.set(`${FARM.x},${FARM.y},${FARM.z}`, "air");
  await farmStep(runtime, [note(FARM)]);
  assert.deepEqual(writes(runtime, "use_bucket"), [], "no bucket pour on another member's farm");
});

test("a farm of the land a moved home left, on a plot or on none, is no farm of the bot's here: its note is not tended, and the step says where the land is (Task 7 item 3)", async () => {
  const unplotted: Position = { x: 4, y: 63, z: 4 };
  for (const [farm, size, plots] of [[FARM, 5, [FARM]], [unplotted, 3, []]] as const) {
    const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 }, { home: DOOR, farms: plots });
    field(runtime, farm, size);
    runtime.seedLand({ home: NEW_DOOR });
    runtime.tendHarvest = { harvested: 7, gained: { wheat: 7 } };
    const result = await farmStep(runtime, [{ ...note(farm), size }], { home: () => MOVED });
    assert.equal(result.status, "failed", detail(result));
    assert.match(detail(result), /^your land is \d+ blocks away/u);
    assert.match(detail(result), /go there and send it there/u);
    assert.equal(detail(result).includes(`${farm.x} 63 ${farm.z}`), false, "no hint names the old farm");
    assert.deepEqual(writes(runtime, "tend_crops"), [], "the old farm is not tended");
  }
});

/**
 * A moved home the store refused a plot (`claim-house.ts`): a neighbour's plot lies over the one its door would take. The
 * old land keeps a noted farm.
 */
function movedWithNoPlot(position: Position, neighbour: Partial<ProtectedArea>): FakeRuntime {
  const runtime = runtimeAt(position, { home: DOOR, farms: [FARM] });
  field(runtime, FARM);
  runtime.tendHarvest = { harvested: 7, gained: { wheat: 7 } };
  const box = plotBox("home", { x: NEW_DOOR.x + 15, y: 64, z: 0 });
  runtime.areas.push({ regionId: 102, label: "home", owner: "Mia", ...box, plot: { kind: "home", centre: { x: NEW_DOOR.x + 15, y: 64, z: 0 } }, dimension: DIM, ...neighbour });
  return runtime;
}

// Review S2: the bot was sent from each place to the other, and told "build a house first" with a house standing.
for (const [name, neighbour] of [["a member's", { village: true }], ["a stranger's seen", { seen: true }]] as const) {
  test(`a moved home with no plot, ${name} plot in its way: a farm step there says why no plot, and the old farm is still tended`, async () => {
    const atHome = movedWithNoPlot({ x: 200.5, y: 64, z: 0.5 }, neighbour);
    const refused = await farmStep(atHome, [note(FARM)], { home: () => MOVED });
    assert.equal(refused.status, "failed", detail(refused));
    assert.match(detail(refused), /^your home has no plot: .*PLOT_OVERLAP/u);
    assert.deepEqual(writes(atHome, "build_structure"), []);

    const atFarm = movedWithNoPlot({ x: 9.5, y: 64, z: 0.5 }, neighbour);
    const tended = await farmStep(atFarm, [note(FARM)], { home: () => MOVED });
    assert.equal(tended.status, "done", detail(tended));
    assert.match(detail(tended), /^tended your wheat_seeds farm around 17 63 0/u);

    // No place of the village is offered on the land the move left: a build there would be refused for the home's plot.
    const areas = [...atFarm.areas, theoFarm(atFarm, { x: -17, y: 63, z: 0 })];
    const facts = { areas, self: "self", dimension: DIM, position: atFarm.snapshot.position, home: MOVED };
    assert.deepEqual([warehouseRoom(facts), freeHouseRoom(facts)], [null, null]);

    // A new farm asked for there is made at home only, where the reason is said: never a walk to and fro.
    const another = await farmAs(atFarm, { skill: "farm", crop: "wheat_seeds", side: "north" }, [note(FARM)], { home: () => MOVED });
    assert.match(detail(another), /^your home is 191 blocks away \(.*\): a farm is made close to your home, never elsewhere; go there/u);
    assert.deepEqual(writes(atFarm, "protect_region"), []);
  });
}

/** `theoFarm` as a land of its own: joined to the home by contact only, never by its land id. */
function theoLand(runtime: FakeRuntime, centre: Position = FARM): ProtectedArea {
  return { ...theoFarm(runtime, centre), landId: 101 };
}

/** A farm plot of the bot's own at `centre` kept as a land of its own (joined to the rest by contact only). */
function ownLand(centre: Position, regionId = 200): ProtectedArea {
  const box = plotBox("farm", centre);
  return { regionId, label: "farm", owner: "self", min: box.min, max: box.max, plot: { kind: "farm", centre }, landId: regionId, dimension: DIM };
}

/** The farms around the home at (0,64,0): three on its land, and the east one kept as a land of its own. */
const AROUND: readonly Position[] = [{ x: -17, y: 63, z: 0 }, { x: 0, y: 63, z: -17 }, { x: 0, y: 63, z: 17 }];

test("an own farm joined by contact with another land id counts to the farms kept (plan step 1)", async () => {
  const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 }, { home: DOOR, farms: AROUND });
  runtime.areas.push(ownLand(FARM));
  for (const centre of [...AROUND, FARM]) field(runtime, centre);
  const farms = [...AROUND, FARM].map(note);
  const kept = await keptFarmsText({ runtime, soil: undefined, self: "self", farms }, runtime.areas, await runtime.status());
  assert.match(kept ?? "nothing kept", /^you keep 4 farms in mind/u);
});

test("a full farm points at a farm with room that is joined to it by contact, with another land id (plan step 1)", async () => {
  // Two farms 13 apart (touching, within the 16 blocks a farm with room is looked for), north of the home.
  const [north, east]: readonly Position[] = [{ x: 0, y: 63, z: -17 }, { x: 13, y: 63, z: -17 }];
  const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 }, { home: DOOR, farms: [north!] });
  runtime.areas.push(ownLand(east!));
  field(runtime, north!);
  field(runtime, east!);
  const known = note(north!);
  const room = { ...note(east!), state: { planted: 5, ripe: 0, empty: 3 } };
  const plot = ownPlots(runtime.areas, "self", DIM).find((own) => own.kind === "farm" && own.centre.x === north!.x);
  assert.ok(plot, "the north farm has its plot");
  const context: SkillContext = { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, self: "self", farms: [known, room], rememberFarm: () => undefined };
  const full = await whenFull(context, await runtime.status(), known, plot, "largest");
  assert.match(full.note, /your wheat_seeds farm around 13 63 -17 has room/u);
});

test("a new farm named beside a member's farm by its owner's name touches that community plot (plan step 3)", async () => {
  const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 });
  const theo = theoFarm(runtime, FARM);
  runtime.areas.push(theo);
  const result = await farmAs(runtime, { skill: "farm", crop: "wheat_seeds", beside: "Theo's farm", side: "east" });
  assert.equal(result.status, "done", detail(result));
  assert.match(detail(result), /your farm,/u, "its own only farm is named as its own");
  const own = runtime.areas.find((area) => area.owner === "self" && area.plot?.kind === "farm");
  assert.ok(own, "the bot's own farm plot is stored");
  assert.ok(sharedSide(own, theo) >= PLOT_CONTACT, `the own farm ${JSON.stringify(own.min)}..${JSON.stringify(own.max)} touches the community plot`);
  assert.equal(own.plot?.centre.x, 30, "east of the community plot");
});

test("a bare beside name means the bot's own farm, never a nearer member's (plan step 3)", async () => {
  const west = AROUND[0]!;
  const runtime = runtimeAt({ x: 9.5, y: 64, z: 0.5 }, { home: DOOR, farms: [west] });
  runtime.areas.push(theoFarm(runtime, FARM));
  field(runtime, west);
  field(runtime, FARM);
  const result = await farmAs(runtime, { skill: "farm", crop: "wheat_seeds", beside: "farm" }, [note(west)]);
  assert.equal(result.status, "done", detail(result));
  assert.match(detail(result), /^tended your wheat_seeds farm around -17 63 0/u);
});

test("beside another member's home plot is refused, and no text names it as the bot's own (plan step 3)", async () => {
  const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 });
  const home = runtime.areas.find((area) => area.plot?.kind === "home")!;
  const door = { x: -21, y: 64, z: 0 };
  const box = plotBox("home", door);
  runtime.areas.push({ regionId: 102, label: "Theo's home", owner: THEO, min: box.min, max: box.max, plot: { kind: "home", centre: door }, landId: home.regionId, dimension: DIM, village: true });
  const result = await farmAs(runtime, { skill: "farm", crop: "wheat_seeds", beside: "Theo's home", side: "north" });
  assert.equal(result.status, "failed", detail(result));
  assert.match(detail(result), /^"Theo"'s home is theirs: /u);
  assert.match(detail(result), /room for a farm: /u, "the next step is named");
  assert.doesNotMatch(detail(result), /of "Theo"'s home|your home 2/u, "no place beside it is offered");
  assert.deepEqual(writes(runtime, "build_structure"), []);
});

test("a position with a side on a member's farm is told as that member's farm (brief item 2)", async () => {
  const runtime = runtimeAt({ x: 9.5, y: 64, z: 0.5 });
  runtime.areas.push(theoFarm(runtime, FARM));
  field(runtime, FARM);
  const result = await farmAs(runtime, { skill: "farm", crop: "wheat_seeds", beside: "17 63 0", side: "east" }, [note(FARM)]);
  assert.equal(result.status, "failed", detail(result));
  assert.match(detail(result), /is "Theo"'s wheat_seeds farm/u);
  assert.doesNotMatch(detail(result), /is your/u);
});

test("a position naming no farm lists the bot's own farms only, never a member's as its own (brief item 2)", async () => {
  const west = AROUND[0]!;
  const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 }, { home: DOOR, farms: [west] });
  runtime.areas.push(theoFarm(runtime, FARM));
  field(runtime, west);
  field(runtime, FARM);
  const result = await farmAs(runtime, { skill: "farm", crop: "wheat_seeds", beside: "99 63 99", side: "east" }, [note(west), note(FARM)]);
  assert.match(detail(result), /you have: wheat_seeds farm around -17 63 0; /u);
});

test("with four own farms kept, a member's planted farm is still tended: it takes no plot of the bot's (plan step 1)", async () => {
  const four = [...AROUND, { x: -17, y: 63, z: -17 }];
  const runtime = runtimeAt({ x: 9.5, y: 64, z: 0.5 }, { home: DOOR, farms: four });
  runtime.areas.push(theoFarm(runtime, FARM));
  for (const centre of [...four, FARM]) field(runtime, centre);
  const result = await farmAs(runtime, { skill: "farm", crop: "wheat_seeds", beside: "17 63 0" }, four.map(note), { ownHouses: () => [] });
  assert.equal(result.status, "done", detail(result));
  assert.match(detail(result), /farm around 17 63 0/u);
  assert.deepEqual(writes(runtime, "protect_region"), []);
});

test("a member's farm with its water gone names no step that pours water back (move-in Task 7 review)", async () => {
  const runtime = runtimeAt({ x: 9.5, y: 64, z: 0.5 });
  runtime.areas.push(theoFarm(runtime, FARM));
  field(runtime, FARM);
  runtime.world.set(`${FARM.x},${FARM.y},${FARM.z}`, "air");
  runtime.tendSkipped = { "not tillable (air)": [{ x: FARM.x, z: FARM.z }] };
  runtime.tendSkippedStatus = "failed";
  const result = await farmStep(runtime, [note(FARM)]);
  assert.match(detail(result), /its middle at 17 63 0 has no water \(it is gone\): it is another member's, not yours to water/u);
  assert.doesNotMatch(detail(result), /pour it back/u);
  // Review S4: a bare step comes back to this farm for ever, so the answer says how an own farm is made, except with
  // as many farms kept as it may, when no new one is made.
  assert.match(detail(result), /not yours to water; a farm of your own takes "beside" and "side" of a place of the room line$/u);
  const ownFarms = [...AROUND, { x: -17, y: 63, z: 17 }];
  const fullRuntime = runtimeAt({ x: 9.5, y: 64, z: 0.5 }, { home: DOOR, farms: ownFarms });
  fullRuntime.areas.push(theoFarm(fullRuntime, FARM));
  for (const centre of [...ownFarms, FARM]) field(fullRuntime, centre);
  fullRuntime.world.set(`${FARM.x},${FARM.y},${FARM.z}`, "air");
  fullRuntime.tendSkipped = runtime.tendSkipped;
  fullRuntime.tendSkippedStatus = "failed";
  const kept = await farmStep(fullRuntime, [FARM, ...ownFarms].map(note));
  assert.match(detail(kept), /not yours to water$/u);
  // The next action: that step makes the bot's own farm, and the member's gets no water.
  runtime.snapshot = { ...runtime.snapshot, inventory: CARRIED };
  runtime.tendSkipped = null;
  const own = await farmAs(runtime, { skill: "farm", crop: "wheat_seeds", beside: "home", side: "west" }, [note(FARM)]);
  assert.match(detail(own), /^made a \dx\d wheat_seeds farm/u);
  assert.deepEqual(writes(runtime, "use_bucket").filter((call) => call.input.x === FARM.x && call.input.z === FARM.z), []);
});

test("a position with a side on a member's dry-middle farm names no tend step (move-in Task 7 review)", async () => {
  const runtime = runtimeAt({ x: 9.5, y: 64, z: 0.5 });
  runtime.areas.push(theoFarm(runtime, FARM));
  field(runtime, FARM);
  runtime.world.set(`${FARM.x},${FARM.y},${FARM.z}`, "air");
  const result = await farmAs(runtime, { skill: "farm", crop: "wheat_seeds", beside: "17 63 0", side: "east" });
  assert.doesNotMatch(detail(result), /to tend it/u);
});

test("a bare step takes up the bot's own unnoted farm before a member's planted one (move-in Task 7 review)", async () => {
  const west = AROUND[0]!;
  const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 });
  runtime.areas.push(theoFarm(runtime, FARM), ownLand(west));
  field(runtime, FARM);
  field(runtime, west);
  const result = await farmStep(runtime);
  assert.match(detail(result), /^found your wheat_seeds farm again around -17 63 0/u);
});

test("the step notice says a bare step may tend a member's planted farm, never only that it asks for a new one (move-in Task 7 review)", async () => {
  const west = AROUND[0]!;
  const cases: readonly { readonly farms: readonly Position[]; readonly beside?: string }[] = [{ farms: [], beside: "nowhere" }, { farms: [west] }];
  for (const { farms, beside } of cases) {
    const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 }, { home: DOOR, farms });
    runtime.areas.push(theoLand(runtime));
    const input = { snapshot: await runtime.status(), persona: { username: "self" }, areas: runtime.areas, farms: farms.map(note), home: null } as unknown as WorkInput;
    const notice = plotStepNotice({ skill: "farm", crop: "wheat_seeds", ...(beside !== undefined && { beside }) }, input);
    assert.match(notice?.message ?? "no notice", /asks for a new farm/u);
    assert.match(notice?.message ?? "no notice", /tends "Theo"'s farm( instead)? if it is planted/u);
  }
});

test("a member's bare plot is named neither as a plot to take up nor as the bot's own by the step notice (plan step 3)", async () => {
  const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 });
  runtime.areas.push(theoLand(runtime));
  const input = { snapshot: await runtime.status(), persona: { username: "self" }, areas: runtime.areas, farms: [], home: null } as unknown as WorkInput;
  const notice = plotStepNotice({ skill: "farm", crop: "wheat_seeds", beside: "nowhere" }, input);
  assert.match(notice?.message ?? "no notice", /which has: home, "Theo"'s farm \(\d+ blocks away\)\./u);
  assert.match(notice?.message ?? "no notice", /asks for a new farm/u);
});

test("after a move, beside names no farm of the land left behind: the refusal is not made from the old farm (Task 7 item 2)", async () => {
  const runtime = runtimeAt({ x: 0.5, y: 64, z: 0.5 }, { home: DOOR, farms: [FARM] });
  field(runtime, FARM);
  runtime.seedLand({ home: NEW_DOOR });
  const result = await farmAs(runtime, { skill: "farm", crop: "wheat_seeds", beside: "17 63 0", side: "east" }, [note(FARM)], { home: () => MOVED });
  assert.equal(detail(result).includes("17 63 0"), false, `no clause names the old farm: ${detail(result)}`);
  assert.deepEqual(writes(runtime, "tend_crops"), [], "the old farm is not tended");
});

test("a member whose village has a farm it never tended is told of that farm; a mover not moved, a bot in no village and a village with no farm read as before (plan 2026-12-23-collab-s2b-needs Task 17a)", async () => {
  const persona = testPersona();
  /** The goal hints of a bot at its house on DOOR, its home plot stored, with the other rows `rows`. */
  const hints = async (rows: (runtime: FakeRuntime) => readonly ProtectedArea[], home: HomeRecord = homeAt(DOOR)) => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: DOOR };
    runtime.seedLand({ home: DOOR, owner: persona.username });
    runtime.areas.push(...rows(runtime));
    const memory = new AgentMemory({ runtime, log: () => undefined, persona }, new Body(runtime, () => undefined, INSTANT_TYPING));
    memory.home = home;
    memory.areas.push(...runtime.areas);
    const source = { memory, facts: new GameFacts(runtime, () => undefined), runtime, style: undefined, log: () => undefined, self: persona.username };
    return (await prepareGoalInput(source, runtime.snapshot, persona, () => 0.5)).opportunities.map((found) => found.text);
  };
  const none = await hints(() => []);
  assert.ok(none.some((text) => text.startsWith("you have no farm yet")), none.join("\n"));

  const member = await hints((runtime) => [theoFarm(runtime, FARM)]);
  assert.ok(member.includes(`your village has a farm: "Theo"'s, around 17 63 0, 17 blocks away`), member.join("\n"));
  assert.ok(!member.some((text) => text.startsWith("you have no farm yet")), member.join("\n"));

  // Agreed and not moved: the host's farm row is stored, far off the land of the home it still has.
  // A village with no farm: the member's home plot, on the same land, is no farm to tell of (its wall line is another).
  const farmLines = (texts: readonly string[]): string[] => texts.filter((text) => /farm/u.test(text));
  const noFarm = await hints((runtime) => [{ ...theoFarm(runtime, FARM), label: "Theo's home", plot: { kind: "home", centre: FARM } }]);
  assert.deepEqual(farmLines(noFarm), farmLines(none), "a village with no farm");
  // The bot's own farm plot it has no note of is not the village's.
  assert.deepEqual(await hints((runtime) => { const { village: _village, ...row } = theoFarm(runtime, FARM); return [{ ...row, owner: persona.username }]; }), none, "its own plot, no village");
  assert.deepEqual(await hints((runtime) => [{ ...theoFarm(runtime, { x: 317, y: 63, z: 0 }), landId: 99 }]), none, "a mover not moved");
  // Another's farm with no village flag is no village farm, however near.
  assert.deepEqual(await hints((runtime) => { const { village: _village, ...row } = theoFarm(runtime, FARM); return [row]; }), none, "no village");
  const away: HomeRecord = { ...homeAt(DOOR), dimension: "the_nether" };
  assert.deepEqual(await hints((runtime) => [theoFarm(runtime, FARM)], away), await hints(() => [], away), "a home in another dimension");
});
