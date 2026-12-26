import { MemoryWorld } from "../world/memory-world.js";
import { loadedObservation, type BlockTraits } from "../world/world.js";
import { OverlayInterner, PlanningOverlay } from "./planning-overlay.js";
import assert from "node:assert/strict";
import test from "node:test";

const DOOR_TRAITS: BlockTraits = {
  empty: false,
  liquid: null,
  liquidSource: false,
  waterlogged: false,
  waterloggable: false,
  climbable: false,
  openable: true,
  open: false,
  activationGroup: "door",
  upperHalf: false,
  falling: false,
  yielding: false,
  damaging: false,
  interactive: false,
  parkourTakeoff: "normal",
  safeToBreak: true,
};

test("equivalent overlay results share identity independent of edit order", () => {
  const interner = new OverlayInterner();
  const root = new PlanningOverlay(interner);
  const first = root
    .apply({ kind: "place", position: { x: 1, y: 2, z: 3 }, stateId: 4 })
    .apply({ kind: "break", position: { x: 2, y: 2, z: 3 }, stateId: 0 });
  const second = root
    .apply({ kind: "break", position: { x: 2, y: 2, z: 3 }, stateId: 0 })
    .apply({ kind: "place", position: { x: 1, y: 2, z: 3 }, stateId: 4 });
  assert.equal(first.identity, second.identity);
});

test("an opened door keeps its block's per-cell offset", () => {
  const world = new MemoryWorld();
  const at = { x: 3, y: 4, z: 5 };
  world.load(at, { stateId: 6, horizontalOffset: 0.25, traits: { empty: false, activationGroup: "door" } });
  const opened = new PlanningOverlay(new OverlayInterner()).apply({ kind: "activate", position: at, stateId: 7 }).blockAt(world, at.x, at.y, at.z);
  assert.equal(opened.kind === "loaded" && opened.horizontalOffset, 0.25);
  assert.equal(opened.kind === "loaded" && opened.traits.open, true);
});

test("a planned opening reads the boxes of the open form, never the closed block's own", () => {
  const at = { x: 3, y: 4, z: 5 };
  const closedBox = { minX: 0, minY: 0, minZ: 0, maxX: 0.1875, maxY: 1, maxZ: 1 };
  const openBox = { minX: 0, minY: 0, minZ: 0.8125, maxX: 1, maxY: 1, maxZ: 1 };
  const open = loadedObservation(7, [openBox], { ...DOOR_TRAITS, open: true });
  const world = new MemoryWorld();
  world.load(at, { stateId: 6, collisionShapes: [closedBox], traits: DOOR_TRAITS, opened: open });
  const opened = new PlanningOverlay(new OverlayInterner()).apply({ kind: "activate", position: at, stateId: 6 }).blockAt(world, at.x, at.y, at.z);
  assert.equal(opened.kind === "loaded" && opened.stateId, 7);
  assert.deepEqual(opened.kind === "loaded" && opened.collisionShapes, [openBox]);
});

test("a closed door with no read open form assumes no boxes for its opening", () => {
  const at = { x: 3, y: 4, z: 5 };
  const world = new MemoryWorld();
  world.load(at, { stateId: 6, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 0.1875, maxY: 1, maxZ: 1 }], traits: DOOR_TRAITS });
  const opened = new PlanningOverlay(new OverlayInterner()).apply({ kind: "activate", position: at, stateId: 6 }).blockAt(world, at.x, at.y, at.z);
  assert.equal(opened.kind === "loaded" && opened.traits.open, true);
  assert.deepEqual(opened.kind === "loaded" && opened.collisionShapes, []);
});
