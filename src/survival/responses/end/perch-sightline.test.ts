// Working-cell geometry uses loaded shapes, dry body cells and the physical primitive's selected face.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, createNavigationRuntime, installNativeDigClock, type WorldView } from "../../../navigation/index.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../../../test-support/fake-bot/index.js";
import { PerchObservation } from "../../perception/combat/perch.js";
import { clearPerchSightline, clearPreparationSightline, perchSightlineStances } from "./perch-sightline.js";

const TARGET = new Vec3(0, 65, 0), STANCE = new Vec3(4, 64, 0);
const CLOUD = { id: 7, x: 4.5, y: 64, z: 0.5, radius: 1 };
const geometryCases: Record<string, { cells?: Record<string, FakeCell>; unknown?: Vec3; cloud?: boolean; admitted: boolean }> = {
  "dry loaded cell": { admitted: true },
  "unknown support": { unknown: new Vec3(4, 63, 0), admitted: false },
  "unknown feet": { unknown: STANCE, admitted: false },
  "unknown head": { unknown: new Vec3(4, 65, 0), admitted: false },
  "unknown ray": { unknown: new Vec3(2, 65, 0), admitted: false },
  "blocked neighbour face": { cells: { "2,65,0": "end_stone" }, admitted: false },
  "source water": { cells: { "4,64,0": "water" }, admitted: false },
  "head water": { cells: { "4,65,0": "water" }, admitted: false },
  "waterlogged passable cell": { cells: { "4,64,0": { name: "ladder", properties: { facing: "north", waterlogged: true } } }, admitted: false },
  "dry passable cell": { cells: { "4,64,0": { name: "ladder", properties: { facing: "north", waterlogged: false } } }, admitted: true },
  "dry thin cell": { cells: { "4,64,0": "white_carpet" }, admitted: true },
  "breath jump clearance": { cloud: true, admitted: false },
  "empty target": { cells: { "0,65,0": "air" }, admitted: false },
  "unknown target": { unknown: TARGET, admitted: false },
};

for (const [name, row] of Object.entries(geometryCases)) test(`sightline stance checks ${name}`, async () => {
  const { bot } = createFakeBot({ groundY: 63, cells: { "0,65,0": "end_stone", ...row.cells } });
  await using runtime = createNavigationRuntime(bot);
  const original = runtime.world;
  const world: WorldView = { get revision() { return original.revision; }, subscribe: listener => original.subscribe(listener),
    blockAt: (x, y, z) => original.blockAt(row.unknown?.equals(new Vec3(x, y, z)) ? 100_000 : x, y, z) };
  const candidates = perchSightlineStances(bot, world, TARGET, row.cloud ? [CLOUD] : []);
  assert.equal(candidates.some(cell => cell.equals(STANCE)), row.admitted, name);
});

for (const rate of [20,10]) for (const stage of ["aim", "equip"] as const)
  for (const change of ["pose", "support", "cloud", "phase", "target", "replacement", "unloaded", "recorder"] as const)
  test(`final captured-aim admission rechecks ${change} after ${stage} at ${rate} tps`, async () => {
    const scene = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate }, dimension: "the_end",
      position: new Vec3(4.5,64,0.5), groundY: 63, cells: { "0,65,0": "end_stone" }, carried: { diamond_pickaxe: 1 },
      entities: { 42: { name: "ender_dragon", position: new Vec3(0,100,0), metadata: { 9: 200, 16: 0 } } } });
    const { bot, clock, server, world } = scene;
    using _timers = clock.install();
    installNativeDigClock(bot);
    await using runtime = createNavigationRuntime(bot);
    using observation = new PerchObservation(bot, 42);
    let digging = false, injected = false, unloaded = false;
    const observedWorld: WorldView = { get revision() { return runtime.world.revision; }, subscribe: listener => runtime.world.subscribe(listener),
      blockAt: (x,y,z) => runtime.world.blockAt(unloaded && TARGET.equals(new Vec3(x,y,z)) ? 100_000 : x,y,z) };
    const inject = () => {
      if (!digging || injected) return;
      injected = true;
      if (change === "pose") bot.entity.position.x = 5.51;
      if (change === "support") world.setCell(new Vec3(4,63,0), "air");
      if (change === "target") world.setCell(TARGET, "air");
      if (change === "replacement") world.setCell(TARGET, "obsidian");
      if (change === "unloaded") unloaded = true;
      if (change === "phase") Object.assign(bot.entities[42]!.metadata, { 16: 2 });
      if (change === "cloud") scene.entities.spawn({ id: 7, name: "area_effect_cloud", position: new Vec3(4.5,64,0.5),
        metadata: { 8: 7, 10: { type: "dragon_breath" } } });
    };
    const look = bot.lookAt.bind(bot), equip = bot.equip.bind(bot);
    bot.lookAt = async (point, force) => { await look(point, force); if (stage === "aim") inject(); };
    bot.equip = async (item, destination) => { await equip(item, destination); if (stage === "equip") inject(); };
    const result = await clock.settle(clearPreparationSightline({ bot, observation, movements: createMovements(bot), footingNeeded: () => false,
      recordDecision: () => { if (change === "recorder") throw new Error("observation sentinel"); },
      navigation: { ...runtime, world: observedWorld, breakBlockInPlace: options => { digging = true; return runtime.breakBlockInPlace(options); } },
      move: async () => { throw new Error("an initially admitted pose needs no route"); } }, TARGET.offset(0.5,0.5,0.5),
      new AbortController().signal, () => false), 20_000);
    assert.equal(injected, true);
    assert.equal(result.kind === "arrived", change === "recorder", JSON.stringify(result));
    if (["target", "replacement", "unloaded"].includes(change)) assert.equal(result.kind, "changed");
    assert.equal(server.packets.some(packet => packet.name === "block_dig" && (packet.data as { status: number }).status === 0), change === "recorder");
  });

for (const rate of [20,10]) test(`active distant sightline refuses without moving or digging at ${rate} tps`, async () => {
  const { bot, clock, server } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
    position: new Vec3(6.472829,60,0.503650), groundY: 59, cells: { "3,65,0": "end_stone" } });
  using _timers = clock.install();
  await using runtime = createNavigationRuntime(bot);
  let moves = 0, digs = 0;
  const result = await clock.settle(clearPerchSightline({ bot, movements: createMovements(bot), footingNeeded: () => false,
    navigation: { ...runtime, navigate: async () => { moves++; throw new Error("active stance route"); },
      breakBlockInPlace: async () => { digs++; throw new Error("active distant dig"); } } },
    new Vec3(-0.5,72.8,0.5), new AbortController().signal, () => false), 1_000);
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.match(result.reason, /PERCH_SIGHTLINE_OUT_OF_REACH.*beyond the 4.50/);
  assert.deepEqual([moves, digs, server.packets.filter(packet => packet.name === "block_dig").length], [0,0,0]);
});

test("selected face admits 4.50 but refuses 4.51 without switching to another face", async () => {
  const { bot } = createFakeBot({ groundY: 63, cells: { "0,65,0": "end_stone" } });
  Reflect.set(bot.entity, "eyeHeight", 1.5);
  await using runtime = createNavigationRuntime(bot);
  assert.ok(perchSightlineStances(bot, runtime.world, TARGET, []).some(cell => cell.equals(new Vec3(5,64,0))));
  const original = runtime.world;
  const narrowed: WorldView = { get revision() { return original.revision; }, subscribe: listener => original.subscribe(listener),
    blockAt: (x, y, z) => {
      const block = original.blockAt(x, y, z);
      return x === 0 && y === 65 && z === 0 && block.kind === "loaded"
        ? { ...block, collisionShapes: block.collisionShapes.map(shape => ({ ...shape, maxX: 0.99 })) } : block;
    } };
  assert.equal(perchSightlineStances(bot, narrowed, TARGET, []).some(cell => cell.equals(new Vec3(5,64,0))), false);
});

test("a vertical neighbour is excluded even with another supporting cell", async () => {
  const { bot, world } = createFakeBot({ groundY: 63, cells: { "0,65,0": "end_stone", "1,65,0": "end_stone" } });
  await using runtime = createNavigationRuntime(bot);
  const candidates = perchSightlineStances(bot, runtime.world, TARGET, []);
  assert.equal(candidates.some(cell => cell.equals(new Vec3(0,66,0))), false);
  assert.ok(candidates.some(cell => cell.equals(new Vec3(1,66,0))), "a supported side neighbour remains usable");
  world.setCell(TARGET, "air"); world.setCell(new Vec3(0,68,0), "end_stone");
  assert.equal(perchSightlineStances(bot, runtime.world, new Vec3(0,68,0), []).some(cell => cell.equals(new Vec3(0,64,0))), false,
    "an overhead target would use the primitive's vertical shortcut even with clear body cells");
});

for (const turn of [0, 1, 2, 3]) test(`translated quarter-turn ${turn} derives the same supported stance`, async () => {
  const x = 20, z = -10, rotate = (p: Vec3) => {
    for (let i = 0; i < turn; i++) p = new Vec3(-p.z, p.y, p.x);
    return p.offset(x, 0, z);
  };
  const target = rotate(TARGET), stance = rotate(STANCE);
  const { bot } = createFakeBot({ groundY: null, cells: {
    [target.toString().slice(1,-1).replaceAll(" ", "")]: "end_stone",
    [stance.offset(0,-1,0).toString().slice(1,-1).replaceAll(" ", "")]: "end_stone" } });
  await using runtime = createNavigationRuntime(bot);
  assert.deepEqual(perchSightlineStances(bot, runtime.world, target, []), [stance]);
});

for (const [name, feet, target, groundY, support, expectedRoutes] of [
  ["sole target without alternative", new Vec3(4.99,64,0.5), new Vec3(5,63,0), null, {}, 0],
  ["sole target with safe alternative", new Vec3(4.99,64,0.5), new Vec3(5,63,0), null, { "6,63,0": "end_stone" }, 1],
  ["competing top face without alternative", new Vec3(4.99,64,0.5), new Vec3(0,64,0), null, { "4,63,0": "end_stone" }, 0],
  ["competing top face with alternative", new Vec3(4.99,64,0.5), new Vec3(0,64,0), 63, {}, 1],
  ["actual corner without alternative", new Vec3(4.99,64,2.99), TARGET, null, { "4,63,2": "end_stone" }, 0],
  ["actual corner with alternative", new Vec3(4.99,64,2.99), TARGET, 63, {}, 1],
] as const) test(`fractional stance ${name}`, async () => {
  const cells: Record<string, FakeCell> = { ...support, [`${target.x},${target.y},${target.z}`]: "end_stone" };
  const { bot } = createFakeBot({ position: feet, dimension: "the_end", groundY, cells,
    entities: { 42: { name: "ender_dragon", position: new Vec3(0,100,0), metadata: { 9: 200, 16: 0 } } } });
  await using runtime = createNavigationRuntime(bot);
  using observation = new PerchObservation(bot, 42);
  let routes = 0, digs = 0;
  const result = await clearPreparationSightline({ bot, observation, movements: createMovements(bot), footingNeeded: () => false,
    recordDecision: () => {}, navigation: { ...runtime, breakBlockInPlace: async () => { digs++; throw new Error("unsafe dig"); } },
    move: async goal => {
      routes++;
      const selected = goal.resolve({} as never);
      assert.equal(selected.kind, "active");
      if (selected.kind === "active") assert.equal(selected.revision.includes(`block:${Math.floor(feet.x)},64,${Math.floor(feet.z)}`), false);
      return { kind: "failed", reason: "truthful stance refusal" };
    } }, target.offset(0.5,0.5,0.5), new AbortController().signal, () => false);
  assert.equal(result.kind, "failed");
  assert.equal(routes, expectedRoutes);
  assert.equal(digs, 0);
  if (name === "sole target without alternative") assert.match(result.reason, /NO_SAFE_STANCE/);
});

for (const state of ["unloaded", "empty"] as const) test(`a ${state} target after the first ray returns changed before selecting stances`, async () => {
  const { bot } = createFakeBot({ dimension: "the_end", position: new Vec3(4.5,64,0.5), groundY: 63, cells: { "0,65,0": "end_stone" },
    entities: { 42: { name: "ender_dragon", position: new Vec3(0,100,0), metadata: { 9: 200, 16: 0 } } } });
  await using runtime = createNavigationRuntime(bot);
  using observation = new PerchObservation(bot, 42);
  const original = runtime.world;
  const world: WorldView = { get revision() { return original.revision; }, subscribe: listener => original.subscribe(listener),
    blockAt: (x, y, z) => x === 0 && y === 65 && z === 0 ? original.blockAt(state === "unloaded" ? 100_000 : 10, y, z) : original.blockAt(x,y,z) };
  const result = await clearPreparationSightline({ bot, observation, navigation: { ...runtime, world }, movements: createMovements(bot),
    footingNeeded: () => false, recordDecision: () => {}, move: async () => { throw new Error("changed target must be re-observed"); } },
    TARGET.offset(0.5,0.5,0.5), new AbortController().signal, () => false);
  assert.equal(result.kind, "changed");
});
