// The shipped warehouse designs (spec 2026-12-28-warehouse-buildings D2): one a family, in the warehouse plot, roofed,
// lit, cheap, built of the family's own blocks, with room for 8 chests.
import assert from "node:assert/strict";
import test from "node:test";
import { insideColumns, plotBox } from "../../../src/world/plots.ts";
import { areaKey, type BlockArea } from "../runtime-client.ts";
import { DIG_ROLE, FACINGS, roomCells, type Position, type WorldCell } from "./blueprint.ts";
import { aisleSpots } from "./chest-aisle.ts";
import { houseBox } from "./house-site.ts";
import { planTemplate, type HousePlan } from "./plan.ts";
import { fullCube } from "./support.ts";
import { familiesOf, housesOf, TEMPLATES, warehousesOf, type Template } from "./templates.ts";

const DOOR: Position = { x: 0, y: 64, z: 0 };
const MAX_BLOCKS = 260;
const MAX_STAGES = 6;
const MIN_CHESTS = 8;
/** A torch's own block light; it loses 1 a step. */
const TORCH_LIGHT = 14;

const keyOf = ({ x, y, z }: Position) => areaKey(x, y, z);
const sides = ({ x, y, z }: Position): Position[] => [{ x: x + 1, y, z }, { x: x - 1, y, z }, { x, y: y + 1, z }, { x, y: y - 1, z }, { x, y, z: z + 1 }, { x, y, z: z - 1 }];

const designs = warehousesOf(TEMPLATES);
const planOf = (template: Template, facing: (typeof FACINGS)[number] = "north") => planTemplate(template, { door: DOOR, facing });
const placedOf = (plan: HousePlan) => new Map(plan.cells.filter((cell) => cell.role !== DIG_ROLE).map((cell) => [keyOf(cell), cell]));
const roomOf = (template: Template) => roomCells(template.blueprint, DOOR, "north");

/** The cells of the plan's protected box above the floor layer, and whether a cell is one of them. */
function boxOf(plan: HousePlan) {
  const { min, max } = houseBox(plan.cells);
  const inside = (cell: Position) => cell.x >= min.x && cell.x <= max.x && cell.y >= DOOR.y && cell.y <= max.y && cell.z >= min.z && cell.z <= max.z;
  const cells: Position[] = [];
  for (let x = min.x; x <= max.x; x += 1) for (let y = DOOR.y; y <= max.y; y += 1) for (let z = min.z; z <= max.z; z += 1) cells.push({ x, y, z });
  return { min, max, inside, cells };
}

/** The steps a flood goes from `starts` over the box's cells that `passes`: each reached cell and how far it is. */
function flood(starts: readonly Position[], passes: (cell: Position) => boolean): Map<string, number> {
  const reached = new Map(starts.map((cell) => [keyOf(cell), 0]));
  const next = [...starts];
  for (let at = next.shift(); at !== undefined; at = next.shift()) {
    for (const side of sides(at)) {
      if (reached.has(keyOf(side)) || !passes(side)) continue;
      reached.set(keyOf(side), reached.get(keyOf(at))! + 1);
      next.push(side);
    }
  }
  return reached;
}

/** The room's floor, what stands on it included: the walk at the door's height from the cell behind the door, round full blocks. */
function floorBehindDoor(plan: HousePlan): Map<string, number> {
  const placed = placedOf(plan);
  const box = boxOf(plan);
  const passes = (cell: Position) => box.inside(cell) && cell.y === DOOR.y && keyOf(cell) !== keyOf(DOOR) && !(placed.has(keyOf(cell)) && fullCube(placed.get(keyOf(cell))!.block));
  return flood([{ ...DOOR, z: DOOR.z + 1 }], passes);
}

/** The air cells closed off from the sky that a mob could stand on (`closed`), and those of them no torch's light reaches (`dark`). */
function closedSpots(plan: HousePlan): { closed: Position[]; dark: Position[] } {
  const placed = placedOf(plan);
  const box = boxOf(plan);
  // The door item places the door's upper half, so no plan lists it: a shut door keeps the sky out there too.
  const doorTop = keyOf({ ...DOOR, y: DOOR.y + 1 });
  const isFree = (cell: Position) => box.inside(cell) && !placed.has(keyOf(cell)) && keyOf(cell) !== doorTop;
  const edge = box.cells.filter((cell) => isFree(cell) && (cell.x === box.min.x || cell.x === box.max.x || cell.z === box.min.z || cell.z === box.max.z || cell.y === box.max.y));
  const open = flood(edge, isFree);
  const passesLight = (cell: Position) => box.inside(cell) && !(placed.has(keyOf(cell)) && fullCube(placed.get(keyOf(cell))!.block));
  const torches = [...placed.values()].filter((cell) => cell.block === "torch");
  const lit = flood(torches, passesLight);
  const standsOnFull = (cell: Position) => {
    const under = placed.get(keyOf({ ...cell, y: cell.y - 1 }));
    return under === undefined ? cell.y === DOOR.y : fullCube(under.block);
  };
  const closed = box.cells.filter((cell) => isFree(cell) && !open.has(keyOf(cell)) && standsOnFull(cell));
  return { closed, dark: closed.filter((cell) => (lit.get(keyOf(cell)) ?? TORCH_LIGHT) >= TORCH_LIGHT) };
}

/** The chests placed one at a time on the first aisle spot of the built room until none is left. */
function chestsIn(template: Template): number {
  const placed = placedOf(planOf(template));
  const blocks = new Map<string, string>();
  for (const spot of roomOf(template)) for (const y of [spot.y, spot.y + 1]) blocks.set(keyOf({ ...spot, y }), placed.get(keyOf({ ...spot, y }))?.block ?? "air");
  const area: BlockArea = { blocks, kinds: {} };
  const taken: Position[] = [];
  for (let spot = aisleSpots(template.blueprint, DOOR, "north", taken, area)[0]; spot !== undefined; spot = aisleSpots(template.blueprint, DOOR, "north", taken, area)[0]) taken.push(spot);
  return taken.length;
}

test("there is one warehouse design for each family that builds houses", () => {
  assert.deepEqual(designs.map((template) => template.family).sort(), familiesOf(TEMPLATES));
});

for (const template of designs) {
  const { id } = template;

  test(`${id} stays in the warehouse plot at each facing`, () => {
    for (const facing of FACINGS) assert.ok(insideColumns(houseBox(planOf(template, facing).cells), plotBox("warehouse", DOOR)), facing);
  });

  test(`${id} costs at most ${MAX_BLOCKS} blocks in at most ${MAX_STAGES} stages`, () => {
    const plan = planOf(template);
    const blocks = plan.bill.reduce((sum, { count }) => sum + count, 0);
    assert.ok(blocks <= MAX_BLOCKS, `${blocks} blocks`);
    assert.ok(plan.stages.length <= MAX_STAGES, `${plan.stages.length} stages`);
  });

  test(`${id} is built of blocks its family's houses use, and torches`, () => {
    const blocksOf = (house: Template) => [...Object.values(house.palette), ...Object.values(house.variants).flatMap((shapes) => Object.values(shapes))];
    const known = new Set(["torch", ...housesOf(TEMPLATES).filter((house) => house.family === template.family).flatMap(blocksOf)]);
    assert.deepEqual(blocksOf(template).filter((block) => !known.has(block)), []);
  });

  test(`${id} has two torches on the room's floor, a role the player may change`, () => {
    const plan = planOf(template);
    const floor = floorBehindDoor(plan);
    const torches = plan.cells.filter((cell) => cell.block === "torch" && floor.has(keyOf(cell)));
    assert.ok(torches.length >= 2, `${torches.length} torches`);
    assert.deepEqual(torches.map((cell) => cell.role), torches.map(() => "accent"));
  });

  test(`${id} has a roof over every column of its room`, () => {
    const placed: WorldCell[] = [...placedOf(planOf(template)).values()];
    const bare = roomOf(template).filter((spot) => !placed.some((cell) => cell.x === spot.x && cell.z === spot.z && cell.y > spot.y));
    assert.deepEqual(bare.map(keyOf), []);
  });

  test(`${id} leaves no closed air cell dark`, () => {
    const { closed, dark } = closedSpots(planOf(template));
    // The room at least is closed: with no closed cell counted the light check would judge nothing.
    assert.ok(closed.length >= roomOf(template).length, `${closed.length} closed cells for a room of ${roomOf(template).length}`);
    assert.deepEqual(dark.map(keyOf), []);
  });

  test(`${id} holds at least ${MIN_CHESTS} chests that leave the way open`, () => {
    const chests = chestsIn(template);
    assert.ok(chests >= MIN_CHESTS, `${chests} chests`);
  });
}
