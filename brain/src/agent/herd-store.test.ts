// Tests of the herds the brain keeps from its breeds (plan 2026-12-14-animal-breeding T11). Where two breeds are one spot is held by `sameHerdSpot` in `memory.test.ts`.
import assert from "node:assert/strict";
import test from "node:test";
import type { KnownHerd, Memory } from "../memory.ts";
import { herdsOf, learnFromStep, learnHerd, type HerdHolder } from "./herd-store.ts";

const herd = (patch: Partial<KnownHerd> = {}): KnownHerd => ({ animal: "cow", x: 100, y: 64, z: 200, dimension: "overworld", bredAt: "2026-12-19T10:00:00.000Z", adultsNear: 2, youngNear: 1, ...patch });

/** A breed's receipt: two cows fed wheat at x 3.5 and 5.5, the young at x 4.5 (`BreedAnimalsReceipt`). */
const twoCowsBred = {
  animal: "cow", food: "wheat", fed: 2, foodUnconfirmed: 0, young: { entityId: 41, position: { x: 4.5, y: 64, z: -2.5 } },
  parents: [{ x: 3.5, y: 64, z: -2.5 }, { x: 5.5, y: 64, z: -2.5 }], dimension: "minecraft:overworld", adultsNear: 2, youngNear: 1,
};
const ENDED = "2026-12-19T10:05:00.000Z";

/** A holder that records what it was asked to save. */
function holder(): HerdHolder & { readonly saved: Memory[] } {
  const saved: Memory[] = [];
  return { saved, memorize: (memory: Memory) => void saved.push(memory) };
}

test("a herd is kept and saved as a note", () => {
  const memory = holder();
  const lines: string[] = [];
  learnHerd(memory, herd(), (line) => lines.push(line));
  assert.deepEqual(herdsOf(memory), [herd()]);
  assert.deepEqual(memory.saved, [{ kind: "herd", ...herd() }]);
  assert.deepEqual(lines, ["herd: cow bred at 100 64 200, overworld"]);
});

test("a breed in a known spot replaces that herd, any other spot is a new herd, and each breed is saved", () => {
  const memory = holder();
  const names = (): string[] => herdsOf(memory).map((kept) => `${kept.animal} ${kept.x} ${kept.dimension}`);
  learnHerd(memory, herd(), () => undefined);
  learnHerd(memory, herd({ x: 116, bredAt: "2026-12-19T11:00:00.000Z", adultsNear: 3 }), () => undefined);
  assert.deepEqual(herdsOf(memory), [herd({ x: 116, bredAt: "2026-12-19T11:00:00.000Z", adultsNear: 3 })], "16 blocks: one spot, the newer wins");
  learnHerd(memory, herd({ x: 133 }), () => undefined);
  learnHerd(memory, herd({ x: 116, animal: "sheep" }), () => undefined);
  learnHerd(memory, herd({ x: 116, dimension: "the_nether" }), () => undefined);
  assert.deepEqual(names(), ["cow 116 overworld", "cow 133 overworld", "sheep 116 overworld", "cow 116 the_nether"], "17 blocks, another animal and another dimension each make a spot");
  learnHerd(memory, herd({ x: 116, dimension: "minecraft:overworld", adultsNear: 5 }), () => undefined);
  assert.deepEqual(names(), ["cow 133 overworld", "sheep 116 overworld", "cow 116 the_nether", "cow 116 minecraft:overworld"], "minecraft:overworld is overworld: the first cow herd is replaced");
  assert.equal(memory.saved.length, 6, "each breed is saved");
});

test("four spots kept, the oldest out; a breed in a known spot makes that herd the newest", () => {
  const memory = holder();
  for (const x of [0, 100, 200, 300]) learnHerd(memory, herd({ x }), () => undefined);
  learnHerd(memory, herd({ x: 0, adultsNear: 4 }), () => undefined);
  learnHerd(memory, herd({ x: 400 }), () => undefined);
  assert.deepEqual(herdsOf(memory).map((kept) => kept.x), [200, 300, 0, 400], "the herd at 100 went out, not the one just bred at 0");
});

test("holders keep their own herds", () => {
  const [first, second] = [holder(), holder()];
  learnHerd(first, herd(), () => undefined);
  assert.deepEqual(herdsOf(second), []);
});

test("a done breed writes a herd at the first parent's floored position, bred at the step's end", () => {
  const memory = holder();
  const lines: string[] = [];
  learnFromStep(memory, { status: "done", detail: "fed 2 cow wheat", bred: twoCowsBred }, ENDED, (line) => lines.push(line));
  const written = { animal: "cow", x: 3, y: 64, z: -3, dimension: "minecraft:overworld", bredAt: ENDED, adultsNear: 2, youngNear: 1 };
  assert.deepEqual(herdsOf(memory), [written]);
  assert.deepEqual(memory.saved, [{ kind: "herd", ...written }]);
  assert.deepEqual(lines, ["herd: cow bred at 3 64 -3, minecraft:overworld"]);
});

test("a receipt with no parent takes the young's floored position", () => {
  const memory = holder();
  learnFromStep(memory, { status: "done", detail: "fed", bred: { ...twoCowsBred, parents: [] } }, ENDED, () => undefined);
  assert.deepEqual(herdsOf(memory).map((kept) => [kept.x, kept.y, kept.z]), [[4, 64, -3]]);
});

test("a receipt with no young and no parent writes none and logs", () => {
  const memory = holder();
  const lines: string[] = [];
  learnFromStep(memory, { status: "done", detail: "fed", bred: { ...twoCowsBred, parents: [], young: null } }, ENDED, (line) => lines.push(line));
  assert.deepEqual(herdsOf(memory), []);
  assert.deepEqual(memory.saved, []);
  assert.deepEqual(lines, ["herd: no position in the breed receipt"]);
});

test("a done step with no receipt writes none", () => {
  const memory = holder();
  learnFromStep(memory, { status: "done", detail: "fed cow" }, ENDED, () => undefined);
  assert.deepEqual(herdsOf(memory), []);
  assert.deepEqual(memory.saved, []);
});
