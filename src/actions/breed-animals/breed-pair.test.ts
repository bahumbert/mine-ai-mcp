// The pair of grown animals a breed step feeds: nearest adults, not resting, within PAIR_RANGE of each other.
import assert from "node:assert/strict";
import test from "node:test";
import { type BreedCandidate, PAIR_RANGE, pickPair } from "./breed-pair.js";

const NOW = 1000;

function animal(
  id: number,
  age: BreedCandidate["age"],
  position: { x: number; y: number; z: number },
): BreedCandidate {
  const distance = Math.hypot(position.x, position.y, position.z);
  return { id, uuid: `uuid-${id}`, age, distance, position };
}

test("pickPair nearest", () => {
  const candidates = [
    animal(1, "adult", { x: 3, y: 0, z: 0 }),
    animal(2, "adult", { x: 9, y: 0, z: 0 }),
    animal(3, "adult", { x: 20, y: 0, z: 0 }),
    animal(4, "baby", { x: 0, y: 0, z: 2 }),
  ];
  const result = pickPair(candidates, new Map(), NOW);
  assert.deepEqual(result.pair?.map((c) => c.id), [1, 2]);
  assert.equal(result.adults, 2);
  assert.equal(result.young, 1);
});

test("the second within PAIR_RANGE", () => {
  // Bot at origin: adults at x=3 (3 blocks away) and x=-9 (9 blocks away) are 12 apart, beyond PAIR_RANGE.
  const candidates = [animal(1, "adult", { x: 3, y: 0, z: 0 }), animal(2, "adult", { x: -9, y: 0, z: 0 })];
  const result = pickPair(candidates, new Map(), NOW);
  assert.equal(result.pair, null);
  assert.equal(result.adults, 2);
  assert.equal(result.young, 0);
});

test("unknown age is no adult", () => {
  const candidates = [animal(1, "unknown", { x: 3, y: 0, z: 0 }), animal(2, "adult", { x: 5, y: 0, z: 0 })];
  const result = pickPair(candidates, new Map(), NOW);
  assert.equal(result.pair, null);
  assert.equal(result.adults, 1);
});

test("a resting parent is skipped", () => {
  const a = animal(1, "adult", { x: 3, y: 0, z: 0 });
  const b = animal(2, "adult", { x: 9, y: 0, z: 0 });
  const c = animal(3, "adult", { x: 12, y: 0, z: 0 });
  const rest = new Map([[a.uuid, NOW + 100]]);
  const result = pickPair([a, b, c], rest, NOW);
  assert.deepEqual(result.pair?.map((x) => x.id), [2, 3]);
});

test("within keeps the pair inside", () => {
  const candidates = [
    animal(1, "adult", { x: 3, y: 0, z: 0 }),
    animal(2, "adult", { x: 5, y: 0, z: 0 }),
    animal(3, "adult", { x: 6, y: 0, z: 0 }),
  ];
  const within = { min: { x: 4, y: -1, z: -1 }, max: { x: 7, y: 1, z: 1 } };
  const result = pickPair(candidates, new Map(), NOW, within);
  assert.deepEqual(result.pair?.map((x) => x.id), [2, 3]);
  assert.equal(result.adults, 2);
});

test("isolated nearest adult", () => {
  // Adult 1 is more than PAIR_RANGE from both others; adults 2 and 3 are 6.7 apart and are the pair.
  const candidates = [
    animal(1, "adult", { x: 1, y: 0, z: 0 }),
    animal(2, "adult", { x: 8, y: 0, z: 6 }),
    animal(3, "adult", { x: 11, y: 0, z: 0 }),
  ];
  const result = pickPair(candidates, new Map(), NOW);
  assert.deepEqual(result.pair?.map((x) => x.id).sort(), [2, 3]);
});

test("either parent resting", () => {
  const a = animal(1, "adult", { x: 3, y: 0, z: 0 });
  const b = animal(2, "adult", { x: 5, y: 0, z: 0 });
  const c = animal(3, "adult", { x: 12, y: 0, z: 0 });
  const rest = new Map([[b.uuid, NOW + 100]]);
  // A-B is refused for B resting; A-C is 9 apart, beyond PAIR_RANGE; B-C is refused for B resting.
  assert.equal(pickPair([a, b, c], rest, NOW).pair, null);
});

test("the same entity twice is no pair", () => {
  const a = animal(1, "adult", { x: 3, y: 0, z: 0 });
  assert.equal(pickPair([a, a], new Map(), NOW).pair, null);
});

test("a rest ending now is free, one tick later resting", () => {
  const a = animal(1, "adult", { x: 3, y: 0, z: 0 });
  const b = animal(2, "adult", { x: 9, y: 0, z: 0 });
  assert.deepEqual(pickPair([a, b], new Map([[a.uuid, NOW]]), NOW).pair?.map((x) => x.id), [1, 2]);
  assert.equal(pickPair([a, b], new Map([[a.uuid, NOW + 1]]), NOW).pair, null);
});

test("BREED_RANGE counts an adult at 16 and not at 17", () => {
  const at16 = animal(1, "adult", { x: 16, y: 0, z: 0 });
  const near = animal(2, "adult", { x: 9, y: 0, z: 0 });
  const at17 = animal(3, "adult", { x: 17, y: 0, z: 0 });
  const result = pickPair([at16, near, at17], new Map(), NOW);
  assert.equal(result.adults, 2);
  assert.deepEqual(result.pair?.map((x) => x.id).sort(), [1, 2]);
});

test("box edges count on the min and y/z sides too", () => {
  const box = { min: { x: 0, y: -1, z: -1 }, max: { x: 8, y: 1, z: 1 } };
  const inside = [
    animal(1, "adult", { x: 0, y: 0, z: 0 }), // min x edge
    animal(2, "adult", { x: 4, y: 1, z: 0 }), // max y edge
    animal(3, "adult", { x: 4, y: 0, z: -1 }), // min z edge
    animal(4, "adult", { x: 8, y: 0, z: 0 }), // max x edge
  ];
  const outside = [
    animal(5, "adult", { x: -1, y: 0, z: 0 }), // one past min x
    animal(6, "adult", { x: 4, y: 2, z: 0 }), // one past max y
    animal(7, "adult", { x: 4, y: 0, z: -2 }), // one past min z
  ];
  const result = pickPair([...inside, ...outside], new Map(), NOW, box);
  assert.equal(result.adults, 4);
  assert.ok(result.pair?.every((x) => x.id <= 4));
});

test("pair at PAIR_RANGE and one beyond", () => {
  assert.equal(PAIR_RANGE, 8);
  const at = [animal(1, "adult", { x: 3, y: 0, z: 0 }), animal(2, "adult", { x: -5, y: 0, z: 0 })];
  assert.deepEqual(pickPair(at, new Map(), NOW).pair?.map((x) => x.id), [1, 2]);
  const beyond = [animal(1, "adult", { x: 3, y: 0, z: 0 }), animal(2, "adult", { x: -6, y: 0, z: 0 })];
  assert.equal(pickPair(beyond, new Map(), NOW).pair, null);
});

test("box edge in and out: the box is grown by half a block on x, so -0.5 and 9.5 are in and -0.51 and 9.51 are out", () => {
  const candidates = [
    animal(1, "adult", { x: 9.5, y: 0, z: 0 }), // on the max fence line: in
    animal(2, "adult", { x: 1, y: 0, z: 0 }), // in
    animal(3, "adult", { x: 9.51, y: 0, z: 0 }), // past the max fence line: out
    animal(4, "adult", { x: 8.9, y: 0, z: 0 }), // in
    animal(5, "adult", { x: -0.5, y: 0, z: 0 }), // on the min fence line: in
    animal(6, "adult", { x: -0.51, y: 0, z: 0 }), // past the min fence line: out
  ];
  const within = { min: { x: 0, y: -1, z: -1 }, max: { x: 8, y: 1, z: 1 } };
  const result = pickPair(candidates, new Map(), NOW, within);
  assert.ok(result.pair && result.pair.every((x) => [1, 2, 4, 5].includes(x.id)), `pair ${JSON.stringify(result.pair?.map((x) => x.id))}`);
  assert.equal(result.adults, 4);
});
