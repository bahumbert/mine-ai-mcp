// Tests of the herds the brain keeps from its breeds (plan 2026-12-14-animal-breeding T11). Where two breeds are one spot is held by `sameHerdSpot` in `memory.test.ts`.
import assert from "node:assert/strict";
import test from "node:test";
import type { KnownHerd, Memory } from "../memory.ts";
import { herdsOf, learnHerd, type HerdHolder } from "./herd-store.ts";

const herd = (patch: Partial<KnownHerd> = {}): KnownHerd => ({ animal: "cow", x: 100, y: 64, z: 200, dimension: "overworld", bredAt: "2026-12-19T10:00:00.000Z", adultsNear: 2, youngNear: 1, ...patch });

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
