// improve_house on a small home (spec 2026-12-24-small-homes D3): one cell per builder call, only the cells not yet right.
import assert from "node:assert/strict";
import test from "node:test";
import type { WorldCell } from "../building/blueprint.ts";
import { temporaryHouseLack } from "../building/house-facts.ts";
import { swapToday } from "../building/house-swap.ts";
import { improvement } from "../building/materials.ts";
import { planTemplate, type Materials } from "../building/plan.ts";
import { templateFor, TEMPLATES } from "../building/templates.ts";
import type { KnownPlace } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { DEFAULT_POLICY, FakeRuntime } from "../testing.ts";
import { bodyDownError, builds, contextFor, farAway, standsAsTemporary, unloadedWhenFar } from "./skill-fixtures.test.ts";
import { coveredStarter } from "../shelter/home-shelter-fixtures.test.ts";

type House = NonNullable<KnownPlace["house"]>;

const TEMPLATE = templateFor("small-home-europe")!;
const DOOR: Position = { x: 0, y: 64, z: 2 };
const SITE = { door: DOOR, facing: "north" as const };
/** The ground under the door: a cell no swap touches. */
const GROUND = "0,63,2";
const key = (cell: Position) => `${cell.x},${cell.y},${cell.z}`;

/** The starter home's record: a small home whose door hangs and whose sign stands, with the given temporary parts. */
function starterOf(materials: Materials, sign: { readonly position: Position; readonly facing: "north" | "south" | "east" | "west" }): House {
  return { template: "small-home-europe", family: "europe", door: DOOR, facing: "north", materials, starter: true, hung: true, claim: { position: sign.position, facing: sign.facing, attach: "wall", placed: true } };
}

/**
 * A standing starter home as the build left it: walls of dirt (every fourth one planks already), a cobblestone roof, a birch
 * door and grass under the door. The sign hangs on a finished planks wall cell: a sign on a temporary cell is refused by the
 * claim check (`claimSupportConflict`), as today. The fake's world takes what the swap sends, as the game does.
 */
function standingHome(materials: Materials): { runtime: FakeRuntime; cells: readonly WorldCell[]; house: House } {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.placesBuiltBlocks();
  runtime.blockTags = { air: ["air"], oak_planks: ["planks"], birch_door: ["doors", "mob_interactable_doors"], oak_door: ["doors", "mob_interactable_doors"], oak_sign: ["standing_signs"] };
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "oak_planks", count: 400 }], policy: DEFAULT_POLICY };
  const cells = planTemplate(TEMPLATE, SITE, materials, {}, []).cells;
  const sign = planTemplate(TEMPLATE, SITE, materials, {}, []).sign!;
  cells.forEach((cell, index) => {
    const block = cell.role === "wall" ? (index % 4 === 0 ? "oak_planks" : "dirt") : cell.role === "roof" ? "cobblestone" : cell.role === "door" ? "birch_door" : cell.block;
    runtime.world.set(key(cell), block);
  });
  runtime.world.set(key(sign.wall), "oak_planks");
  runtime.world.set(GROUND, "grass_block");
  return { runtime, cells, house: starterOf(materials, sign) };
}

/** The home record at the house's door, in the overworld, offered as the house to improve; its changes are kept in `homes`. */
function contextOf(runtime: FakeRuntime, house: House, extra: Partial<Parameters<typeof contextFor>[1]> = {}) {
  const homes: { house: House }[] = [];
  const home = { name: "home", door: DOOR, facing: "north" as const, dimension: "overworld", min: { x: -5, y: 64, z: -3 }, max: { x: 5, y: 64, z: 7 }, house };
  const ownHouse = (): KnownPlace => ({ name: "your home: home", detail: "", own: true, home: true, house: { ...house, dimension: home.dimension } });
  const context = contextFor(runtime, { home: () => home, ownHouse, setHome: (next) => { homes.push(next); }, ...extra });
  return { context, homes };
}

/** The cells of the build calls sent from call `from` on, by `x,y,z`, sorted. */
const sentFrom = (runtime: FakeRuntime, from = 0) => builds(runtime).slice(from).flatMap((call) => call.blocks).map(key).sort();

/**
 * The cut the game makes (unverified: the game's cut is not measured here; the Task 10c scene `small-home-swap-stopped`
 * measures it): the first build call that carries `cell` is stopped after the dig and before the place. The call reaches the
 * fake and places the cell, and the cell is then dug back to air, so the world holds the hole a stopped swap leaves.
 */
function cutBeforePlace(runtime: FakeRuntime, controller: AbortController, cell: string): void {
  const submit = runtime.submit.bind(runtime);
  let cut = false;
  runtime.submit = async (tool, input) => {
    const carries = tool === "build_structure" && (input.blocks as readonly Position[]).some((block) => key(block) === cell);
    if (!carries || cut) return submit(tool, input);
    cut = true;
    controller.abort();
    const state = await submit(tool, input);
    runtime.world.set(cell, "air");
    return state;
  };
}

test("a swap of the walls bills the wall cells that are not planks when planks are short, then sends one call per wall cell that is not planks: no roof, no door, no ground, no air cell", async () => {
  const { runtime, cells, house } = standingHome({ wall: "dirt", roof: "cobblestone" });
  const dirtWalls = cells.filter((cell) => cell.role === "wall" && cell.block !== "air" && runtime.world.get(key(cell)) !== "oak_planks").map(key).sort();
  const carried = runtime.snapshot.inventory;
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  const short = await runStep({ skill: "improve_house", roles: ["wall"] }, contextOf(runtime, house).context);
  assert.equal(short.status, "failed", JSON.stringify(short));
  assert.deepEqual(short.status === "failed" ? short.bill : [], [{ item: "oak_planks", count: dirtWalls.length }]);
  assert.equal(runtime.submitted.length, 0, "nothing is sent for want of planks");
  runtime.snapshot = { ...runtime.snapshot, inventory: carried };
  const result = await runStep({ skill: "improve_house", roles: ["wall"] }, contextOf(runtime, house).context);
  assert.equal(result.status, "done", JSON.stringify(result));
  for (const call of builds(runtime)) assert.equal(call.blocks.length, 1, "one cell per call");
  assert.deepEqual(sentFrom(runtime), dirtWalls, "exactly the walls not yet planks");
  assert.ok(builds(runtime).flatMap((call) => call.blocks).every((cell) => cell.block_name === "oak_planks"), "each is sent as planks");
});

test("a starter home with every cell right is done at once: nothing is built, its home plot and box are protected and the record loses its temporary parts", async () => {
  const { runtime, cells, house } = standingHome({ wall: "dirt", roof: "cobblestone" });
  for (const cell of cells) if (cell.role === "wall" || cell.role === "roof") runtime.world.set(key(cell), "oak_planks");
  const { context, homes } = contextOf(runtime, house);
  const result = await runStep({ skill: "improve_house", roles: ["wall", "roof"] }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(builds(runtime).length, 0, "nothing built");
  assert.deepEqual(runtime.plotRequests.map((request) => [request.kind, request.small]), [["home", true]], "the home plot is asked again");
  assert.equal(runtime.areas.filter((area) => area.plot === undefined).length, 1, "the house's box is protected");
  assert.deepEqual(homes.at(-1)?.house.materials, {}, "no temporary part left in the record");
});

// A home built before the roof covered its door (plan 2027-01-01-small-home-door-roof Task 1) has air there: the swap of
// its temporary roof takes that cell too, and its bill says so.
test("a roof swap of a home built before the cell over its door bills that cell, and its line names the same number", async () => {
  using covered = coveredStarter();
  const { runtime, house } = standingHome({ roof: "cobblestone" });
  const roof = planTemplate(covered.template, SITE).cells.filter((cell) => cell.role === "roof");
  runtime.world.set("0,66,2", "air");
  // The line of the home's facts names what the swap would take today: the same bill.
  const line = temporaryHouseLack(house, [], await swapToday(runtime, { ...house, materials: { roof: "cobblestone" } }, "overworld"))!;
  assert.deepEqual(line.bill, [{ item: "oak_planks", count: roof.length }]);
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  const short = await runStep({ skill: "improve_house", roles: ["roof"] }, contextOf(runtime, house).context);
  assert.equal(short.status, "failed", JSON.stringify(short));
  assert.deepEqual(short.status === "failed" ? short.bill : [], [{ item: "oak_planks", count: roof.length }]);
  assert.match(short.status === "failed" ? short.detail : "", new RegExp(`^missing ${roof.length} oak_planks to improve`, "u"));
});

// Every shipped small home, its sign hung on a wall block (where the ground spot cannot hold it): that block stays, every
// other wall and roof block is swapped. The record's one wall material is the most used one, so the block behind the sign
// may be another.
for (const template of [...TEMPLATES.values()].filter((entry) => entry.starter === true)) {
  test(`${template.id} with its sign hung on a wall block: a wall swap leaves that block and says so; a roof swap, or one where that block is already right, says nothing of it`, async () => {
    for (const { roles, holds } of [{ roles: undefined, holds: "cobblestone" }, { roles: ["roof"], holds: "cobblestone" }, { roles: undefined, holds: template.palette.wall! }] as const) {
      const materials: Materials = { wall: "dirt", roof: "gravel_block" };
      const plan = planTemplate(template, SITE, materials, {}, []);
      const sign = plan.sign!;
      const runtime = new FakeRuntime();
      runtime.walkOnNavigate = true;
      runtime.placesBuiltBlocks();
      runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, policy: DEFAULT_POLICY, inventory: Object.values(template.palette).map((name) => ({ name, count: 400 })) };
      for (const cell of plan.cells) runtime.world.set(key(cell), cell.block);
      runtime.world.set(key(sign.wall), holds);
      const house: House = { template: template.id, family: template.family, door: DOOR, facing: "north", materials, starter: true, hung: true, claim: { position: sign.position, facing: sign.facing, attach: "wall", placed: true } };
      const { context, homes } = contextOf(runtime, house);
      const result = await runStep({ skill: "improve_house", ...(roles !== undefined && { roles: [...roles] }) }, context);
      const name = `${template.id} ${roles?.join() ?? "default"} on ${holds}`;
      assert.equal(result.status, "done", `${name}: ${JSON.stringify(result)}`);
      assert.equal(runtime.world.get(key(sign.wall)), holds, `${name}: the block the sign hangs on stands`);
      assert.ok(!sentFrom(runtime).includes(key(sign.wall)), `${name}: it is not sent`);
      const swapped = plan.cells.filter((cell) => (roles === undefined ? ["wall", "roof"] : ["roof"]).includes(cell.role) && key(cell) !== key(sign.wall));
      for (const cell of swapped) assert.equal(runtime.world.get(key(cell)), template.palette[cell.role as "wall" | "roof"], `${name}: ${cell.role} ${key(cell)}`);
      assert.equal(result.status === "done" && result.detail.includes("the wall block your sign hangs on stays as it is"), roles === undefined && holds === "cobblestone", `${name}: ${JSON.stringify(result)}`);
      assert.deepEqual(homes.at(-1)?.house.materials, roles === undefined ? {} : { wall: "dirt" }, name);
      if (roles !== undefined) continue;
      // The next call from a home with that block left: nothing more to swap, and nothing is built.
      const before = builds(runtime).length;
      assert.deepEqual(await runStep({ skill: "improve_house" }, contextOf(runtime, homes.at(-1)!.house).context), { status: "failed", detail: "you have no temporary house of your own to improve" }, name);
      assert.equal(builds(runtime).length, before, name);
    }
  });
}

test("the ground under the door is never sent, even by a record naming the floor temporary", async () => {
  const { runtime, house } = standingHome({ wall: "dirt", floor: "dirt" });
  const result = await runStep({ skill: "improve_house" }, contextOf(runtime, house).context);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(!sentFrom(runtime).includes(GROUND), "the ground under the door is not sent");
  assert.equal(runtime.world.get(GROUND), "grass_block");
  // The door goes with the block it stands on only when that block is dug: the hung one stays, and no other is billed.
  assert.ok(!sentFrom(runtime).includes(key(DOOR)), "the hung door is not sent");
  assert.equal(runtime.world.get(key(DOOR)), "birch_door");
});

// A bot that died or walked off reads no cell of a house in an unloaded chunk: it goes there before it counts.
test("asked from far away, the swap walks to the house before it counts: the cells already right are not billed again", async () => {
  const { runtime, cells, house } = standingHome({ roof: "cobblestone" });
  const roofCells = cells.filter((cell) => cell.role === "roof" && cell.block !== "air").map(key).sort();
  for (const at of roofCells.slice(1)) runtime.world.set(at, "oak_planks");
  unloadedWhenFar(runtime);
  farAway(runtime, [{ name: "oak_planks", count: 1 }]);
  const result = await runStep({ skill: "improve_house", roles: ["roof"] }, contextOf(runtime, house).context);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(sentFrom(runtime), [roofCells[0]], "the one cell not yet right");
});

test("an ordinary temporary house sends its batches as before, spares the cells the plan wants empty, and fills a wall the world holds as air", async () => {
  const house: NonNullable<KnownPlace["house"]> = { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt" } };
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "cobblestone", count: 400 }, { name: "oak_planks", count: 400 }] };
  standsAsTemporary(runtime, house);
  const walls = planTemplate(templateFor("medieval-small")!, { door: house.door, facing: house.facing }, house.materials, {}, []).cells.filter((cell) => cell.role === "wall" && cell.block !== "air");
  const holeCell = walls[0]!;
  runtime.world.set(key(holeCell), "air");
  const place: KnownPlace = { name: "the small medieval house you built", detail: "door 0 64 2 facing north; stand on its roof at 0 70 0", own: true, house };
  const result = await runStep({ skill: "improve_house", roles: ["wall"] }, contextFor(runtime, { style: "medieval", ownHouse: () => place }));
  assert.equal(result.status, "done", JSON.stringify(result));
  // The plan's batches as before (every part of the house, as laid), minus the cells the plan wants empty (spec D3). A cell in
  // two calls (a door's support) is sent twice, as today: compare the cells.
  const batchCells = improvement(templateFor("medieval-small")!, house, ["wall"]).after.batches.flat();
  const todays = [...new Set(batchCells.filter((cell) => cell.block !== "air").map(key))].sort();
  assert.deepEqual([...new Set(sentFrom(runtime))].sort(), todays, "the batches as before, the planned air cells aside");
  assert.ok(sentFrom(runtime).includes(key(holeCell)), "a wall the world holds as air is filled: a stopped swap leaves such a hole");
  assert.ok(builds(runtime).flatMap((call) => call.blocks).every((cell) => cell.block_name !== "air"), "no air cell is sent");
});

test("a starter swap cut during a roof cell after the dig stops with at most one roof cell open and no record change; the same step again bills the rest, places the hole and ends done with no temporary part", async () => {
  const { runtime, cells, house } = standingHome({ roof: "cobblestone" });
  const roofCells = cells.filter((cell) => cell.role === "roof" && cell.block !== "air").map(key).sort();
  const hole = roofCells[0]!;
  const controller = new AbortController();
  cutBeforePlace(runtime, controller, hole);
  const { context: stopContext, homes } = contextOf(runtime, house, { signal: controller.signal });
  const stopped = await runStep({ skill: "improve_house", roles: ["roof"] }, stopContext);
  assert.equal(stopped.status, "stopped", JSON.stringify(stopped));
  assert.equal(runtime.world.get(hole), "air", "the hole: the dig is done, the place is not");
  const openInAir = roofCells.filter((at) => runtime.world.get(at) === "air").length;
  assert.ok(openInAir <= 1, `at most one roof cell open, ${openInAir} are in air`);
  assert.equal(homes.length, 0, "a stop leaves the record as it was");
  const rest = roofCells.filter((at) => runtime.world.get(at) !== "oak_planks");
  assert.ok(rest.length > 0, "the stop came before the last roof cell");
  const before = builds(runtime).length;
  const { context, homes: finished } = contextOf(runtime, house);
  const again = await runStep({ skill: "improve_house", roles: ["roof"] }, context);
  assert.equal(again.status, "done", JSON.stringify(again));
  assert.deepEqual(sentFrom(runtime, before), rest, "the same step bills the rest, and only those");
  assert.ok(sentFrom(runtime, before).includes(hole), "the hole is billed and placed again");
  assert.equal(runtime.world.get(hole), "oak_planks", "the hole is filled");
  assert.ok(roofCells.every((at) => runtime.world.get(at) === "oak_planks"), "every roof cell is planks");
  assert.deepEqual(finished.at(-1)?.house.materials, {}, "no temporary part left in the record");
});

test("an ordinary house swap cut during a wall cell after the dig leaves that cell in air; the same step again places it and ends done", async () => {
  const house: House = { size: "small", style: "medieval", door: { x: 0, y: 64, z: 2 }, facing: "north", materials: { wall: "dirt" } };
  const runtime = new FakeRuntime();
  runtime.placesBuiltBlocks();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: "oak_planks", count: 400 }, { name: "cobblestone", count: 400 }] };
  // Every cell of the house stands as built, the walls of dirt: the last wall in send order is the only one left, so the cut
  // leaves the hole as the only open cell.
  const template = templateFor("medieval-small")!;
  for (const cell of planTemplate(template, { door: house.door, facing: house.facing }, house.materials, {}, []).cells) {
    if (cell.block !== "air") runtime.world.set(key(cell), cell.role === "wall" ? "dirt" : cell.block);
  }
  const place: KnownPlace = { name: "the small medieval house you built", detail: "door 0 64 2 facing north; stand on its roof at 0 70 0", own: true, house };
  const sendOrder = improvement(template, house, ["wall"]).after.batches.flat().filter((cell) => cell.block !== "air" && cell.role === "wall").map(key);
  const hole = sendOrder.at(-1)!;
  const wallCells = sendOrder;
  const controller = new AbortController();
  cutBeforePlace(runtime, controller, hole);
  const stopped = await runStep({ skill: "improve_house", roles: ["wall"] }, contextFor(runtime, { style: "medieval", ownHouse: () => place, signal: controller.signal }));
  assert.equal(stopped.status, "stopped", JSON.stringify(stopped));
  assert.equal(runtime.world.get(hole), "air", "the hole: the dig is done, the place is not");
  const before = builds(runtime).length;
  const again = await runStep({ skill: "improve_house", roles: ["wall"] }, contextFor(runtime, { style: "medieval", ownHouse: () => place }));
  assert.equal(again.status, "done", JSON.stringify(again));
  assert.ok(sentFrom(runtime, before).includes(hole), "the hole is billed and placed again");
  assert.equal(runtime.world.get(hole), "oak_planks", "the hole is filled");
  assert.ok(wallCells.every((at) => runtime.world.get(at) === "oak_planks"), "every wall cell is planks");
});

test("the default swap of a small home leaves its hung birch door alone: the walls and the roof are swapped, the door is not sent", async () => {
  const { runtime, house } = standingHome({ wall: "dirt", roof: "cobblestone", door: "birch_door" });
  const { context, homes } = contextOf(runtime, house);
  const result = await runStep({ skill: "improve_house" }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.ok(!sentFrom(runtime).includes(key(DOOR)), "no door cell is sent");
  assert.equal(runtime.world.get(key(DOOR)), "birch_door", "the birch door stands");
  assert.deepEqual(homes.at(-1)?.house.materials, { door: "birch_door" }, "the door stays temporary in the record");
});

test("a step that names the door swaps the hung birch door for an oak door, one cell per call, and nothing else", async () => {
  const { runtime, cells, house } = standingHome({ door: "birch_door" });
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "oak_door", count: 2 }] };
  const doorKeys = cells.filter((cell) => cell.role === "door").map(key);
  const { context, homes } = contextOf(runtime, house);
  const result = await runStep({ skill: "improve_house", roles: ["door"] }, context);
  assert.equal(result.status, "done", JSON.stringify(result));
  for (const call of builds(runtime)) assert.equal(call.blocks.length, 1, "one cell per call");
  assert.ok(sentFrom(runtime).length > 0 && sentFrom(runtime).every((at) => doorKeys.includes(at)), "only door cells are sent");
  assert.equal(runtime.world.get(key(DOOR)), "oak_door", "the door is swapped");
  assert.deepEqual(homes.at(-1)?.house.materials, {}, "no temporary part left in the record");
});

test("a small home whose only temporary part is its door is not 'done' with nothing: the answer names the step that swaps it", async () => {
  const { runtime, house } = standingHome({ door: "birch_door" });
  const result = await runStep({ skill: "improve_house" }, contextOf(runtime, house).context);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.ok(result.status === "failed" && result.detail.includes('roles ["door"]'), JSON.stringify(result));
  assert.equal(runtime.submitted.length, 0, "nothing sent");
});

test("a swap whose first box read fails keeps every changed cell: all of them are billed, none is sent", async () => {
  const { runtime, house } = standingHome({ roof: "cobblestone" });
  runtime.snapshot = { ...runtime.snapshot, inventory: [] };
  runtime.blocksIn = async () => { throw new Error("view_blocks timed out"); };
  const changed = improvement(TEMPLATE, house, ["roof"]).changed.filter((cell) => cell.block !== "air");
  const result = await runStep({ skill: "improve_house", roles: ["roof"] }, contextOf(runtime, house).context);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.deepEqual(result.status === "failed" ? result.bill : [], [{ item: "oak_planks", count: changed.length }]);
  assert.equal(runtime.submitted.length, 0, "nothing sent for want of planks");
});

test("a body down thrown by the box read ends the swap as a body-down step does: nothing is built", async () => {
  const { runtime, house } = standingHome({ roof: "cobblestone" });
  const error = bodyDownError();
  runtime.blocksIn = async () => { throw error; };
  await assert.rejects(runStep({ skill: "improve_house", roles: ["roof"] }, contextOf(runtime, house).context), (thrown: unknown) => thrown === error);
  assert.equal(builds(runtime).length, 0, "nothing built");
});

test("a swap that leaves one cell not yet right says the count, keeps the record, and the same step again sends only that cell and ends done", async () => {
  const { runtime, cells, house } = standingHome({ roof: "cobblestone" });
  const roofCells = cells.filter((cell) => cell.role === "roof" && cell.block !== "air").map(key).sort();
  const wrong = roofCells[0]!;
  const submit = runtime.submit.bind(runtime);
  let spoiled = false;
  runtime.submit = async (tool, input) => {
    const state = await submit(tool, input);
    if (!spoiled && tool === "build_structure" && (input.blocks as readonly Position[]).some((block) => key(block) === wrong)) {
      spoiled = true;
      runtime.world.set(wrong, "cobblestone");
    }
    return state;
  };
  const { context, homes } = contextOf(runtime, house);
  const failed = await runStep({ skill: "improve_house", roles: ["roof"] }, context);
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.ok(failed.status === "failed" && failed.detail.startsWith("1 cells of "), JSON.stringify(failed));
  assert.equal(homes.length, 0, "the record is kept");
  const before = builds(runtime).length;
  const again = await runStep({ skill: "improve_house", roles: ["roof"] }, contextOf(runtime, house).context);
  assert.equal(again.status, "done", JSON.stringify(again));
  assert.deepEqual(sentFrom(runtime, before), [wrong], "the same step sends only the cell not yet right");
  assert.ok(roofCells.every((at) => runtime.world.get(at) === "oak_planks"), "every roof cell is planks");
});

test("a swap whose last box read fails says the read failed, not how many cells hold blocks; the same step again builds nothing and ends done", async () => {
  const { runtime, house } = standingHome({ roof: "cobblestone" });
  const read = runtime.blocksIn.bind(runtime);
  let broken = true;
  runtime.blocksIn = async (min, max) => {
    if (broken && builds(runtime).length > 0) throw new Error("view_blocks timed out");
    return read(min, max);
  };
  const { context, homes } = contextOf(runtime, house);
  const failed = await runStep({ skill: "improve_house", roles: ["roof"] }, context);
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.match(JSON.stringify(failed), /could not read your .* to check the swap/u);
  assert.equal(homes.length, 0, "the record is kept");
  broken = false;
  const before = builds(runtime).length;
  const again = await runStep({ skill: "improve_house", roles: ["roof"] }, contextOf(runtime, house).context);
  assert.equal(again.status, "done", JSON.stringify(again));
  assert.equal(builds(runtime).length, before, "nothing built: every cell already holds its target");
});
