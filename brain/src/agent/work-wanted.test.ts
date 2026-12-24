// Tests of what a step wants to carry (`Work.wanted`, item -> count): a fetching step asks what is carried plus its count, a done step releases its items.
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "../actions.ts";
import type { Objective } from "../mind.ts";
import { newWork, releaseWanted, wantFromStep } from "./work.ts";

const objective: Objective = { text: "get wood", requester: null, purpose: null };

/** The wants of the steps in order, read as item -> count, with `inventory` carried at the steps' start. */
function wantsOf(steps: readonly Step[], inventory: { name: string; count: number }[] = []): Record<string, number> {
  const work = newWork(objective);
  for (const step of steps) wantFromStep(work, step, inventory);
  return Object.fromEntries(work.wanted);
}

test("a fetching step wants what is carried plus its count; an item listed twice adds up; the latest step wins", () => {
  const logs = (...counts: number[]): Step => ({ skill: "get_items", items: counts.map((count) => ({ item: "oak_log", count })) });
  const rows: readonly (readonly [readonly Step[], { name: string; count: number }[], Record<string, number>])[] = [
    [[logs(25)], [{ name: "oak_log", count: 3 }], { oak_log: 28 }],
    [[{ skill: "hunt", mob: "cow", drop: "leather", count: 5 }], [{ name: "leather", count: 2 }], { leather: 7 }],
    [[{ skill: "craft_item", item: "oak_planks", count: 2 }], [{ name: "oak_planks", count: 1 }], { oak_planks: 3 }],
    [[logs(10, 15)], [], { oak_log: 25 }],
    [[logs(25), logs(10)], [], { oak_log: 10 }],
  ];
  assert.deepEqual(rows.map(([steps, carried]) => wantsOf(steps, carried)), rows.map(([, , wanted]) => wanted));
});

test("a step done in full releases its items to one each, the entries kept; a part-done one keeps their counts", () => {
  const step: Step = { skill: "get_items", items: [{ item: "oak_log", count: 25 }] };
  const released = (done: { partly?: true }): Record<string, number> => {
    const work = newWork(objective);
    wantFromStep(work, step, []);
    releaseWanted(work, step, done);
    return Object.fromEntries(work.wanted);
  };
  assert.deepEqual([released({}), released({ partly: true })], [{ oak_log: 1 }, { oak_log: 25 }]);
});
