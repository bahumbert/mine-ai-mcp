import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import minecraftData from "minecraft-data";
import { recipesFor } from "#src/world/smelting.ts";
import { billOfMaterials, placeBlueprint, STRUCTURAL_ROLES, type Facing, type MaterialCount, type WorldCell } from "./blueprint.ts";
import { catalogueLine, chooseSite, planTemplate } from "./plan.ts";
import { supportGroups, TEMPLATE_REGISTRY_VERSION, validateBlueprint } from "./support.ts";
import { STAGE_STACKS, classicTemplate, familiesOf, loadTemplates, resumeStep, stagesOf, TEMPLATES, templateFor, templateOfHouse, templateOfKind, type Template } from "./templates.ts";
import { stackSizeOf } from "../newest-registry.ts";

const PALETTE = { foundation: "cobblestone", floor: "oak_planks", wall: "oak_planks", pillar: "oak_log", trim: "oak_log", roof: "spruce_planks", window: "glass_pane", door: "oak_door" };
const KEY = { f: { role: "foundation" }, F: { role: "floor" }, w: { role: "wall" }, p: { role: "pillar", axis: "y" }, r: { role: "roof" }, D: { role: "door" }, _: { role: "air" } };
const HUT_LAYERS = [
  [".....", "fffff", "fFFFf", "fFFFf", "fFFFf", "fffff"],
  [".....", "wwDww", "w___w", "w___w", "w___w", "wwwww"],
  [".....", "ww.ww", "w___w", "w___w", "w___w", "wwwww"],
  [".....", "rrrrr", "rrrrr", "rrrrr", "rrrrr", "rrrrr"],
];
/** A house on pillars: nothing but pillars in its lowest layer, the floor one layer up. */
const STILT_LAYERS = [
  [".....", "p...p", ".....", ".....", ".....", "p...p"],
  [".....", "FFFFF", "FFFFF", "FFFFF", "FFFFF", "FFFFF"],
  [".....", "wwDww", "w___w", "w___w", "w___w", "wwwww"],
  [".....", "ww.ww", "w___w", "w___w", "w___w", "wwwww"],
  [".....", "rrrrr", "rrrrr", "rrrrr", "rrrrr", "rrrrr"],
];

/** A house of floor and door with no wall round it: only the block over its door, as every house has, hung from a column beside it. */
const FLOOR_AND_DOOR_LAYERS = [
  [".....", "fffff", "fFFFf", "fFFFf", "fFFFf", "fffff"],
  [".....", ".....", ".wD..", ".....", ".....", "....."],
  [".....", ".....", ".w...", ".....", ".....", "....."],
  [".....", ".....", ".ww..", ".....", ".....", "....."],
];

/** The sign cell beside the doorstep of `layers`: the door's layer, one row in front, the column right of it. */
function signBesideDoor(layers: readonly (readonly string[])[]): { x: number; y: number; z: number; facing: "north" } {
  const y = layers.findIndex((layer) => layer.some((row) => row.includes("D")));
  const z = layers[y]!.findIndex((row) => row.includes("D"));
  return { x: layers[y]![z]!.indexOf("D") + 1, y, z: z - 1, facing: "north" };
}

function templateFile(id: string, extra: Record<string, unknown> = {}, layers: readonly (readonly string[])[] = HUT_LAYERS): Record<string, unknown> {
  return { id, family: "test-land", name: `${id} house`, description: "A square hut of planks under a flat roof.", palette: PALETTE, sign: signBesideDoor(layers), key: KEY, layers, ...extra };
}

/** A folder holding the given template files (name -> content), removed after `run`. */
function withFolder<T>(files: Readonly<Record<string, unknown>>, run: (directory: URL) => T): T {
  const root = mkdtempSync(join(tmpdir(), "templates-"));
  try {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), typeof content === "string" ? content : JSON.stringify(content));
    return run(pathToFileURL(`${root}/`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const loadOne = (extra: Record<string, unknown> = {}, layers?: readonly (readonly string[])[]) => withFolder({ "hut.json": templateFile("hut", extra, layers) }, (directory) => loadTemplates(directory));
const site = chooseSite({ x: 0, y: 64, z: 0 }, null);

test("a template file loads into a blueprint: its layers are y, its rows z, its characters x, `.` is no cell", () => {
  const template = loadOne().get("hut")!;
  assert.equal(template.kind, "hut house");
  assert.deepEqual(template.blueprint.size, { x: 5, y: 4, z: 6 });
  const door = template.blueprint.cells.find((cell) => cell.role === "door")!;
  assert.deepEqual([door.x, door.y, door.z], [2, 1, 1]);
  assert.equal(template.blueprint.cells.some((cell) => cell.z === 0), false);
  assert.equal(template.blueprint.cells.find((cell) => cell.x === 0 && cell.y === 0 && cell.z === 1)?.role, "foundation");
  assert.equal(template.blueprint.cells.find((cell) => cell.x === 1 && cell.y === 1 && cell.z === 2)?.role, "air");
  assert.deepEqual(template.variants, {});
});

test("an empty folder loads no template", () => {
  assert.equal(withFolder({}, (directory) => loadTemplates(directory)).size, 0);
});

test("a bad file names itself", () => {
  const invalid = (files: Record<string, unknown>, reason: RegExp) => withFolder(files, (directory) => assert.throws(() => loadTemplates(directory), reason));
  const rows = (index: number, row: string) => HUT_LAYERS.map((layer, y) => (y === 0 ? layer.map((old, z) => (z === index ? row : old)) : layer));
  invalid({ "hut.json": templateFile("hut", {}, rows(2, "fFFf")) }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*row/u);
  invalid({ "hut.json": templateFile("hut", {}, rows(2, "fFXFf")) }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*"X"/u);
  invalid({ "hut.json": templateFile("hut", {}, rows(2, "fFDFf")) }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*door/u);
  invalid({ "hut.json": templateFile("shed") }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*id "shed"/u);
  const { wall: _wall, ...withoutWall } = PALETTE;
  invalid({ "hut.json": templateFile("hut", { palette: withoutWall }) }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*wall/u);
  invalid({ "hut.json": templateFile("hut"), "tent.json": templateFile("tent", { name: "hut house" }) }, /^Error: \[TEMPLATE_INVALID\] tent\.json: .*hut house/u);
  invalid({ "hut.json": templateFile("hut", { palette: { ...PALETTE, wall: "oak_fence" } }) }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*oak_fence.*full block/u);
  invalid({ "hut.json": "{ not json" }, /^Error: \[TEMPLATE_INVALID\] hut\.json: /u);
  invalid({ "hut.json": templateFile("hut", { stages: [{ name: "all", top: 2 }] }) }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*stages/u);
  invalid({ "hut.json": templateFile("hut", { stages: [{ name: "a", top: 2 }, { name: "b", top: 2 }] }) }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*stages/u);
});

test("a template without a sign cell is refused, naming its file and the sign", () => {
  const { sign: _sign, ...withoutSign } = templateFile("hut");
  withFolder({ "hut.json": withoutSign }, (directory) => assert.throws(() => loadTemplates(directory), /^Error: \[TEMPLATE_INVALID\] hut\.json: no "sign": every template declares the cell of its claim sign/u));
});

test("a sign cell that is malformed, not beside the doorstep or inside the house is refused, naming its file", () => {
  const refused = (sign: unknown, reason: RegExp) => withFolder({ "hut.json": templateFile("hut", { sign }) }, (directory) => assert.throws(() => loadTemplates(directory), reason));
  // The hut's door is at (2, 1, 1): its doorstep is row 0, the cells beside it are columns 1 and 3.
  refused({ x: 3, y: 1, z: 0 }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*sign.*facing/su);
  refused({ x: 3, y: 1, z: 0, facing: "up" }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*sign\.facing/su);
  refused({ x: 4, y: 1, z: 0, facing: "north" }, /^Error: \[TEMPLATE_INVALID\] hut\.json: sign \(4,1,0\) is not beside the doorstep/u);
  refused({ x: 3, y: 2, z: 0, facing: "north" }, /^Error: \[TEMPLATE_INVALID\] hut\.json: sign \(3,2,0\) is not beside the doorstep/u);
  refused({ x: 3, y: 1, z: 1, facing: "north" }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*sign/u);
  refused({ x: 2, y: 1, z: 0, facing: "north" }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*sign/u);
  refused({ x: -1, y: 1, z: 0, facing: "north" }, /^Error: \[TEMPLATE_INVALID\] hut\.json: .*sign\.x/su);
});

test("every shipped template declares a sign cell beside its doorstep, outside its house, against a solid cell", () => {
  const houses = [...TEMPLATES.values()].filter((template) => template.structure === "house");
  assert.ok(houses.length >= 15, `${houses.length} shipped houses`);
  for (const template of houses) {
    const { blueprint } = template;
    const sign = blueprint.sign;
    assert.notEqual(sign, undefined, `${template.id} has no sign`);
    const door = blueprint.cells.find((cell) => cell.role === "door")!;
    const at = (x: number, y: number, z: number) => blueprint.cells.find((cell) => cell.x === x && cell.y === y && cell.z === z);
    assert.deepEqual([sign!.y, sign!.z, Math.abs(sign!.x - door.x)], [door.y, door.z - 1, 1], `${template.id}: beside the doorstep, at the door's layer`);
    assert.ok(sign!.x < blueprint.size.x && sign!.z >= 0, `${template.id}: inside the blueprint frame`);
    assert.equal(blueprint.cells.some((cell) => cell.role !== "air" && cell.x === sign!.x && cell.y === sign!.y && cell.z === sign!.z), false, `${template.id}: outside every cell of the house`);
    assert.ok([door.y, door.y + 1].every((y) => (at(door.x, y, door.z - 1)?.role ?? "air") === "air"), `${template.id}: the doorstep in front of the door is free`);
    const behind = at(sign!.x, sign!.y, sign!.z + 1);
    assert.ok(behind !== undefined && (STRUCTURAL_ROLES as readonly string[]).includes(behind.role), `${template.id}: the sign faces ${sign!.facing}, the cell behind it is ${behind?.role ?? "empty"}, not a wall to hang on`);
    assert.equal(sign!.facing, "north", `${template.id}: faces away from the wall behind it`);
    for (const facing of ["north", "south", "east", "west"] as const) {
      const plan = planTemplate(template, { door: { x: 0, y: 64, z: 0 }, facing });
      assert.notEqual(plan.sign, null, `${template.id} ${facing}`);
      assert.equal(plan.cells.some((cell) => cell.block !== "air" && cell.x === plan.sign!.position.x && cell.y === plan.sign!.position.y && cell.z === plan.sign!.position.z), false, `${template.id} ${facing}: the sign stands outside the house cells`);
    }
  }
});

test("every shipped house template has a block two above its door's lower cell", () => {
  for (const { id, blueprint } of [...TEMPLATES.values()].filter((template) => template.structure === "house")) {
    const door = blueprint.cells.find((cell) => cell.role === "door")!;
    const cover = blueprint.cells.find((cell) => cell.x === door.x && cell.y === door.y + 2 && cell.z === door.z);
    assert.ok(cover !== undefined && cover.role !== "air", `${id}: no block over its door`);
  }
});

test("a house with no block over its door is refused, naming the cell, whether the cell is left out or declared air", () => {
  // The hut's door is at (2, 1, 1): the cell over the doorway is (2, 3, 1).
  for (const row of ["rr.rr", "rr_rr"]) {
    const open = HUT_LAYERS.map((layer, y) => (y === 3 ? layer.map((old, z) => (z === 1 ? row : old)) : layer));
    withFolder({ "hut.json": templateFile("hut", {}, open) }, (directory) =>
      assert.throws(() => loadTemplates(directory), { message: "[TEMPLATE_INVALID] hut.json: no block over the door: the door is at (2,1,1), and cell (2,3,1), two above it, takes a block." }));
  }
});

test("the six classic houses are registered", () => {
  // The registry also holds the regional templates (Task 6): the classic six are the ones that carry `classic`.
  const classics = new Map([...TEMPLATES].filter(([, template]) => template.classic !== undefined));
  assert.deepEqual([...classics.keys()].sort(), ["japanese-medium", "japanese-small", "medieval-medium", "medieval-small", "rustic-medium", "rustic-small"]);
  assert.equal(templateFor("medieval-small")?.kind, "small medieval house");
  assert.equal(templateFor("medieval-small")?.family, "europe");
  assert.equal(templateOfKind("small japanese house")?.id, "japanese-small");
  assert.equal(classicTemplate("rustic", "medium")?.id, "rustic-medium");
  assert.deepEqual(familiesOf(classics), ["east-asia", "europe"]);
});

test("templateOfHouse maps old houses", () => {
  const fixture = withFolder({ "rondavel.json": templateFile("rondavel") }, (directory) => loadTemplates(directory));
  assert.equal(templateOfHouse({ template: "rondavel" }, fixture)?.id, "rondavel");
  assert.equal(templateOfHouse({ kind: "small medieval house" })?.id, "medieval-small");
  assert.equal(templateOfHouse({ style: "japanese", size: "medium" })?.id, "japanese-medium");
  assert.equal(templateOfHouse({ style: "gone", size: "small" })?.id, "medieval-small");
  assert.equal(templateOfHouse({ kind: "gone house" }), undefined);
  assert.equal(templateOfHouse({ template: "gone" }), undefined);
  assert.equal(templateOfHouse({ size: "huge" }), undefined);
  assert.equal(classicTemplate(undefined, "small")?.id, "medieval-small");
});

test("resumeStep carries a first step's own or player, then materials, never own with a player, and nothing for none (plans sign-claims-a4 T17, a5 T21)", () => {
  const house = { kind: "small medieval house", template: "medieval-small", site: { door: { x: 1, y: 64, z: 2 } } };
  const today = '{"skill":"build","template":"medieval-small","x":1,"y":64,"z":2}';
  assert.equal(resumeStep(house), today);
  assert.equal(resumeStep(house, TEMPLATES, { own: false, materials: {} }), today, "own false and no materials print nothing");
  assert.equal(resumeStep(house, TEMPLATES, { own: true }), '{"skill":"build","template":"medieval-small","x":1,"y":64,"z":2,"own":true}');
  assert.equal(resumeStep(house, TEMPLATES, { own: true, materials: { wall: "dirt" } }), '{"skill":"build","template":"medieval-small","x":1,"y":64,"z":2,"own":true,"materials":{"wall":"dirt"}}');
  assert.equal(resumeStep(house, TEMPLATES, { for: "Tester" }), '{"skill":"build","template":"medieval-small","x":1,"y":64,"z":2,"for":"Tester"}');
  assert.equal(resumeStep(house, TEMPLATES, { for: "Tester", materials: { wall: "dirt" } }), '{"skill":"build","template":"medieval-small","x":1,"y":64,"z":2,"for":"Tester","materials":{"wall":"dirt"}}');
  assert.equal(resumeStep(house, TEMPLATES, { own: true, for: "Tester" }), '{"skill":"build","template":"medieval-small","x":1,"y":64,"z":2,"own":true}', "own wins: the schema refuses both");
});

test("a catalogue line of a template on stilts names its built footprint (not the blueprint's empty front row) and floors (the exact line: plan.test.ts)", () => {
  const stilts = withFolder({ "stilts.json": templateFile("stilts", {}, STILT_LAYERS) }, (directory) => loadTemplates(directory)).get("stilts")!;
  assert.match(catalogueLine(stilts), /^stilts \(5x5, 1 floor, \d+ blocks, mostly /u);
});

test("every shipped template is valid at every facing", () => {
  const facings: readonly Facing[] = ["north", "south", "east", "west"];
  for (const template of TEMPLATES.values()) {
    assert.deepEqual(validateBlueprint(template.blueprint, template.palette, template.variants), [], template.id);
    for (const facing of facings) {
      const cells = placeBlueprint(template.blueprint, template.palette, { x: 0, y: 64, z: 0 }, facing, template.variants);
      assert.deepEqual(supportGroups(cells).unsupported, [], `${template.id} facing ${facing}`);
    }
  }
});

test("every shipped template is built from blocks that exist in 1.21.4 and are placed from an item of the same id; its variants are stairs and slabs", () => {
  const data = minecraftData(TEMPLATE_REGISTRY_VERSION);
  for (const template of TEMPLATES.values()) {
    for (const [role, block] of Object.entries(template.palette)) {
      assert.ok(data.blocksByName[block], `${template.id} ${role}: ${block} is not a block`);
      assert.ok(data.itemsByName[block], `${template.id} ${role}: ${block} has no item`);
    }
    for (const [role, shapes] of Object.entries(template.variants)) {
      for (const [shape, block] of Object.entries(shapes)) {
        assert.ok(data.blocksByName[block]?.name.endsWith(shape === "stairs" ? "_stairs" : "_slab"), `${template.id} ${role} ${shape}: ${block}`);
        assert.ok(data.itemsByName[block], `${template.id} ${role} ${shape}: ${block} has no item`);
      }
    }
  }
  for (const template of TEMPLATES.values()) if (template.classic !== undefined) assert.ok(template.variants.roof?.stairs && template.variants.roof.slab, `${template.id} has a stair roof`);
});

test("a template palette may add accent and railing and may leave them out (a missing required role: \"a bad file names itself\")", () => {
  const withBoth = loadOne({ palette: { ...PALETTE, accent: "ladder", railing: "oak_fence" } }).get("hut")!;
  assert.deepEqual([withBoth.palette.accent, withBoth.palette.railing], ["ladder", "oak_fence"]);
  assert.equal(loadOne().get("hut")!.palette.accent, undefined);
});

test("every shipped block can be made or found: a recipe, a smelting output or some block's drop", () => {
  const data = minecraftData(TEMPLATE_REGISTRY_VERSION);
  for (const template of TEMPLATES.values()) {
    const blocks = [...Object.values(template.palette), ...Object.values(template.variants).flatMap((shapes) => Object.values(shapes))];
    for (const block of blocks) {
      const item = data.itemsByName[block];
      assert.ok(item, `${template.id}: ${block} has no item`);
      const crafted = (data.recipes[item.id] ?? []).length > 0;
      const smelted = recipesFor(block, TEMPLATE_REGISTRY_VERSION).length > 0;
      const dropped = data.blocksArray.some((candidate) => candidate.drops.includes(item.id));
      assert.ok(crafted || smelted || dropped, `${template.id}: ${block} is not craftable, smeltable or dropped by any block`);
    }
  }
});

test("derived stages of a classic small house are floor, walls, roof, finish, contiguous over every batch", () => {
  const plan = planTemplate(templateFor("medieval-small")!, site);
  assert.deepEqual(plan.stages.map((stage) => stage.name), ["floor", "walls", "roof", "finish"]);
  assert.equal(plan.stages[0]!.first, 0);
  assert.equal(plan.stages.at(-1)!.last, plan.batches.length - 1);
  plan.stages.slice(1).forEach((stage, index) => assert.equal(stage.first, plan.stages[index]!.last + 1));
});

test("a hand-written house of floor, door and the block over it has no closing stage", () => {
  const plan = planTemplate(loadOne({}, FLOOR_AND_DOOR_LAYERS).get("hut")!, site);
  assert.deepEqual(plan.stages.map((stage) => stage.name), ["floor", "walls"]);
});

test("an empty stage is dropped: a house on pillars has no floor stage", () => {
  const stilts = withFolder({ "stilts.json": templateFile("stilts", {}, STILT_LAYERS) }, (directory) => loadTemplates(directory)).get("stilts")!;
  assert.deepEqual(planTemplate(stilts, site).stages.map((stage) => stage.name), ["walls", "roof", "finish"]);
});

test("declared stages are kept, the doorway and the door going with the last one", () => {
  const stages = [{ name: "base", top: 0 }, { name: "shell", top: 2 }, { name: "lid", top: 3 }];
  const plan = planTemplate(loadOne({ stages }).get("hut")!, site);
  assert.deepEqual(plan.stages.map((stage) => stage.name), ["base", "shell", "lid"]);
  assert.equal(plan.stages.at(-1)!.last, plan.batches.length - 1);
  assert.equal(plan.stages[0]!.last, 2, "the floor's call, the side walls' and the door's");
});

test("a ladder built with another block asks no facing, as a block built with another block asks no axis", () => {
  const withLadder = HUT_LAYERS.map((layer, y) => (y === 1 ? layer.map((row, z) => (z === 2 ? "wL__w" : row)) : layer));
  const template = withFolder({ "hut.json": templateFile("hut", { palette: { ...PALETTE, accent: "ladder" }, key: { ...KEY, L: { role: "accent", facing: "south" } } }, withLadder) }, (directory) => loadTemplates(directory)).get("hut")!;
  assert.equal(planTemplate(template, site).cells.find((cell) => cell.role === "accent")?.facing !== undefined, true);
  const stone = planTemplate(template, site, { accent: "stone" }).cells.find((cell) => cell.role === "accent")!;
  assert.equal(stone.block, "stone");
  assert.equal(stone.facing, undefined);
  assert.equal(stone.half, undefined);
});

test("a house with no roof role has its top on its highest cell", () => {
  const flat = HUT_LAYERS.map((layer) => layer.map((row) => row.replaceAll("r", "w")));
  const plan = planTemplate(loadOne({}, flat).get("hut")!, site);
  assert.equal(plan.roofTop.y, Math.max(...plan.cells.map((cell) => cell.y)) + 1);
});

/** A template of the given cells' shape for `stagesOf` on hand-made batches (the derived stages read no blueprint). */
function bareTemplate(): Template {
  return { id: "bare", structure: "house", family: "test-land", name: "bare", description: "d", kind: "bare", palette: {}, variants: {}, blueprint: { name: "bare", size: { x: 1, y: 1, z: 1 }, cells: [{ x: 0, y: 0, z: 0, role: "door" }] } };
}
const cellOf = (role: WorldCell["role"], block: string, x: number, y: number): WorldCell => ({ x, y, z: 0, role, block });

test("the hand door's call is floor work only when it is at most one call past a floor call", () => {
  const door = [cellOf("door", "oak_door", 0, 1)];
  const roof = [cellOf("roof", "spruce_planks", 0, 3)];
  const wall = (x: number, y: number) => [cellOf("wall", "oak_planks", x, y)];
  const stages = (batches: WorldCell[][]) => stagesOf(bareTemplate(), batches, new Map()).map((stage) => `${stage.name}:${stage.first}-${stage.last}`);
  assert.deepEqual(stages([[cellOf("floor", "oak_planks", 0, 0)], wall(1, 1), wall(2, 1), door, roof]), ["floor:0-0", "walls:1-3", "roof:4-4"]);
  assert.deepEqual(stages([wall(1, 0), door, roof]), ["walls:0-1", "roof:2-2"]);
  // A hand's door with the block it stands on is no closing pass, even as the last call.
  assert.deepEqual(stages([[cellOf("floor", "oak_planks", 1, 0)], [cellOf("floor", "oak_planks", 0, 0), ...door]]), ["floor:0-1"]);
});

test("a stage counts each cell once: the stage bills add up to the house's bill", () => {
  const plan = planTemplate(templateFor("medieval-small")!, site);
  const total = new Map<string, number>();
  for (const stage of plan.stages) for (const { item, count } of plan.stageBill(stage)) total.set(item, (total.get(item) ?? 0) + count);
  const summed: MaterialCount[] = billOfMaterials([...total].map(([block, count]) => Array.from({ length: count }, (): WorldCell => ({ x: 0, y: 0, z: 0, block, role: "wall" }))).flat());
  assert.deepEqual(summed, plan.bill);
  assert.equal(total.get("cobblestone"), 16);
});

/** Inventory stacks a bill fills, by the registry's stack sizes (64 when it does not say). */
const stacksOfBill = (bill: readonly MaterialCount[]) => bill.reduce((sum, { item, count }) => sum + Math.ceil(count / (stackSizeOf(item) ?? 64)), 0);
/** A stage fits one call's inventory: at most STAGE_STACKS stacks. */
const fitsStage = (bill: readonly MaterialCount[]) => stacksOfBill(bill) <= STAGE_STACKS;

test("every stage of every shipped template fits in STAGE_STACKS stacks at every facing, and the stage bills add up to the house's bill", () => {
  const facings: readonly Facing[] = ["north", "south", "east", "west"];
  for (const template of TEMPLATES.values()) {
    for (const facing of facings) {
      const plan = planTemplate(template, { door: { x: 0, y: 64, z: 0 }, facing });
      const total = new Map<string, number>();
      for (const stage of plan.stages) {
        const bill = plan.stageBill(stage);
        assert.ok(fitsStage(bill), `${template.id} ${facing} ${stage.name}: ${stacksOfBill(bill)} stacks`);
        for (const { item, count } of bill) total.set(item, (total.get(item) ?? 0) + count);
      }
      assert.deepEqual(Object.fromEntries(total), Object.fromEntries(plan.bill.map(({ item, count }) => [item, count])), `${template.id} ${facing}: the stage bills add up to the bill`);
    }
  }
});

test("a stage of exactly STAGE_STACKS stacks stays whole, one stack more is cut at a call boundary", () => {
  // Shulker boxes stack to 1: each cell is a stack. The walls sit at z 1, beside the door's column (z 0), so no two cells share a place.
  const walls = (y: number, count: number): WorldCell[] => Array.from({ length: count }, (_, x) => ({ x, y, z: 1, role: "wall", block: "shulker_box" }));
  const houseOf = (topWalls: number) => [[cellOf("floor", "oak_planks", 0, 0)], walls(1, 9), walls(2, topWalls), [0, 1, 2].map((x) => cellOf("roof", "spruce_planks", x, 3)), [cellOf("door", "iron_door", 0, 1)]];
  // The far side of the bound (the `<=` of fitsStage): 18 stacks fit, 19 do not.
  assert.equal(stacksOfBill(billOfMaterials([...walls(1, 9), ...walls(2, 9)])), STAGE_STACKS);
  assert.ok(fitsStage(billOfMaterials([...walls(1, 9), ...walls(2, 9)])));
  assert.ok(!fitsStage(billOfMaterials([...walls(1, 9), ...walls(2, 10)])));
  const at18 = stagesOf(bareTemplate(), houseOf(9), new Map());
  assert.deepEqual(at18.map((stage) => stage.name), ["floor", "walls", "roof", "finish"]);
  assert.deepEqual(at18.map((stage) => [stage.first, stage.last]), [[0, 0], [1, 2], [3, 3], [4, 4]]);
  const at19 = stagesOf(bareTemplate(), houseOf(10), new Map());
  assert.deepEqual(at19.map((stage) => stage.name), ["floor", "walls 1/2", "walls 2/2", "roof", "finish"]);
  assert.deepEqual(at19.map((stage) => [stage.first, stage.last]), [[0, 0], [1, 1], [2, 2], [3, 3], [4, 4]]);
});

test("resumeStep carries \"as\" from the record or the first step, never with own or for (plan collab-s3-warehouse T4)", () => {
  const house = { kind: "small medieval house", template: "medieval-small", site: { door: { x: 1, y: 64, z: 2 } } };
  const step = '{"skill":"build","template":"medieval-small","x":1,"y":64,"z":2,"as":"warehouse"}';
  assert.equal(resumeStep({ ...house, as: "warehouse" }), step, "the record's");
  assert.equal(resumeStep(house, TEMPLATES, { own: true, for: "Tester", as: "warehouse" }), step, "the first step's: the schema refuses own and for with it");
  assert.equal(resumeStep({ ...house, as: "free" }, TEMPLATES, { materials: { wall: "dirt" } }), '{"skill":"build","template":"medieval-small","x":1,"y":64,"z":2,"as":"free","materials":{"wall":"dirt"}}');
});
