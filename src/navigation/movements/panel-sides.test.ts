import assert from "node:assert/strict";
import test from "node:test";
import { type PanelRead, panelBars, panelOnSide, panelsNear, takeoffBars } from "./panel-sides.js";
import { type Cell, type GenerateOptions, generateFrom } from "../../test-support/generate-movements.js";
import { isPanelTop } from "../world/block-geometry.js";
import { MemoryWorld } from "../world/memory-world.js";
import type { CollisionBox } from "../world/world.js";

type Side = "west" | "east" | "north" | "south";
type Policy = NonNullable<GenerateOptions["policy"]>;
type Row = { readonly kind: string; readonly cost: number; readonly to: Cell };

const SIDES: readonly Side[] = ["west", "east", "north", "south"];
/** The step toward each side of a cell. */
const STEP: Record<Side, readonly [number, number]> = {
  west: [-1, 0],
  east: [1, 0],
  north: [0, -1],
  south: [0, 1],
};
/** The box an open door's panel leaves along one side of its cell: 0.1875 thick. */
const BOX: Record<Side, CollisionBox> = {
  west: { minX: 0, minY: 0, minZ: 0, maxX: 0.1875, maxY: 1, maxZ: 1 },
  east: { minX: 0.8125, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
  north: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 0.1875 },
  south: { minX: 0, minY: 0, minZ: 0.8125, maxX: 1, maxY: 1, maxZ: 1 },
};
const DOOR: Cell = { x: 0, y: 63, z: 0 };
const SOLID = { stateId: 1 } as const;
const AIR = { stateId: 0 } as const;

/** One half of an openable door: the lower half at the feet, the upper half above it. */
function door(boxes: readonly CollisionBox[], open: boolean, upper: boolean) {
  return {
    stateId: open ? 20 : 21,
    collisionShapes: boxes,
    traits: { empty: false, openable: true, open, activationGroup: "oak_door", upperHalf: upper },
  };
}

/** Rock at y 62 and air above it, over x and z in the given ranges (-4 to 4 by default). */
function room(xMin = -4, xMax = 4): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = xMin; x <= xMax; x += 1)
    for (let z = -4; z <= 4; z += 1) {
      world.load({ x, y: 62, z }, SOLID);
      for (let y = 63; y <= 66; y += 1) world.load({ x, y, z }, AIR);
    }
  return world;
}

/** Places a two-block door at `at`, its panel along `side` (none when null). */
function placeDoor(world: MemoryWorld, at: Cell, side: Side | null, open: boolean): MemoryWorld {
  const boxes = side === null ? [] : [BOX[side]];
  world.load(at, door(boxes, open, false));
  world.load({ ...at, y: at.y + 1 }, door(boxes, open, true));
  return world;
}

function rowsFrom(world: MemoryWorld, feet: Cell, policy: Policy = {}): Row[] {
  return generateFrom(world, feet, { policy }).map((movement) => ({ kind: movement.step.kind, cost: movement.cost, to: movement.to }));
}

const sameCell = (a: Cell, b: Cell) => a.x === b.x && a.y === b.y && a.z === b.z;
/** The rows that end on `cell`. */
const ending = (rows: readonly Row[], cell: Cell) => rows.filter((row) => sameCell(row.to, cell));
/** The rows that end on the far side of the door's cell along `[dx, dz]`, diagonals included. */
const onSide = (rows: readonly Row[], [dx, dz]: readonly [number, number]) =>
  rows.filter((row) => (row.to.x - DOOR.x) * dx > 0 || (row.to.z - DOOR.z) * dz > 0);
/** Kind and cost only, sorted: the comparison the rule asks for between two worlds. */
const kinds = (rows: readonly Row[]) => rows.map((row) => `${row.kind} ${row.cost}`).sort();
const reads = (world: MemoryWorld) => ({ look: (x: number, y: number, z: number) => world.blockAt(x, y, z) });

// ── Which side a panel lies along ─────────────────────────────────────────────

test("panelOnSide answers for the side an open door's box lies along, and for no other", () => {
  for (const box of SIDES) {
    const block = placeDoor(room(), DOOR, box, true).blockAt(DOOR.x, DOOR.y, DOOR.z);
    for (const side of SIDES) {
      const [dx, dz] = STEP[side];
      assert.equal(panelOnSide(block, dx, dz), side === box, `the ${box} box, asked for the ${side} side`);
    }
  }
});

// ── A panel bars the side it stands on, into the door cell and out of it ──────

for (const side of SIDES) {
  test(`an open door's panel on its ${side} side bars that side, and the other three sides keep their rows`, () => {
    const [dx, dz] = STEP[side];
    const panelled = placeDoor(room(), DOOR, side, true);
    const air = room();
    const across = { x: DOOR.x + dx, y: DOOR.y, z: DOOR.z + dz };
    assert.deepEqual(ending(rowsFrom(panelled, across), DOOR), [], "no row enters the door cell across the panel side");
    assert.deepEqual(onSide(rowsFrom(panelled, DOOR), [dx, dz]), [], "no row leaves the door cell onto the panel side");
    for (const other of SIDES) {
      if (other === side) continue;
      const [ox, oz] = STEP[other];
      const beside = { x: DOOR.x + ox, y: DOOR.y, z: DOOR.z + oz };
      assert.deepEqual(kinds(ending(rowsFrom(panelled, beside), DOOR)), kinds(ending(rowsFrom(air, beside), DOOR)), `rows into the door cell from its ${other} side`);
      assert.deepEqual(kinds(ending(rowsFrom(panelled, DOOR), beside)), kinds(ending(rowsFrom(air, DOOR), beside)), `rows out of the door cell to its ${other} side`);
    }
  });
}

// ── The diagonals: refused exactly when a listed face holds a panel ───────────

function sideOf(dx: number, dz: number): Side {
  if (dx === -1) return "west";
  if (dx === 1) return "east";
  return dz === -1 ? "north" : "south";
}

/** The cells a diagonal from the door cell to (dx, dz) uses, each with the faces it is refused for (`listed`) and the opposite ones. */
function diagonalFaces(dx: number, dz: number) {
  const destination = { x: dx, y: DOOR.y, z: dz };
  const cornerA = { x: dx, y: DOOR.y, z: 0 };
  const cornerB = { x: 0, y: DOOR.y, z: dz };
  const listed: Array<[Cell, Side]> = [
    [DOOR, sideOf(dx, 0)], [DOOR, sideOf(0, dz)],
    [destination, sideOf(-dx, 0)], [destination, sideOf(0, -dz)],
    [cornerA, sideOf(-dx, 0)], [cornerA, sideOf(0, dz)],
    [cornerB, sideOf(dx, 0)], [cornerB, sideOf(0, -dz)],
  ];
  const unlisted: Array<[Cell, Side]> = [
    [DOOR, sideOf(-dx, 0)], [DOOR, sideOf(0, -dz)],
    [destination, sideOf(dx, 0)], [destination, sideOf(0, dz)],
    [cornerA, sideOf(dx, 0)], [cornerA, sideOf(0, -dz)],
    [cornerB, sideOf(-dx, 0)], [cornerB, sideOf(0, dz)],
  ];
  return { listed, unlisted };
}

/** Whether a diagonal from the door cell to (dx, dz) is offered in `world`. */
const diagonalOffered = (world: MemoryWorld, dx: number, dz: number) =>
  rowsFrom(world, DOOR).some((row) => row.to.x === dx && row.to.z === dz && row.to.y === DOOR.y);

for (const [dx, dz] of [[1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
  test(`the diagonal to (${dx}, ${dz}) is refused for a panel on each listed face and offered for each unlisted one`, () => {
    assert.ok(diagonalOffered(room(), dx, dz), "offered in plain rock and air");
    const { listed, unlisted } = diagonalFaces(dx, dz);
    for (const [cell, side] of listed) {
      const world = placeDoor(room(), cell, side, true);
      assert.equal(diagonalOffered(world, dx, dz), false, `a ${side} panel at (${cell.x}, ${cell.z}) is listed`);
    }
    for (const [cell, side] of unlisted) {
      const world = placeDoor(room(), cell, side, true);
      assert.ok(diagonalOffered(world, dx, dz), `a ${side} panel at (${cell.x}, ${cell.z}) is not listed`);
    }
  });
}

// ── A bot in the door cell: no drop, no step up, across the panel side ────────

/** The door with the ground `depth` blocks below its west neighbour (x -1), the air above it cleared. */
function pit(depth: number, panel: Side | null): MemoryWorld {
  const world = placeDoor(room(), DOOR, panel, true);
  const floor = DOOR.y - 1 - depth;
  for (let y = floor + 1; y <= DOOR.y - 1; y += 1) world.load({ x: -1, y, z: 0 }, AIR);
  world.load({ x: -1, y: floor, z: 0 }, SOLID);
  return world;
}

const dropsWest = (world: MemoryWorld) => rowsFrom(world, DOOR).filter((row) => row.kind === "drop" && row.to.x === -1);

for (const depth of [1, 2]) {
  test(`a bot in the door cell gets no drop onto the ground ${depth} below beyond the panel side, and the far side's drop stays`, () => {
    assert.equal(dropsWest(pit(depth, "west")).length, 0);
    assert.ok(dropsWest(pit(depth, null)).length > 0, "the same drop is offered without the door");
    const world = placeDoor(room(), DOOR, "west", true);
    const floor = DOOR.y - 1 - depth;
    for (let y = floor + 1; y <= DOOR.y - 1; y += 1) world.load({ x: 1, y, z: 0 }, AIR);
    world.load({ x: 1, y: floor, z: 0 }, SOLID);
    assert.ok(rowsFrom(world, DOOR).some((row) => row.kind === "drop" && row.to.x === 1), "the far side's drop is still offered");
  });
}

test("a step up across the panel side from the door cell is not offered; without the door it is", () => {
  const stepUp = (world: MemoryWorld) => rowsFrom(world, DOOR).some((row) => row.kind === "step_up" && row.to.x === -1);
  const world = placeDoor(room(), DOOR, "west", true);
  world.load({ x: -1, y: 63, z: 0 }, SOLID);
  assert.equal(stepUp(world), false);
  const plain = room();
  plain.load({ x: -1, y: 63, z: 0 }, SOLID);
  assert.equal(stepUp(plain), true);
});

test("a dug tread one below beside the panel gets no drop from descend; without the door it does", () => {
  const tread = (panel: Side | null) => {
    const world = placeDoor(room(), DOOR, panel, true);
    world.load({ x: -1, y: 62, z: 0 }, SOLID);
    world.load({ x: -1, y: 61, z: 0 }, SOLID);
    return rowsFrom(world, DOOR).some((row) => row.kind === "drop" && row.to.x === -1 && row.to.y === 62);
  };
  assert.equal(tread("west"), false);
  assert.equal(tread(null), true);
});

// ── A gap jump from the door cell: the takeoff must be clear of the panel side ──

/** A three-wide gap east of the door: air at x 1 and 2 at the bot's row, rock on either side. */
function gapRunway(panel: Side | null): MemoryWorld {
  const world = placeDoor(room(), DOOR, panel, true);
  world.load({ x: 1, y: 62, z: 0 }, AIR);
  world.load({ x: 2, y: 62, z: 0 }, AIR);
  return world;
}

const jumpsAcrossGap = (world: MemoryWorld) =>
  rowsFrom(world, DOOR).some((row) => row.kind === "sprint_jump" && row.to.x === 3 && row.to.z === 0);

test("a bot in the door cell at the edge of a gap gets no jump across a panel on the jump's side; a panel on another side leaves it", () => {
  assert.equal(jumpsAcrossGap(gapRunway(null)), true, "the jump is offered without the door");
  assert.equal(jumpsAcrossGap(gapRunway("east")), false, "the panel on the east side takes the jump away");
  assert.equal(jumpsAcrossGap(gapRunway("west")), true, "a panel on the west side leaves it");
  assert.equal(jumpsAcrossGap(gapRunway("north")), true, "a panel on the north side leaves it");
});

// ── Controls: each would turn red under its mutant (proof.md P7) ──────────────

test("a side box on a block that is not openable changes nothing", () => {
  // Control for the mutant "panelOnSide without isOpenablePanel".
  const world = room();
  world.load(DOOR, { stateId: 30, collisionShapes: [BOX.west], traits: { empty: false, openable: false, open: true } });
  assert.equal(panelOnSide(world.blockAt(DOOR.x, DOOR.y, DOOR.z), -1, 0), false);
});

test("an open gate without a box and a closed gate with a middle box change nothing", () => {
  // Control for the mutant "true for any openable".
  const world = room();
  const middle: CollisionBox = { minX: 0.375, minY: 0, minZ: 0, maxX: 0.625, maxY: 1.5, maxZ: 1 };
  world.load(DOOR, { stateId: 31, collisionShapes: [], traits: { empty: false, openable: true, open: true, activationGroup: "oak_fence_gate" } });
  world.load({ x: 1, y: DOOR.y, z: 0 }, { stateId: 32, collisionShapes: [middle], traits: { empty: false, openable: true, open: false, activationGroup: "oak_fence_gate" } });
  for (const side of SIDES) {
    const [dx, dz] = STEP[side];
    assert.equal(panelOnSide(world.blockAt(DOOR.x, DOOR.y, DOOR.z), dx, dz), false, `open gate, ${side}`);
    assert.equal(panelOnSide(world.blockAt(1, DOOR.y, 0), dx, dz), false, `closed gate, ${side}`);
  }
  const plain = room();
  const beside = { x: -1, y: DOOR.y, z: 0 };
  assert.deepEqual(kinds(ending(rowsFrom(world, beside), DOOR)), kinds(ending(rowsFrom(plain, beside), DOOR)), "walking into the open gate");
});

test("an unloaded neighbour on the panel side gives the rows the same door gives with no panel", () => {
  // The bars read the door's own cells; an unloaded neighbour gives no row, as before.
  const panelled = placeDoor(room(0, 4), DOOR, "west", true);
  assert.deepEqual(kinds(rowsFrom(panelled, DOOR)), kinds(rowsFrom(placeDoor(room(0, 4), DOOR, null, true), DOOR)));
});

// ── Next action: the same door observed closed again ─────────────────────────

test("the same door observed closed again offers the activation row it refused while open", () => {
  // Control for the mutant "panelOnSide without traits.open": a closed door's box must not bar its entry.
  const world = placeDoor(room(), DOOR, "west", true);
  const rowsIntoDoorFromWest = () => ending(rowsFrom(world, { x: -1, y: DOOR.y, z: 0 }), DOOR);
  assert.deepEqual(rowsIntoDoorFromWest(), [], "no row enters the open door from its panel side");
  placeDoor(world, DOOR, "west", false);
  const activation = generateFrom(world, { x: -1, y: DOOR.y, z: 0 }).find(
    (movement) => sameCell(movement.to, DOOR) && movement.step.operations.some((operation) => operation.kind === "activate"),
  );
  assert.ok(activation, "the activation row is offered again once closed");
});

// ── Two doors side by side, with rock beyond their other sides ────────────────

/** Two doors side by side along z, both with a panel on the west side, and rock on their other sides. */
function twoDoors(): MemoryWorld {
  const world = room();
  for (const z of [-1, 0, 1, 2]) for (const y of [63, 64]) world.load({ x: 1, y, z }, SOLID);
  for (const y of [63, 64]) for (const z of [-1, 2]) world.load({ x: 0, y, z }, SOLID);
  placeDoor(world, { x: 0, y: 63, z: 0 }, "west", true);
  placeDoor(world, { x: 0, y: 63, z: 1 }, "west", true);
  return world;
}

for (const allowDigging of [false, true]) {
  test(`two doors side by side: no row crosses the panel side with digging ${allowDigging ? "on" : "off"}`, () => {
    for (const z of [0, 1]) {
      const rows = rowsFrom(twoDoors(), { x: 0, y: 63, z }, { allowDigging });
      assert.equal(rows.filter((row) => row.to.x < 0).length, 0, `from z ${z}`);
    }
  });
}

test("two doors side by side: the dig rows through rock beyond their other sides are offered as for air-filled cells", () => {
  const air = twoDoors();
  placeDoor(air, { x: 0, y: 63, z: 0 }, null, true);
  placeDoor(air, { x: 0, y: 63, z: 1 }, null, true);
  const intoRock = (world: MemoryWorld, z: number) =>
    kinds(rowsFrom(world, { x: 0, y: 63, z }, { allowDigging: true }).filter((row) => row.to.x === 1 || row.to.z === -1 || row.to.z === 2));
  for (const z of [0, 1]) {
    assert.ok(intoRock(twoDoors(), z).length > 0, `a dig row into the rock from z ${z}`);
    assert.deepEqual(intoRock(twoDoors(), z), intoRock(air, z));
  }
});

// ── The rows each bar reads: one row inside its bound bars, one row outside does not ──

test("the bars read exactly their rows: a panel on a row of the move bars it, one row outside does not", () => {
  const panelAt = (x: number, y: number, side: Side) => {
    const world = room();
    world.load({ x, y, z: 0 }, door([BOX[side]], true, false));
    return reads(world);
  };
  // Source rows y..y+1; a gap jump's takeoff rows y..y+2.
  assert.equal(panelBars(panelAt(0, DOOR.y + 1, "west"), DOOR, -1, 0, 0), true);
  assert.equal(panelBars(panelAt(0, DOOR.y + 2, "west"), DOOR, -1, 0, 0), false);
  assert.equal(takeoffBars(panelAt(0, DOOR.y + 2, "west"), DOOR, -1, 0), true);
  assert.equal(takeoffBars(panelAt(0, DOOR.y + 3, "west"), DOOR, -1, 0), false);
  // Destination rows y+min(rise,0) .. y+max(rise,0)+1.
  assert.equal(panelBars(panelAt(-1, DOOR.y + 2, "east"), DOOR, -1, 0, 1), true);
  assert.equal(panelBars(panelAt(-1, DOOR.y + 3, "east"), DOOR, -1, 0, 1), false);
  assert.equal(panelBars(panelAt(-1, DOOR.y - 1, "east"), DOOR, -1, 0, -1), true);
  assert.equal(panelBars(panelAt(-1, DOOR.y - 1, "east"), DOOR, -1, 0, 0), false);
  // A diagonal's corner rows y .. y+1+max(rise,0).
  assert.equal(panelBars(panelAt(-1, DOOR.y + 2, "east"), DOOR, -1, 1, 1), true);
  assert.equal(panelBars(panelAt(-1, DOOR.y + 2, "east"), DOOR, -1, 1, 0), false);
});

test("a full box on an open openable block is on no side", () => {
  const world = room();
  world.load(DOOR, door([{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }], true, false));
  for (const side of SIDES) {
    const [dx, dz] = STEP[side];
    assert.equal(panelOnSide(world.blockAt(DOOR.x, DOOR.y, DOOR.z), dx, dz), false, side);
  }
});

// ── The gate: no open panel in the cells the rule reads, and the rule is not asked ──

/** The cell at an offset from the door cell. */
const at = (dx: number, dy: number, dz: number): Cell => ({ x: DOOR.x + dx, y: DOOR.y + dy, z: DOOR.z + dz });

// The rule reads the 3 x 3 columns around the feet, rows y - 1 to y + 2: a panel on each extreme row and column is seen,
// and one cell beyond each bound is not.
const NEAR_EDGES: ReadonlyArray<readonly [string, Cell, boolean]> = [
  ["the west column", at(-1, 0, 0), true],
  ["two columns west", at(-2, 0, 0), false],
  ["the east column", at(1, 0, 0), true],
  ["two columns east", at(2, 0, 0), false],
  ["the north column", at(0, 0, -1), true],
  ["two columns north", at(0, 0, -2), false],
  ["the south column", at(0, 0, 1), true],
  ["two columns south", at(0, 0, 2), false],
  ["the row below the feet", at(0, -1, 0), true],
  ["two rows below the feet", at(0, -2, 0), false],
  ["the row two above the feet", at(0, 2, 0), true],
  ["three rows above the feet", at(0, 3, 0), false],
  ["the corner one below and one west and north", at(-1, -1, -1), true],
  ["the corner two below and one west", at(-1, -2, 0), false],
];

for (const [name, cell, near] of NEAR_EDGES) {
  test(`an open panel on ${name} is ${near ? "seen" : "not seen"} by the panel gate`, () => {
    const world = room();
    world.load(cell, door([BOX.west], true, false));
    assert.equal(panelsNear(reads(world), DOOR), near);
  });
}

test("with no open panel near, the gate reads the rule's 36 cells once each and answers no", () => {
  const world = room();
  const counts = new Map<string, number>();
  const counted: PanelRead = {
    look: (x, y, z) => {
      const key = `${x},${y},${z}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return world.blockAt(x, y, z);
    },
  };
  assert.equal(panelsNear(counted, DOOR), false);
  assert.equal(counts.size, 36, "3 x 3 columns, four rows each");
  assert.ok([...counts.values()].every((count) => count === 1), "each cell read once");
});

test("every cell the panel rule reads lies in the box the gate reads, for each move it can ask", () => {
  const world = room();
  const moves: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  for (const [dx, dz] of moves)
    for (const rise of [-1, 0, 1] as const) {
      const outside: Cell[] = [];
      const counted: PanelRead = {
        look: (x, y, z) => {
          if (Math.abs(x - DOOR.x) > 1 || Math.abs(z - DOOR.z) > 1 || y - DOOR.y < -1 || y - DOOR.y > 2) outside.push({ x, y, z });
          return world.blockAt(x, y, z);
        },
      };
      panelBars(counted, DOOR, dx, dz, rise);
      if (dx === 0 || dz === 0) takeoffBars(counted, DOOR, dx, dz);
      assert.deepEqual(outside, [], `the move (${dx}, ${dz}) rising ${rise}`);
    }
});

// ── A panel's top is no floor: a centred body falls past it ───────────────────

/** A block with collision along one side of its cell that no hand opens: an open trapdoor, an iron door. */
const unopenablePanel = (side: Side) => ({ stateId: 40, collisionShapes: [BOX[side]], traits: { empty: false, openable: false } });

/** The rows from each cardinal neighbour of the door that end one above its lower half, on top of it. */
const stepsOntoDoor = (world: MemoryWorld, policy: Policy = {}) =>
  SIDES.flatMap((from) => {
    const [dx, dz] = STEP[from];
    return ending(rowsFrom(world, { x: dx, y: DOOR.y, z: dz }, policy), at(0, 1, 0));
  });

for (const open of [true, false])
  for (const side of SIDES)
    test(`no step up onto the top of a door's lower half (open ${open}, panel ${side})`, () => {
      assert.deepEqual(stepsOntoDoor(placeDoor(room(), DOOR, side, open)), []);
    });

test("no step up onto the door's top under a lintel when digging is on: the lintel is not dug for it", () => {
  const world = placeDoor(room(), DOOR, "west", true);
  world.load(at(0, 2, 0), SOLID);
  assert.deepEqual(stepsOntoDoor(world, { allowDigging: true }), []);
});

for (const side of SIDES)
  test(`no step up onto the top of a panel no hand opens (${side}): a trapdoor or an iron door`, () => {
    const world = room();
    world.load(DOOR, unopenablePanel(side));
    assert.deepEqual(stepsOntoDoor(world), []);
  });

/** Rock walks at y 64, one row each way from the door's column: the only thing under that column is the door. */
function walkAtDoorTop(open: boolean, side: Side): MemoryWorld {
  const world = placeDoor(room(), DOOR, side, open);
  for (const [dx, dz] of Object.values(STEP))
    for (const out of [1, 2]) world.load(at(dx * out, 1, dz * out), SOLID);
  return world;
}

/** The feet cell `out` cells from the door's column toward `side`, at the height of the door's top. */
const atTop = (side: Side, out = 1): Cell => at(STEP[side][0] * out, 2, STEP[side][1] * out);

for (const open of [true, false])
  for (const side of SIDES)
    test(`at door-top height no row ends on the door's column (open ${open}, panel ${side})`, () => {
      const world = walkAtDoorTop(open, side);
      for (const from of SIDES) assert.deepEqual(ending(rowsFrom(world, atTop(from)), at(0, 2, 0)), [], `from ${from}`);
    });

test("the door's column at door-top height is jumped like the gap it is", () => {
  const world = walkAtDoorTop(true, "west");
  // A jump's arc peaks three blocks over its takeoff.
  for (let x = -1; x <= 1; x += 1) for (const dy of [4, 5]) world.load(at(x, dy, 0), AIR);
  assert.ok(rowsFrom(world, atTop("west")).some((row) => row.kind === "jump" && sameCell(row.to, atTop("east"))));
});

test("a bot that stands on a door's top still walks off it to every side", () => {
  for (const open of [true, false]) {
    const rows = rowsFrom(walkAtDoorTop(open, "west"), at(0, 2, 0));
    for (const side of SIDES) assert.ok(ending(rows, atTop(side)).length > 0, `open ${open}, to the ${side}`);
  }
});

test("with a block laid above the door the walk on top of it is offered", () => {
  const world = walkAtDoorTop(true, "west");
  world.load(at(0, 1, 0), SOLID);
  assert.ok(ending(rowsFrom(world, atTop("west")), at(0, 2, 0)).length > 0);
});

test("walking off above an open door drops into the doorway, never onto the door's top", () => {
  for (const above of [1, 2]) {
    // A ledge beside the door's column, its feet `above` over the door's lower cell.
    const world = placeDoor(room(), DOOR, "west", true);
    world.load(at(1, above - 1, 0), SOLID);
    for (const x of [0, 1]) for (const dy of [3, 4]) world.load(at(x, dy, 0), AIR);
    const drops = rowsFrom(world, at(1, above, 0)).filter((row) => row.kind === "drop" && row.to.x === 0 && row.to.z === 0);
    assert.deepEqual(drops.map((row) => row.to), [DOOR], `from ${above} above`);
  }
});

const WATER = { stateId: 60, collisionShapes: [], traits: { empty: true, liquid: "water" as const, liquidSource: true } };

test("water one deep above a door's top or an open waterlogged trapdoor is swum into from every side", () => {
  for (const [name, under] of [
    ["door", null],
    ["trapdoor", { stateId: 61, collisionShapes: [BOX.west], traits: { empty: false, openable: false, waterlogged: true } }],
  ] as const) {
    const world = walkAtDoorTop(true, "west");
    if (under) world.load(at(0, 1, 0), under);
    world.load(at(0, 2, 0), WATER);
    for (const side of SIDES)
      assert.ok(ending(rowsFrom(world, atTop(side)), at(0, 2, 0)).some((row) => row.kind === "swim"), `${name}, from ${side}`);
  }
});

const CARPET = { stateId: 62, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 0.0625, maxZ: 1 }], traits: { empty: false } };

test("a carpet laid on a door's top holds the body: it is walked onto, and nothing drops through it", () => {
  const world = walkAtDoorTop(true, "west");
  world.load(at(0, 2, 0), CARPET);
  for (const side of SIDES) assert.ok(ending(rowsFrom(world, atTop(side)), at(0, 2, 0)).length > 0, `from ${side}`);
  world.load(at(1, 3, 0), SOLID);
  for (const dy of [4, 5, 6]) for (const x of [0, 1]) world.load(at(x, dy, 0), AIR);
  const drops = rowsFrom(world, at(1, 4, 0)).filter((row) => row.kind === "drop" && row.to.x === 0 && row.to.z === 0);
  assert.deepEqual(drops.map((row) => row.to), [at(0, 2, 0)]);
});

test("no step down takes a door's top for its tread", () => {
  // The door's upper half is the floor of the cell one below the bot's row, west of it.
  const world = placeDoor(room(), at(-1, -3, 0), "west", false);
  world.load(at(-1, -1, 0), SOLID);
  const down = rowsFrom(world, DOOR, { allowDigging: true }).filter((row) => row.kind === "drop" && sameCell(row.to, at(-1, -1, 0)));
  assert.deepEqual(down, []);
});

test("no dig straight down takes a door's top for its tread", () => {
  const world = placeDoor(room(), at(0, -3, 0), "west", false);
  const dug = rowsFrom(world, DOOR, { allowDigging: true, allowDownward: true }).filter((row) => row.kind === "downward");
  assert.deepEqual(dug, []);
});

test("no jump lands on a door's top", () => {
  const world = placeDoor(room(), at(2, -2, 0), "west", false);
  world.load(at(1, -1, 0), AIR);
  assert.deepEqual(rowsFrom(world, DOOR).filter((row) => row.kind === "jump" && sameCell(row.to, at(2, 0, 0))), []);
});

test("isPanelTop: a side panel 1 high, and no block with anything under a centred body", () => {
  const under = (collisionShapes: CollisionBox[] | undefined) => {
    const world = room();
    world.load(DOOR, { stateId: 50, ...(collisionShapes && { collisionShapes }), traits: { empty: false, openable: true } });
    return isPanelTop(world.blockAt(DOOR.x, DOOR.y, DOOR.z), world.blockAt(DOOR.x, DOOR.y + 1, DOOR.z));
  };
  for (const side of SIDES) assert.equal(under([BOX[side]]), true, side);
  assert.equal(under(undefined), false, "a full block");
  assert.equal(under([{ minX: 0.375, minY: 0, minZ: 0.375, maxX: 0.625, maxY: 1, maxZ: 0.625 }]), false, "a middle post");
  assert.equal(under([{ minX: 0.375, minY: 0, minZ: 0, maxX: 0.625, maxY: 1.5, maxZ: 1 }]), false, "a closed gate");
});
