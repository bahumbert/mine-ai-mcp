// Tests of the warehouse chest rule: chests are placed so the door still reaches every other cell and every chest.
import assert from "node:assert/strict";
import test from "node:test";
import { areaKey, type BlockArea } from "../runtime-client.ts";
import { FACINGS, roomCells, type Blueprint, type Position } from "./blueprint.ts";
import { aisleSpots } from "./chest-aisle.ts";

const DOOR: Position = { x: 0, y: 64, z: 0 };

/** A hall with a closed room 7 wide and 4 deep behind a door in the middle of its front wall (facing north: x -3..3, z 1..4). */
const HALL: Blueprint = {
  name: "hall",
  size: { x: 9, y: 1, z: 6 },
  cells: [{ x: 4, y: 0, z: 0, role: "door" }, ...[1, 2, 3, 4].flatMap((z) => [1, 2, 3, 4, 5, 6, 7].map((x) => ({ x, y: 0, z, role: "air" as const })))],
};

/** A spot at the door's height. */
const at = (x: number, z: number): Position => ({ x, y: DOOR.y, z });
const key = (spot: Position) => areaKey(spot.x, spot.y, spot.z);

/** A world read where every cell near the door is air, then `blocks` replaces some of them. */
function openArea(blocks: readonly (readonly [Position, string])[] = []): BlockArea {
  const cells = new Map<string, string>();
  for (let x = -8; x <= 8; x += 1) for (let z = -8; z <= 8; z += 1) for (const y of [DOOR.y, DOOR.y + 1]) cells.set(areaKey(x, y, z), "air");
  for (const [spot, block] of blocks) cells.set(key(spot), block);
  return { blocks: cells, kinds: {} };
}

const sides = (spot: Position): Position[] => [{ ...spot, x: spot.x + 1 }, { ...spot, x: spot.x - 1 }, { ...spot, z: spot.z + 1 }, { ...spot, z: spot.z - 1 }];

/** The room cells a walk from `entry` reaches when no chest stands on the way: the test's own reading of "the door reaches it". */
function walked(entry: Position, room: readonly Position[], chests: readonly Position[]): Set<string> {
  const free = new Set(room.map(key).filter((cell) => !chests.some((chest) => key(chest) === cell)));
  const reached = new Set<string>();
  const next = [entry];
  for (let spot = next.pop(); spot !== undefined; spot = next.pop()) {
    if (reached.has(key(spot)) || !free.has(key(spot))) continue;
    reached.add(key(spot));
    next.push(...sides(spot));
  }
  return reached;
}

/** The chests placed one at a time on the first aisle spot until none is left, `chests` standing before. */
function filled(facing: (typeof FACINGS)[number], chests: readonly Position[] = [], area: BlockArea = openArea()): Position[] {
  const taken = [...chests];
  for (let spot = aisleSpots(HALL, DOOR, facing, taken, area)[0]; spot !== undefined; spot = aisleSpots(HALL, DOOR, facing, taken, area)[0]) {
    taken.push(spot);
    assert.ok(taken.length <= roomCells(HALL, DOOR, facing).length, "it ends");
  }
  return taken.slice(chests.length);
}

test("chests placed one at a time, at least 8, stand apart and leave every other cell and every chest reached from the door, at each facing", () => {
  for (const facing of FACINGS) {
    const room = roomCells(HALL, DOOR, facing);
    const entry = room.find((cell) => sides(DOOR).some((side) => key(side) === key(cell)))!;
    const taken: Position[] = [];
    for (const spot of filled(facing)) {
      const before = walked(entry, room, taken);
      assert.ok(taken.every((chest) => Math.abs(chest.x - spot.x) + Math.abs(chest.z - spot.z) > 1), `${facing}: ${key(spot)} is beside a chest`);
      taken.push(spot);
      const after = walked(entry, room, taken);
      assert.deepEqual([...after].sort(), [...before].filter((cell) => cell !== key(spot)).sort(), `${facing}: ${key(spot)} cuts a cell off`);
      for (const chest of taken) assert.ok(sides(chest).some((side) => after.has(key(side))), `${facing}: the chest at ${key(chest)} is closed in`);
    }
    assert.ok(taken.length >= 8, `${facing}: ${taken.length} chests`);
  }
});

test("a cell that is the only way to part of the room takes no chest", () => {
  // The row z=2 is shut but for its west end, so the cells (-3,1), (-3,2) and (-3,3) are the way to the back.
  const area = openArea([-2, -1, 0, 1, 2, 3].map((x) => [at(x, 2), "stone"] as const));
  const spots = aisleSpots(HALL, DOOR, "north", [], area).map(key);
  for (const way of [at(-3, 1), at(-3, 2), at(-3, 3)]) assert.ok(!spots.includes(key(way)), key(way));
  assert.ok(spots.includes(key(at(3, 4))), "the far end of the back row still takes one");
});

test("a row the door cannot get past, blocked at the feet or the head, gets no chest behind it", () => {
  const area = openArea([-3, -2, -1, 0, 1, 2, 3].map((x) => [x < 0 ? at(x, 2) : { ...at(x, 2), y: DOOR.y + 1 }, "stone"] as const));
  const spots = aisleSpots(HALL, DOOR, "north", [], area);
  assert.ok(spots.length > 0);
  assert.deepEqual(spots.filter((spot) => spot.z !== 1), []);
});

test("a chest or a block on the cell just inside the door leaves no spot", () => {
  assert.deepEqual(aisleSpots(HALL, DOOR, "north", [at(0, 1)], openArea([[at(0, 1), "chest"]])), []);
  assert.deepEqual(aisleSpots(HALL, DOOR, "north", [], openArea([[at(0, 1), "stone"]])), []);
});

test("chests placed by hand, side by side and one closed in by them, still leave spots for more", () => {
  const byHand = [at(-3, 4), at(-2, 4), at(-3, 3)];
  const added = filled("north", byHand, openArea(byHand.map((spot) => [spot, "chest"] as const)));
  assert.ok(added.length >= 6, `${added.length} more chests`);
  assert.ok(added.every((spot) => byHand.every((chest) => Math.abs(chest.x - spot.x) + Math.abs(chest.z - spot.z) > 1)));
});
