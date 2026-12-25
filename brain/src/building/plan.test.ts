import assert from "node:assert/strict";
import test from "node:test";
import { billOfMaterials, blueprintSchema, describeMaterials, placeBlueprint, placeSign, type Facing, type Position, type WorldCell } from "./blueprint.ts";
import { houseBox } from "./house-site.ts";
import { catalogueLine, chooseSite, planTemplate, siteAt } from "./plan.ts";
import minecraftData from "minecraft-data";
import { housesOf, TEMPLATES, templateFor, type Template } from "./templates.ts";

const site = chooseSite({ x: 0, y: 64, z: 0 }, null);
const medieval = templateFor("medieval-small")!;
/** The door of every house sits at this site: one site for each house, so its calls can be read cell by cell. */
const DOOR_SITE = { door: { x: 0, y: 64, z: 0 }, facing: "north" } as const;
/** The stage names of each house as its calls fall (spec D1: the finish stage stays where a house has air, not in hanok and minka). */
const STAGE_NAMES: Readonly<Record<string, string>> = {
  "adobe-pueblo": "floor,walls,terrace,upper level",
  hanok: "floor,walls,roof",
  "japanese-medium": "floor,walls,roof,finish",
  "japanese-small": "floor,walls,roof,finish",
  "log-cabin": "floor,walls,roof,finish",
  "medieval-medium": "floor,walls,roof,finish",
  "medieval-small": "floor,walls,roof,finish",
  minka: "floor,walls,roof",
  "ndebele-house": "floor,walls,roof,finish",
  "pagoda-house": "terrace,lower storey,upper storey,roof",
  rondavel: "floor,walls,roof",
  "rustic-medium": "floor,walls,roof,finish",
  "rustic-small": "floor,walls,roof,finish",
  "sahel-mud-house": "floor,walls,roof,finish",
  saltbox: "floor,walls,roof,finish",
};

test("sign spot rotates with the door and stays outside the build", () => {
  const expected = {
    north: { x: 1, y: -60, z: -1 }, east: { x: 1, y: -60, z: 1 },
    south: { x: -1, y: -60, z: 1 }, west: { x: -1, y: -60, z: -1 },
  } as const;
  for (const facing of Object.keys(expected) as Facing[]) {
    const plan = planTemplate(medieval, { door: { x: 0, y: -60, z: 0 }, facing });
    const spot = plan.sign!;
    assert.deepEqual(spot.position, expected[facing]);
    assert.equal(spot.facing, facing);
    assert.deepEqual(spot.support, { ...spot.position, y: spot.position.y - 1 });
    assert.ok(plan.cells.some((cell) => cell.role === "wall" && cell.x === spot.wall.x && cell.y === spot.wall.y && cell.z === spot.wall.z));
    const box = houseBox(plan.batches.flat());
    for (const axis of ["x", "y", "z"] as const) assert.ok(spot.position[axis] >= box.min[axis] && spot.position[axis] <= box.max[axis]);
    assert.ok(plan.batches.flat().every((cell) => cell.x !== spot.position.x || cell.y !== spot.position.y || cell.z !== spot.position.z));
    assert.deepEqual(plan.bill, billOfMaterials(plan.cells));
  }
});

test("every plan carries the sign spot of its template's sign cell", () => {
  for (const template of TEMPLATES.values()) {
    if (template.structure === "house") assert.notEqual(planTemplate(template, site).sign, null, template.id);
  }
});

test("blueprint sign validates bounds, occupancy and both doorway walk cells", () => {
  const blueprint = medieval.blueprint;
  const door = blueprint.cells.find((cell) => cell.role === "door")!;
  const sign = blueprint.sign!;
  assert.equal(placeSign({ ...blueprint, sign: undefined }, { x: 0, y: 0, z: 0 }, "north"), null);
  for (const bad of [
    { ...sign, x: blueprint.size.x },
    { ...sign, x: door.x, y: door.y, z: door.z },
    { ...sign, x: door.x, y: door.y, z: door.z - 1 },
    { ...sign, x: door.x, y: door.y + 1, z: door.z - 1 },
  ]) assert.equal(blueprintSchema.safeParse({ ...blueprint, sign: bad }).success, false);
  assert.equal(blueprintSchema.safeParse(blueprint).success, true);
  assert.equal(blueprintSchema.safeParse({ ...blueprint, cells: [...blueprint.cells, { ...sign, role: "air" }] }).success, true);
  assert.equal(placeSign({ ...blueprint, sign: { ...sign, facing: "east" } }, { x: 0, y: 0, z: 0 }, "east")?.facing, "south");
});

test("a role built with another block takes it in every cell of the role, the others stay the template's", () => {
  const plain = planTemplate(medieval, site);
  const dirt = planTemplate(medieval, site, { wall: "dirt" });
  assert.equal(dirt.cells.length, plain.cells.length);
  plain.cells.forEach((cell, index) => {
    const other = dirt.cells[index]!;
    assert.equal(other.block, cell.role === "wall" ? "dirt" : cell.block, `${cell.x},${cell.y},${cell.z} ${cell.role}`);
  });
  assert.deepEqual(dirt.materials, { wall: "dirt" });
  assert.deepEqual(plain.materials, {});
  assert.equal(dirt.bill.find((entry) => entry.item === "dirt")?.count, plain.cells.filter((cell) => cell.role === "wall").length);
  assert.equal(dirt.bill.find((entry) => entry.item === "oak_planks")?.count, 36 - plain.cells.filter((cell) => cell.role === "wall").length);
});

test("a block named for a role the template has none for changes nothing and is not kept as a material", () => {
  // medieval has no accent or railing: no cell asks them, so a house "built with" them is the plain house, not a temporary one
  const plain = planTemplate(medieval, site);
  const named = planTemplate(medieval, site, { accent: "dirt", railing: "air", wall: "dirt" });
  assert.deepEqual(named.materials, { wall: "dirt" });
  assert.deepEqual(planTemplate(medieval, site, { accent: "dirt" }).materials, {});
  assert.deepEqual(planTemplate(medieval, site, { accent: "dirt" }).cells, plain.cells);
});

test("pillars and trim built with another block ask no log axis (live 2026-10-10: cobblestone corners never audited right)", () => {
  const plain = planTemplate(medieval, site);
  assert.ok(plain.cells.some((cell) => (cell.role === "pillar" || cell.role === "trim") && cell.axis !== undefined));
  const plan = planTemplate(medieval, site, { pillar: "cobblestone", trim: "cobblestone" });
  const frame = plan.cells.filter((cell) => cell.role === "pillar" || cell.role === "trim");
  assert.ok(frame.length > 0 && frame.every((cell) => cell.block === "cobblestone" && cell.axis === undefined));
});

test("a roof built with another block builds full blocks: the template's stairs and slabs are not asked", () => {
  const plan = planTemplate(medieval, site, { roof: "dirt" });
  const roof = plan.cells.filter((cell) => cell.role === "roof");
  assert.ok(roof.length > 0 && roof.every((cell) => cell.block === "dirt" && cell.facing === undefined && cell.half === undefined));
  assert.ok(plan.bill.every((entry) => entry.item !== "spruce_stairs" && entry.item !== "spruce_slab"));
  assert.ok(planTemplate(medieval, site, { wall: "dirt" }).bill.some((entry) => entry.item === "spruce_stairs"));
  // Legacy oak, with no saved shapes, is full blocks too.
  assert.ok(planTemplate(medieval, site, { roof: "oak_planks" }).cells.filter((cell) => cell.role === "roof").every((cell) => cell.block === "oak_planks" && cell.facing === undefined && cell.half === undefined));
});

// Task 7b bug 2: the classic japanese files give their trim `axis` over dark_oak_planks; the audit asked a state the planks
// lack and the 16 trim cells never counted as right (backlog "Vex's medium japanese house fails part 4/9", runs 15, 16).
test("a cell asks only the states its block has: japanese trim planks ask no axis", () => {
  const plan = planTemplate(templateFor("japanese-medium")!, site);
  const trim = plan.cells.filter((cell) => cell.role === "trim");
  assert.equal(trim.length, 16);
  assert.ok(trim.every((cell) => cell.block === "dark_oak_planks" && cell.axis === undefined));
});

test("every cell of every template names only properties its block has", () => {
  const registry = minecraftData("1.21.4");
  for (const template of TEMPLATES.values()) {
    for (const cell of planTemplate(template, site).cells) {
      const names = new Set((registry.blocksByName[cell.block]?.states ?? []).map((state) => state.name));
      const where = `${template.id} ${cell.x},${cell.y},${cell.z} ${cell.block}`;
      if (cell.axis !== undefined) assert.ok(names.has("axis"), `${where} asks axis`);
      if (cell.facing !== undefined) assert.ok(names.has("facing"), `${where} asks facing`);
      if (cell.half !== undefined) assert.ok(names.has("half") || names.has("type"), `${where} asks half`);
    }
  }
});

test("air windows leave no glass in the bill", () => {
  const plan = planTemplate(medieval, site, { window: "air" });
  assert.ok(plan.bill.every((entry) => entry.item !== "glass_pane" && entry.item !== "air"));
  assert.ok(plan.cells.some((cell) => cell.role === "window" && cell.block === "air"));
});

test("a catalogue line names id, size, floors, blocks, the three main blocks without counts, and the first stage's bill", () => {
  const origin = { x: 0, y: 0, z: 0 };
  const bill = billOfMaterials(placeBlueprint(medieval.blueprint, medieval.palette, origin, "north", medieval.variants));
  const blocks = bill.reduce((sum, { count }) => sum + count, 0);
  const plan = planTemplate(medieval, { door: origin, facing: "north" });
  const first = plan.stages[0]!;
  const mostly = bill.slice(0, 3).map(({ item }) => item).join(", ");
  assert.equal(catalogueLine(medieval), `medieval-small (7x7, 1 floor, ${blocks} blocks, mostly ${mostly}; its first stage, the ${first.name}, takes ${describeMaterials(plan.stageBill(first))}) ${medieval.description}`);
  // The door, its footing (cobblestone) and the two wall blocks beside it go in with the first stage: all billed there.
  assert.match(catalogueLine(medieval), /its first stage, the floor, takes 16 cobblestone, 11 oak_planks, 1 oak_door\)/u);
  assert.doesNotMatch(catalogueLine(medieval).split("; its first stage")[0]!, /mostly [^;]*\d/u, "no count of the main blocks to paste into get_items");
});

test("a catalogue line gives the size of the house as built (merge review 2026-11-22 N1): every shipped template, the rondavel's sign row and the hanok's padding included", () => {
  const sizeOf = (template: Template) => {
    const cells = planTemplate(template, { door: { x: 0, y: 0, z: 0 }, facing: "north" }).cells.filter((cell) => cell.block !== "air");
    const span = (axis: "x" | "z") => Math.max(...cells.map((cell) => cell[axis])) - Math.min(...cells.map((cell) => cell[axis])) + 1;
    return `${span("x")}x${span("z")}`;
  };
  for (const template of TEMPLATES.values()) assert.ok(catalogueLine(template).startsWith(`${template.id} (${sizeOf(template)}, `), `${template.id}: ${catalogueLine(template).slice(0, 40)}`);
  assert.ok(catalogueLine(templateFor("rondavel")!).startsWith("rondavel (7x7, "), "a hut of 7 by 7 cells, its blueprint pads a front row for the sign");
});

test("a substitute roof keeps the template's stair and slab cells when its shapes are supplied", () => {
  const plain = planTemplate(medieval, site);
  const plan = planTemplate(medieval, site, { roof: "oak_planks" }, { roof: { stairs: "oak_stairs", slab: "oak_slab" } });
  const roof = plan.cells.filter((cell) => cell.role === "roof");
  assert.equal(roof.length, plain.cells.filter((cell) => cell.role === "roof").length);
  for (const cell of plain.cells.filter((cell) => cell.role === "roof")) {
    assert.deepEqual(roof.find((other) => other.x === cell.x && other.y === cell.y && other.z === cell.z), {
      ...cell, block: cell.block === "spruce_stairs" ? "oak_stairs" : "oak_slab",
    });
  }
  const stairs = plain.cells.filter((cell) => cell.block === "spruce_stairs").length;
  const slabs = plain.cells.filter((cell) => cell.block === "spruce_slab").length;
  assert.deepEqual(plan.bill.filter((entry) => ["oak_stairs", "oak_slab"].includes(entry.item)), [{ item: "oak_stairs", count: stairs }, { item: "oak_slab", count: slabs }]);
  assert.ok(plan.bill.every((entry) => !entry.item.startsWith("spruce_")));
  assert.deepEqual(plan.materials, { roof: "oak_planks" });
});

// T7 (plan 2026-11-29-build-engine-stages-order-registry-a1): the step chooses its facing.
test("a given facing wins over the player's side", () => {
  assert.equal(siteAt({ x: 0, y: 64, z: 0 }, { x: 10, y: 64, z: 0 }, "north").facing, "north");
  const chosen = chooseSite({ x: 0.5, y: 64, z: 0.5 }, null, "east");
  assert.deepEqual(chosen.door, { x: -2, y: 64, z: 0 });
  assert.equal(chosen.facing, "east");
});

test("plain roles get full blocks even with the template's own block", () => {
  const rustic = templateFor("rustic-small")!;
  const own = planTemplate(rustic, site);
  assert.ok(own.cells.some((cell) => cell.block === "oak_stairs") && own.cells.some((cell) => cell.axis !== undefined), "the template's own house is shaped");
  const plan = planTemplate(rustic, site, {}, {}, ["foundation", "floor", "wall", "pillar", "trim", "roof"]);
  const roof = plan.cells.filter((cell) => cell.role === "roof");
  assert.equal(roof.length, 49);
  assert.ok(roof.every((cell) => cell.block === "oak_planks" && cell.facing === undefined && cell.half === undefined && cell.axis === undefined));
  assert.ok(plan.cells.filter((cell) => cell.role === "pillar" || cell.role === "trim").every((cell) => cell.block === "oak_log" && cell.axis === undefined));
  assert.ok(plan.bill.every((entry) => entry.item !== "oak_stairs" && entry.item !== "oak_slab"));
  assert.deepEqual(plan.bill.find((entry) => entry.item === "oak_planks")?.count, 49 + 27 + 9);
  assert.deepEqual(plan.plainRoles, ["foundation", "floor", "wall", "pillar", "trim", "roof"]);
  assert.deepEqual(plan.materials, {}, "the template's own blocks are no substitute");
  assert.deepEqual(own.plainRoles, []);
  // Only the listed role loses its shape: the roof is plain, the log frame keeps its axis.
  const roofOnly = planTemplate(rustic, site, {}, {}, ["roof"]);
  assert.ok(roofOnly.cells.filter((cell) => cell.role === "roof").every((cell) => cell.axis === undefined && cell.block === "oak_planks"));
  assert.ok(roofOnly.cells.some((cell) => cell.role === "pillar" && cell.axis === "y"));
});

test("a house's first stage bills its door, one, for each house", () => {
  for (const template of housesOf(TEMPLATES)) {
    const plan = planTemplate(template, DOOR_SITE);
    const door = template.palette.door!;
    assert.deepEqual(plan.stageBill(plan.stages[0]!).filter((entry) => entry.item === door), [{ item: door, count: 1 }], template.id);
  }
});

test("a hand's door sits in one call, with the block under it, and no call holds air at the door or above it", () => {
  for (const template of housesOf(TEMPLATES)) {
    const plan = planTemplate(template, DOOR_SITE);
    const door = plan.cells.find((cell) => cell.role === "door")!;
    const at = (cell: WorldCell, spot: Position) => cell.x === spot.x && cell.y === spot.y && cell.z === spot.z;
    const under = { x: door.x, y: door.y - 1, z: door.z };
    const above = { x: door.x, y: door.y + 1, z: door.z };
    const holding = plan.batches.filter((batch) => batch.some((cell) => at(cell, door)));
    assert.equal(holding.length, 1, `${template.id}: the door is in ${holding.length} calls`);
    assert.ok(holding[0]!.some((cell) => at(cell, under)), `${template.id}: the block under the door is in another call`);
    for (const batch of plan.batches) assert.ok(!batch.some((cell) => cell.role === "air" && (at(cell, door) || at(cell, above))), `${template.id}: air at the door`);
  }
});

test("the stage names of each house are pinned: hanok and minka lose their finish stage, the others keep theirs", () => {
  for (const template of housesOf(TEMPLATES)) {
    const plan = planTemplate(template, DOOR_SITE);
    assert.equal(plan.stages.map((stage) => stage.name).join(","), STAGE_NAMES[template.id], template.id);
  }
});

test("a door no hand opens (iron) keeps its place last: the last call holds the door and the block under it", () => {
  const plan = planTemplate(medieval, DOOR_SITE, { door: "iron_door" });
  const last = plan.batches.at(-1)!;
  const door = plan.cells.find((cell) => cell.role === "door")!;
  assert.ok(last.some((cell) => cell.role === "door" && cell.block === "iron_door"));
  assert.ok(last.some((cell) => cell.x === door.x && cell.y === door.y - 1 && cell.z === door.z));
  assert.deepEqual(plan.stages.map((stage) => stage.name), ["floor", "walls", "roof", "finish"]);
});

test("a door of another wood keeps the facing of the template's own door at every side; no other role built with another block keeps a state", () => {
  for (const template of housesOf(TEMPLATES)) {
    for (const facing of ["north", "south", "east", "west"] as const) {
      const at = { ...DOOR_SITE, facing };
      const doorOf = (cells: readonly WorldCell[]) => cells.find((cell) => cell.role === "door")!;
      const own = doorOf(planTemplate(template, at).cells);
      assert.ok(own.facing !== undefined, `${template.id} ${facing}`);
      const other = planTemplate(template, at, { door: "cherry_door", wall: "cherry_planks", pillar: "cherry_planks", trim: "cherry_planks", roof: "cherry_planks" });
      const door = doorOf(other.cells);
      assert.deepEqual([door.block, door.facing, door.half, door.axis], ["cherry_door", own.facing, undefined, undefined], `${template.id} ${facing}`);
      assert.ok(other.cells.filter((cell) => cell.block === "cherry_planks").every((cell) => cell.facing === undefined && cell.half === undefined && cell.axis === undefined), `${template.id} ${facing}`);
    }
  }
});
