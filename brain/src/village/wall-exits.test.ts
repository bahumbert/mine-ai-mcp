// A gate is a way out only where the bot can walk through it: what stands right before and behind it counts (walls review SF1).
import assert from "node:assert/strict";
import test from "node:test";
import { carry, run, set, village, wallStep, watched } from "../skills/wall-step-fixtures.test.ts";
import { DIM, HOME, HOST, readWhole, SELF, VILLAGE, world } from "./wall-fixtures.test.ts";
import type { WallContext, WallFacts } from "./wall-read.ts";
import type { FakeRuntime } from "../testing.ts";

/** The flat village's one gate, and the cells right outside and inside it. */
const GATE = { x: 0, z: -10 };
const OUTSIDE = { x: 0, z: -11 };
const INSIDE = { x: 0, z: -9 };

const contextOf = (runtime: FakeRuntime): WallContext => ({ source: runtime, self: SELF, dimension: DIM, at: HOST, home: HOME, areas: VILLAGE, claims: [], lightBlock: "torch" });
const northGates = (facts: WallFacts) => facts.gates.filter((gate) => gate.side === "north").map((gate) => `${gate.id} ${gate.standing ? "standing" : "new"} ${gate.leadsOut ? "out" : "shut"}`);

/** A column of `block` from the ground row up, `high` cells. */
function pile(runtime: FakeRuntime, column: { x: number; z: number }, block: string, high: number): void {
  for (let y = 64; y < 64 + high; y += 1) set(runtime, column, y, block);
}

const IN_THE_WAY = [
  { name: "a trunk", block: "oak_log", high: 4 },
  { name: "a fence", block: "oak_fence", high: 1 },
  { name: "a wall two high", block: "cobblestone", high: 2 },
];

for (const { name, block, high } of IN_THE_WAY) {
  for (const [side, column] of [["outside", OUTSIDE], ["inside", INSIDE]] as const) {
    test(`${name} right ${side}: no new gate goes there, and the side's gate goes to a column beside it`, async () => {
      const runtime = world();
      pile(runtime, column, block, high);
      const gates = northGates(await readWhole(contextOf(runtime)));
      assert.equal(gates.length, 1, gates.join(", "));
      // A 2-high wall is ground, so the columns beside it are not level: the gate may go two columns off.
      assert.match(gates[0]!, /^gate north -?[12],-10 new out$/u);
    });

    test(`${name} right ${side} of a standing gate: it leads nowhere, and another gate is listed for the side`, async () => {
      const runtime = world();
      set(runtime, GATE, 64, "oak_fence_gate");
      pile(runtime, column, block, high);
      const gates = northGates(await readWhole(contextOf(runtime)));
      assert.ok(gates.includes("gate north 0,-10 standing shut"), gates.join(", "));
      assert.ok(gates.some((gate) => / new out$/u.test(gate)), gates.join(", "));
    });
  }
}

const SHUTTING = [
  { name: "leaves at head height only", cells: [[65, "oak_leaves"]] },
  { name: "a block to step up on with leaves over the head", cells: [[64, "cobblestone"], [66, "oak_leaves"]] },
  { name: "lava", cells: [[64, "lava"]] },
] as const;

for (const { name, cells } of SHUTTING) {
  for (const [side, column] of [["outside", OUTSIDE], ["inside", INSIDE]] as const) {
    test(`${name} right ${side} of a standing gate shuts it`, async () => {
      const runtime = world();
      set(runtime, GATE, 64, "oak_fence_gate");
      for (const [y, block] of cells) set(runtime, column, y, block);
      const gates = northGates(await readWhole(contextOf(runtime)));
      assert.ok(gates.includes("gate north 0,-10 standing shut"), gates.join(", "));
    });
  }
}

test("from a standing gate that leads nowhere, the gate listed instead is put in by the next step", async () => {
  const w = village();
  set(w.runtime, GATE, 64, "oak_fence_gate");
  pile(w.runtime, OUTSIDE, "oak_log", 3);
  const listed = (await watched(w)).gates.find((gate) => gate.side === "north" && !gate.standing)!;
  carry(w.runtime, { name: "oak_fence_gate", count: 2 });
  w.runtime.snapshot = { ...w.runtime.snapshot, position: { x: listed.x, y: 64, z: -2 } };
  const result = await run(w, wallStep({ stretch: listed.id, gate: "oak_fence_gate" }));
  assert.equal(result.status, "done", JSON.stringify(result));
});

const PASSABLE = [
  { name: "a torch", block: "torch" },
  { name: "a flower", block: "poppy" },
  { name: "another gate", block: "oak_fence_gate" },
  { name: "one block to step up on", block: "cobblestone" },
];

for (const { name, block } of PASSABLE) {
  test(`${name} right inside a standing gate still lets the bot through`, async () => {
    const runtime = world();
    set(runtime, GATE, 64, "oak_fence_gate");
    pile(runtime, INSIDE, block, 1);
    assert.deepEqual(northGates(await readWhole(contextOf(runtime))), ["gate north 0,-10 standing out"]);
  });
}

test("a gate whose way is blocked while the bot walks to it is not put in: the answer says why and names the next", async () => {
  const w = village();
  await watched(w);
  carry(w.runtime, { name: "oak_fence_gate", count: 2 });
  w.runtime.snapshot = { ...w.runtime.snapshot, position: { x: 0, y: 64, z: -2 } };
  const act = w.runtime.submit.bind(w.runtime);
  w.runtime.submit = (tool, input, ...rest) => {
    if (tool === "navigate") pile(w.runtime, OUTSIDE, "oak_log", 3);
    return act(tool, input, ...rest);
  };
  const result = await run(w, wallStep({ stretch: "gate north 0,-10", gate: "oak_fence_gate" }));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.status === "failed" ? result.detail : "", /gate north 0,-10 takes no gate now.*nearest open part: "gate north -?1,-10"/u);
  assert.equal(w.runtime.submitted.some((call) => call.tool === "build_structure"), false);
});
