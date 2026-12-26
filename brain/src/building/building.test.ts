import assert from "node:assert/strict";
import test from "node:test";
import { batchCells, billOfMaterials, buildBatches, FACING_VECTOR, MAX_BATCH_CELLS, placeBlueprint, shortfall, type Blueprint, type Facing, type Position, type Role, type WorldCell } from "./blueprint.ts";
import { houseBox } from "./house-site.ts";
import { improvement } from "./materials.ts";
import { chooseSite, planTemplate } from "./plan.ts";
import { fullCube, supportGroups } from "./support.ts";
import { housesOf, TEMPLATES, templateFor, type Template } from "./templates.ts";

const FACINGS: readonly Facing[] = ["north", "south", "east", "west"];

/** The six classic houses, the ones with the symmetric, stair-roofed shape these tests describe. */
const classicFiles: readonly Template[] = [...TEMPLATES.values()].filter((template) => template.classic !== undefined);
const shipped = (id: string): Template => {
  const template = templateFor(id);
  if (template === undefined) throw new Error(`the template ${id} is not shipped`);
  return template;
};
const medieval = shipped("medieval-small");

function blueprints(): [string, Blueprint][] {
  return classicFiles.map((template): [string, Blueprint] => [template.id, template.blueprint]);
}

const key = (cell: { x: number; y: number; z: number }) => `${cell.x},${cell.y},${cell.z}`;

test("a small medieval house has the expected bill of materials", () => {
  const plan = planTemplate(medieval, chooseSite({ x: 0, y: 64, z: 0 }, null));
  assert.deepEqual(plan.bill, [
    { item: "spruce_stairs", count: 42 },
    { item: "oak_planks", count: 36 },
    { item: "oak_log", count: 24 },
    { item: "cobblestone", count: 16 },
    { item: "spruce_slab", count: 7 },
    { item: "glass_pane", count: 3 },
    { item: "oak_door", count: 1 },
  ]);
});

test("houses are symmetric about the door, roofed over every floor cell, and buildable from the ground up", () => {
  for (const [name, blueprint] of blueprints()) {
    const door = blueprint.cells.find((cell) => cell.role === "door")!;
    const roles = new Map(blueprint.cells.map((cell) => [key(cell), cell.role]));
    for (const cell of blueprint.cells) {
      assert.equal(roles.get(key({ ...cell, x: 2 * door.x - cell.x })), cell.role, `${name}: ${key(cell)} has no mirror`);
    }

    const solid = blueprint.cells.filter((cell) => cell.role !== "air");
    for (const floor of solid.filter((cell) => cell.role === "floor")) {
      assert.ok(solid.some((cell) => cell.x === floor.x && cell.z === floor.z && cell.y > 1), `${name}: floor ${key(floor)} has no roof`);
    }

    // Placement needs a face to click: the ground layer rests on the ground, every other block on a placed one.
    const placed = new Set(solid.filter((cell) => cell.y === 0).map(key));
    let grew = true;
    while (grew) {
      grew = false;
      for (const cell of solid) {
        if (placed.has(key(cell))) continue;
        const neighbours = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
        if (neighbours.some(([dx, dy, dz]) => placed.has(key({ x: cell.x + dx!, y: cell.y + dy!, z: cell.z + dz! })))) {
          placed.add(key(cell));
          grew = true;
        }
      }
    }
    assert.deepEqual(solid.filter((cell) => !placed.has(key(cell))).map(key), [], `${name}: floating blocks`);
  }
});

test("a placed house keeps its door on the site, its doorstep in front and its rooms behind, whatever the facing", () => {
  const { blueprint, palette } = shipped("japanese-medium");
  const door = { x: 100, y: 64, z: -40 };
  for (const facing of FACINGS) {
    const cells = placeBlueprint(blueprint, palette, door, facing);
    const [fx, fz] = FACING_VECTOR[facing];
    assert.deepEqual(cells.filter((cell) => cell.role === "door").map(key), [key(door)]);
    assert.deepEqual(cells.filter((cell) => cell.role === "air" && (cell.x - door.x) * fx + (cell.z - door.z) * fz === 1).map(key).sort(),
      [key({ x: door.x + fx, y: 64, z: door.z + fz }), key({ x: door.x + fx, y: 65, z: door.z + fz })].sort());
    for (const cell of cells.filter((cell) => cell.role === "floor" || cell.role === "foundation")) {
      assert.ok((cell.x - door.x) * fx + (cell.z - door.z) * fz <= 0, `${facing}: floor ${key(cell)} in front of the door`);
    }
    assert.equal(new Set(cells.map(key)).size, cells.length);
    assert.deepEqual(billOfMaterials(cells), billOfMaterials(placeBlueprint(blueprint, palette, door, "north")));
  }
});

test("the site is behind the bot, the door facing the requester, and the bot stands outside every cell", () => {
  const bot = { x: 10.5, y: 64, z: 10.5 };
  assert.deepEqual(chooseSite(bot, { x: 20, y: 64, z: 12 }), { door: { x: 8, y: 64, z: 10 }, facing: "east" });
  assert.deepEqual(chooseSite(bot, { x: 9, y: 64, z: 2 }), { door: { x: 10, y: 64, z: 12 }, facing: "north" });
  assert.deepEqual(chooseSite(bot, null), { door: { x: 10, y: 64, z: 12 }, facing: "north" });
  for (const toward of [{ x: 20, y: 64, z: 10 }, { x: 0, y: 64, z: 10 }, { x: 10, y: 64, z: 20 }, { x: 10, y: 64, z: 0 }]) {
    for (const template of classicFiles) {
      const plan = planTemplate(template, chooseSite(bot, toward));
      const feet = [key({ x: 10, y: 64, z: 10 }), key({ x: 10, y: 65, z: 10 })];
      assert.ok(plan.cells.every((cell) => !feet.includes(key(cell))), `${template.id} toward ${key(toward)} covers the bot`);
    }
  }
});

test("batches go one layer at a time bottom up within the runtime limit, the hand's door in a call of its own with the block under it, then clear every air cell again", () => {
  const plan = planTemplate(shipped("medieval-medium"), chooseSite({ x: 0, y: 64, z: 0 }, null));
  const { batches } = plan;
  assert.ok(batches.length >= 3);
  assert.ok(batches.every((batch) => batch.length <= MAX_BATCH_CELLS));
  // The door's call and the call of the walls beside it, right before, are no layers of their own (plan 2026-12-24-door-first).
  const doorCall = batches.findIndex((batch) => batch.some((cell) => cell.role === "door"));
  const body = batches.slice(0, -1).filter((_, index) => index !== doorCall && index !== doorCall - 1);
  assert.ok(body.every((batch) => batch.every((cell) => cell.y === batch[0]!.y)), "one layer per batch");
  assert.deepEqual(body.map((batch) => batch[0]!.y), [...new Set(plan.cells.map((cell) => cell.y))].sort((a, b) => a - b));
  const door = plan.batches.flat().find((cell) => cell.role === "door")!;
  const holding = batches.filter((batch) => batch.some((cell) => cell.role === "door"));
  assert.equal(holding.length, 1, "the door sits in one call");
  assert.ok(holding[0]!.some((cell) => key(cell) === key({ ...door, y: door.y - 1 })), "the block under the door is in the door's call");
  const doorway = [key(door), key({ ...door, y: door.y + 1 })];
  for (const batch of batches) {
    for (const cell of doorway) assert.ok(!batch.some((entry) => entry.block === "air" && key(entry) === cell), "no call digs air at the door or above it");
  }
  const clearing = batches.at(-1)!;
  assert.ok(clearing.every((cell) => cell.block === "air"));
  assert.deepEqual(
    clearing.map(key).sort(),
    plan.cells.filter((cell) => cell.role === "air" && !doorway.includes(key(cell))).map(key).sort(),
    "the clearing pass re-digs the room and the doorstep, not the doorway a finished door stands in",
  );

  const cell = (y: number): WorldCell => ({ x: 0, y, z: 0, block: "stone", role: "wall" });
  const layers = [...Array(3).fill(cell(0)), ...Array(4).fill(cell(1)), ...Array(12).fill(cell(2))];
  assert.deepEqual(batchCells(layers).map((batch) => batch.map((entry) => entry.y).join("")), ["000", "1111", "222222222222"]);
  assert.deepEqual(batchCells(layers, 5).map((batch) => batch.map((entry) => entry.y).join("")), ["000", "1111", "22222", "22222", "22"]);
  assert.equal(buildBatches(layers, 5).length, 5, "no air, no door: the layers only");
});

test("the shortfall counts what the inventory lacks, across stacks", () => {
  const bill = [{ item: "oak_planks", count: 70 }, { item: "cobblestone", count: 16 }, { item: "oak_door", count: 1 }];
  const inventory = [{ name: "oak_planks", count: 64 }, { name: "oak_planks", count: 3 }, { name: "cobblestone", count: 20 }];
  assert.deepEqual(shortfall(bill, inventory), [{ item: "oak_planks", count: 3 }, { item: "oak_door", count: 1 }]);
});

test("a shaped cell turns with the site: stairs keep facing up their slope and a beam keeps lying along its wall", () => {
  const blueprint: Blueprint = {
    name: "test",
    size: { x: 3, y: 2, z: 2 },
    cells: [
      { x: 1, y: 0, z: 0, role: "door" },
      { x: 0, y: 1, z: 1, role: "roof", shape: "stairs", facing: "north", half: "bottom" },
      { x: 1, y: 1, z: 1, role: "trim", axis: "x" },
      { x: 2, y: 1, z: 1, role: "roof", shape: "slab", half: "bottom" },
    ],
  };
  const variants = { roof: { stairs: "spruce_stairs", slab: "spruce_slab" } };
  const turned = { north: ["north", "x"], south: ["south", "x"], east: ["east", "z"], west: ["west", "z"] } as const;
  for (const facing of FACINGS) {
    const cells = placeBlueprint(blueprint, medieval.palette, { x: 0, y: 64, z: 0 }, facing, variants);
    const stairs = cells.find((cell) => cell.block === "spruce_stairs")!;
    const beam = cells.find((cell) => cell.role === "trim")!;
    const slab = cells.find((cell) => cell.block === "spruce_slab")!;
    assert.equal(stairs.facing, turned[facing][0], `stairs, door facing ${facing}`);
    assert.equal(stairs.half, "bottom");
    assert.equal(beam.axis, turned[facing][1], `beam, door facing ${facing}`);
    assert.equal(slab.half, "bottom");
    assert.equal(slab.facing, undefined);
  }
});

test("a shaped cell whose role has no variant in the style is the role's full block, with no stair or slab state", () => {
  const blueprint: Blueprint = {
    name: "test",
    size: { x: 2, y: 2, z: 2 },
    cells: [
      { x: 0, y: 0, z: 0, role: "door" },
      { x: 1, y: 1, z: 1, role: "roof", shape: "stairs", facing: "north", half: "bottom" },
    ],
  };
  const roof = placeBlueprint(blueprint, medieval.palette, { x: 0, y: 64, z: 0 }, "north").find((cell) => cell.role === "roof")!;
  assert.deepEqual(roof, { x: 1, y: 65, z: 1, block: "spruce_planks", role: "roof" });
});

test("roofs are stairs facing up their slope with a slab ridge; beams lie along their wall and pillars stand", () => {
  for (const [name, blueprint] of blueprints()) {
    const cells = blueprint.cells;
    const at = new Map(cells.map((cell) => [key(cell), cell]));
    const roofs = cells.filter((cell) => cell.role === "roof" && cell.shape !== undefined);
    assert.ok(roofs.length > 0, `${name} has a shaped roof`);
    for (const cell of roofs) {
      if (cell.shape === "slab") {
        assert.equal(cell.half, "bottom", `${name} ridge ${key(cell)}`);
        continue;
      }
      assert.equal(cell.half, "bottom", `${name} ${key(cell)}`);
      // Up the slope: the cell one step that way, one block higher, is roof too (or the ridge above the top row).
      const step = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }[cell.facing!];
      const above = at.get(key({ x: cell.x + step[0], y: cell.y + 1, z: cell.z + step[1] }));
      const across = at.get(key({ x: cell.x + step[0], y: cell.y, z: cell.z + step[1] }));
      assert.ok(above?.role === "roof" || across?.role === "roof" || across?.role === "air" || across?.role === "wall", `${name} ${key(cell)} faces ${cell.facing}, up its slope`);
    }
    for (const cell of cells.filter((c) => c.role === "trim")) {
      const along = at.get(key({ x: cell.x + 1, y: cell.y, z: cell.z }))?.role === "trim" || at.get(key({ x: cell.x - 1, y: cell.y, z: cell.z }))?.role === "trim"
        || at.get(key({ x: cell.x + 1, y: cell.y, z: cell.z }))?.role === "pillar" || at.get(key({ x: cell.x - 1, y: cell.y, z: cell.z }))?.role === "pillar";
      assert.equal(cell.axis, along ? "x" : "z", `${name} trim ${key(cell)}`);
    }
    assert.ok(cells.filter((cell) => cell.role === "pillar").every((cell) => cell.axis === "y"), `${name} pillars stand`);
  }
});

// Every house template, not only the six classic ones: a bot's own house of any template is built inside its home plot.
test("every house fits its home plot: no cell of it, nor of its box, reaches more than 9 blocks from the door or 4 below it", () => {
  const door = { x: 0, y: 64, z: 0 };
  for (const template of housesOf(TEMPLATES)) {
    for (const facing of FACINGS) {
      const label = `${template.id} ${facing}`;
      const plan = planTemplate(template, { door, facing });
      const box = houseBox(plan.batches.flat());
      const cells: { x: number; y: number; z: number }[] = [...plan.cells];
      for (let x = box.min.x; x <= box.max.x; x += 1) for (let y = box.min.y; y <= box.max.y; y += 1) for (let z = box.min.z; z <= box.max.z; z += 1) cells.push({ x, y, z });
      for (const cell of cells) {
        const reach = { x: Math.abs(cell.x - door.x), z: Math.abs(cell.z - door.z), up: cell.y - door.y, down: door.y - cell.y };
        assert.ok(reach.x <= 9 && reach.z <= 9 && reach.up <= 9 && reach.down <= 4, `${label}: cell ${key(cell)} is out of the home plot (reach ${JSON.stringify(reach)})`);
      }
    }
  }
});

// The wall blocks left and right of a hand door's lower half go in before the door: a door standing with no wall beside it
// traps a bot (plan 2026-12-24-door-first, Task 1).
const DOOR_AT: Position = { x: 0, y: 64, z: 0 };
/** The two cells beside a door at `DOOR_AT` facing each way, along the wall. */
const BESIDE: Readonly<Record<Facing, readonly [Position, Position]>> = {
  north: [{ x: -1, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }],
  south: [{ x: -1, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }],
  east: [{ x: 0, y: 64, z: -1 }, { x: 0, y: 64, z: 1 }],
  west: [{ x: 0, y: 64, z: -1 }, { x: 0, y: 64, z: 1 }],
};

/** The calls of `batches` holding the cell at `spot`, by index. */
const callsOf = (batches: readonly (readonly WorldCell[])[], spot: Position) => batches.flatMap((batch, index) => (batch.some((cell) => key(cell) === key(spot)) ? [index] : []));

/** Every shipped house and small home: each is planned with a hand's door. */
const dwellings: readonly Template[] = [...TEMPLATES.values()].filter((template) => template.structure === "house");

/** The call that holds the door at `DOOR_AT`: the only one. */
function doorCallOf(batches: readonly (readonly WorldCell[])[], why: string): number {
  const [doorCall, ...others] = callsOf(batches, DOOR_AT);
  assert.deepEqual(others, [], why);
  return doorCall!;
}

test("every house lays its floor, then the two wall blocks beside its door, then the door with the block under it, each billed once", () => {
  const footing = { ...DOOR_AT, y: DOOR_AT.y - 1 };
  for (const template of dwellings) {
    for (const facing of FACINGS) {
      const why = `${template.id} facing ${facing}`;
      const plan = planTemplate(template, { door: DOOR_AT, facing });
      const doorCall = doorCallOf(plan.batches, why);
      assert.deepEqual(plan.batches[doorCall]!.map(key).sort(), [key(footing), key(DOOR_AT)], `${why}: the door's call`);
      assert.deepEqual(callsOf(plan.batches, footing), [doorCall - 2, doorCall], `${why}: the block under the door`);
      for (const side of BESIDE[facing]) {
        assert.ok(fullCube(plan.cells.find((cell) => key(cell) === key(side))!.block), `${why}: ${key(side)} is a full block`);
        assert.deepEqual(callsOf(plan.batches, side), [doorCall - 1], `${why}: ${key(side)}`);
        assert.ok(!callsOf(plan.batches, { ...side, y: side.y + 1 }).includes(doorCall - 1), `${why}: only the lower cells move`);
      }
      // Side blocks in the floor's call went up while the floor behind them still held earth: from outside they hid those
      // cells and the builder walked to and fro until it stopped (adobe-pueblo, roof-counted saltbox: 0 of 4, 2026-12-24).
      for (const [index, batch] of plan.batches.slice(0, doorCall).entries()) {
        const levels = new Set(batch.filter((cell) => cell.role !== "air").map((cell) => cell.y));
        assert.equal(levels.size, 1, `${why}: call ${index + 1} of the first stage spans the levels ${[...levels].join(", ")}`);
      }
      assert.ok(doorCall <= plan.stages[0]!.last, `${why}: the door's call is in the first stage`);
      const billed = plan.stages.flatMap((stage) => plan.stageBill(stage));
      for (const { item, count } of plan.bill) assert.equal(billed.filter((entry) => entry.item === item).reduce((sum, entry) => sum + entry.count, 0), count, `${why}: ${item}`);
    }
  }
});

// Log-cabin's side logs lie along x, so they are placed against the logs beside them, which came with the walls: 0 of 6 in game.
test("after each call, every block sent so far can be placed with nothing that a later call brings", () => {
  for (const template of dwellings) {
    for (const facing of FACINGS) {
      const plan = planTemplate(template, { door: DOOR_AT, facing });
      for (let calls = 1; calls <= plan.batches.length; calls += 1) {
        const waiting = supportGroups(plan.batches.slice(0, calls).flat()).unsupported.map((cell) => `${key(cell)} ${cell.block}`);
        assert.deepEqual(waiting, [], `${template.id} facing ${facing}: after call ${calls}`);
      }
    }
  }
});

test("a door of another wood than the template's takes its neighbours too", () => {
  for (const facing of ["north", "east"] as const) {
    const plan = planTemplate(medieval, { door: DOOR_AT, facing }, { door: "birch_door" });
    for (const side of BESIDE[facing]) assert.deepEqual(callsOf(plan.batches, side), [callsOf(plan.batches, DOOR_AT)[0]! - 1], `${facing} ${key(side)}`);
    assert.equal(plan.stages.map((stage) => stage.name).join(","), "floor,walls,roof,finish", facing);
  }
});

const porchCell = (x: number, y: number, z: number, block: string, role: Role = "wall"): WorldCell => ({ x, y, z, block, role });
/** A row of floor, x -2 to 2 but for `dug`, under a door row holding `row` (x to block) and a door at each x of `doors`. */
function porch(row: Readonly<Record<number, string>>, doors: readonly number[] = [0], dug: readonly number[] = []): WorldCell[] {
  return [
    ...[-2, -1, 0, 1, 2].map((x) => (dug.includes(x) ? porchCell(x, 0, 0, "air", "air") : porchCell(x, 0, 0, "cobblestone", "floor"))),
    ...Object.entries(row).map(([x, block]) => porchCell(Number(x), 1, 0, block)),
    ...doors.map((x) => porchCell(x, 1, 0, "oak_door", "door")),
  ];
}
/** The x of the door row's wall cells the call before the door's holds, sorted. */
function beforeTheDoor(cells: readonly WorldCell[]): number[] {
  const batches = buildBatches(cells);
  const doorCall = batches.findIndex((batch) => batch.some((entry) => entry.role === "door"));
  return batches[doorCall - 1]!.filter((entry) => entry.y === 1 && entry.role === "wall").map((entry) => entry.x).sort((a, b) => a - b);
}

test("only a full block on a full block goes before the door: a pane, a side over a dug cell and a wall two cells away stay in their layer", () => {
  assert.deepEqual(beforeTheDoor(porch({ [-2]: "oak_planks", [-1]: "oak_planks", 1: "oak_planks", 2: "oak_planks" })), [-1, 1], "a plain wall: both sides, no farther");
  assert.deepEqual(beforeTheDoor(porch({ [-1]: "oak_planks", 1: "glass_pane" })), [-1], "a pane");
  assert.deepEqual(beforeTheDoor(porch({ [-1]: "oak_planks", 1: "oak_planks" }, [0], [1])), [-1], "nothing under it");
  assert.deepEqual(beforeTheDoor(porch({ [-1]: "glass_pane", 1: "oak_stairs" })), [], "a door with no full neighbour");
});

test("a side block that rests only on the wall beside it brings that wall along before the door", () => {
  // Logs along x are placed against a neighbour's east or west face, never the floor: each waits for the one farther out.
  const lying = porch({ [-2]: "oak_log", [-1]: "oak_log", 1: "oak_planks" })
    .map((entry) => (entry.block === "oak_log" && entry.x === -1 ? { ...entry, axis: "x" as const } : entry));
  assert.deepEqual(beforeTheDoor(lying), [-2, -1, 1]);
});

test("a side that rests only on something above its level stays in its layer", () => {
  // The log lies along x beside a top-half stair hanging under a beam: both can be placed only once the beam stands.
  const cells = [
    ...porch({ 1: "oak_planks" }),
    { ...porchCell(-1, 1, 0, "oak_log"), axis: "x" as const },
    { ...porchCell(-2, 1, 0, "oak_stairs"), half: "top" as const },
    porchCell(-2, 2, 0, "oak_planks"), porchCell(-3, 2, 0, "oak_planks"), porchCell(-3, 2, 1, "oak_planks"), porchCell(-3, 1, 1, "oak_planks"),
  ];
  assert.deepEqual(beforeTheDoor(cells), [1]);
});

test("the sides' call comes after the floor under them, also when the floor takes several calls", () => {
  const batches = buildBatches(porch({ [-1]: "oak_planks", 1: "oak_planks" }), 1);
  const callAt = (x: number, y: number) => batches.findIndex((batch) => batch.some((entry) => entry.x === x && entry.y === y));
  for (const x of [-1, 1]) assert.ok(callAt(x, 1) > callAt(x, 0), `the side at x ${x} after the block under it`);
});

test("a double door takes its two outer neighbours into the call before the door's, and both leaves go in one call", () => {
  const cells = porch({ [-1]: "oak_planks", 2: "oak_planks" }, [0, 1]);
  assert.deepEqual(beforeTheDoor(cells), [-1, 2]);
  assert.deepEqual(buildBatches(cells)[2]!.map(key).sort(), ["0,0,0", "0,1,0", "1,0,0", "1,1,0"]);
});

test("an iron door's neighbours stay in their layer: it goes last, after the walls", () => {
  const plan = planTemplate(medieval, { door: DOOR_AT, facing: "north" }, { door: "iron_door" });
  for (const side of BESIDE.north) {
    // The iron door's doorway is air in its layer's call; a hand door's sides have a call of their own without it.
    const [call] = callsOf(plan.batches, side);
    assert.equal(call, callsOf(plan.batches, DOOR_AT)[0], `${key(side)}: in its layer's call`);
  }
});

test("a change of the walls' material changes the blocks beside the door too, in the call before the door's, billed once", () => {
  const { after, bill } = improvement(medieval, { door: DOOR_AT, facing: "north", materials: { wall: "dirt" } }, ["wall"]);
  for (const side of BESIDE.north) {
    assert.deepEqual(callsOf(after.batches, side), [callsOf(after.batches, DOOR_AT)[0]! - 1], key(side));
    assert.equal(after.cells.find((entry) => key(entry) === key(side))!.block, "oak_planks");
  }
  assert.deepEqual(bill, [{ item: "oak_planks", count: after.cells.filter((entry) => entry.role === "wall").length }]);
});
