import assert from "node:assert/strict";
import test from "node:test";
import { ExpansionCells } from "./expansion-cells.js";
import { OverlayInterner, PlanningOverlay } from "../search/planning-overlay.js";
import { MemoryWorld } from "../world/memory-world.js";
import type { CollisionBox } from "../world/world.js";

const FEET = { x: 0, y: 63, z: 0 };
const SOLID = { stateId: 1 } as const;
const AIR = { stateId: 0 } as const;
/** The box an open door's panel leaves along its east side. */
const PANEL_EAST: CollisionBox = { minX: 0.8125, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 };

/** Rock at y 62 and air above it, over x and z from -4 to 4. */
function room(): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -4; x <= 4; x += 1)
    for (let z = -4; z <= 4; z += 1) {
      world.load({ x, y: 62, z }, SOLID);
      for (let y = 63; y <= 66; y += 1) world.load({ x, y, z }, AIR);
    }
  return world;
}

/** The cells the panel rule reads around the feet: the 3 x 3 columns, rows y - 1 to y + 2. */
function readCells(): { x: number; y: number; z: number }[] {
  const cells: { x: number; y: number; z: number }[] = [];
  for (let x = FEET.x - 1; x <= FEET.x + 1; x += 1)
    for (let z = FEET.z - 1; z <= FEET.z + 1; z += 1)
      for (let y = FEET.y - 1; y <= FEET.y + 2; y += 1) cells.push({ x, y, z });
  return cells;
}

const overlay = () => new PlanningOverlay(new OverlayInterner());

test("the open-panel answer is the same whichever order the rule's cells are read in", () => {
  const withPanel = room();
  withPanel.load({ x: 1, y: 63, z: 0 }, {
    stateId: 20,
    collisionShapes: [PANEL_EAST],
    traits: { empty: false, openable: true, open: true, activationGroup: "oak_door", upperHalf: false },
  });
  const ascending = readCells();
  const descending = [...ascending].reverse();
  for (const order of [ascending, descending]) {
    const cells = new ExpansionCells();
    cells.begin(FEET, withPanel, overlay());
    for (const cell of order) cells.look(cell.x, cell.y, cell.z);
    assert.equal(cells.openPanelNear, true);
  }
  const none = room();
  for (const order of [ascending, descending]) {
    const cells = new ExpansionCells();
    cells.begin(FEET, none, overlay());
    for (const cell of order) cells.look(cell.x, cell.y, cell.z);
    assert.equal(cells.openPanelNear, false);
  }
});

test("each new expansion asks again, so a panel placed between two expansions is seen by the second", () => {
  const world = room();
  const cells = new ExpansionCells();
  cells.begin(FEET, world, overlay());
  assert.equal(cells.openPanelNear, false);
  world.load({ x: 1, y: 63, z: 0 }, {
    stateId: 20,
    collisionShapes: [PANEL_EAST],
    traits: { empty: false, openable: true, open: true, activationGroup: "oak_door", upperHalf: false },
  });
  cells.begin(FEET, world, overlay());
  assert.equal(cells.openPanelNear, true);
});
