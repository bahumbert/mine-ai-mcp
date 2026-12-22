// A refused build is called ready only when its whole bill is carried, not only the items it was missing.
import assert from "node:assert/strict";
import test from "node:test";
import type { StepRecord, WorkInput } from "./mind.ts";
import { workParts } from "./prompt-parts.ts";
import { FakeRuntime, testPersona } from "./testing.ts";

const BILL = [{ item: "oak_planks", count: 40 }, { item: "oak_door", count: 1 }];
const REFUSED: StepRecord = {
  step: "build a small house",
  outcome: "failed",
  detail: "missing 10 oak_planks for a small house (the rest is carried): fetch exactly the missing items with get_items, then build again",
};
const READY = "Everything a small house was missing (10 oak_planks) is carried now: build it again.";

/** The work prompt's "carried" sentence after a refusal with {@link BILL}, with `inventory` carried. */
function carriedSentence(inventory: { name: string; count: number }[]): string {
  const input: WorkInput = {
    persona: testPersona(),
    objective: { text: "build a house", requester: "Steve", purpose: null },
    snapshot: { ...new FakeRuntime().snapshot, inventory },
    places: [],
    areas: [],
    steps: [{ ...REFUSED, bill: BILL }],
    paused: [],
  };
  const part = workParts(input).find((candidate) => candidate.key === "carried");
  assert.ok(part, "the carried part");
  return part.render(0);
}

const planks = (count: number) => ({ name: "oak_planks", count });
const DOOR = { name: "oak_door", count: 1 };

// A record with no bill keeps the missing-items rule: `llm-mind.test.ts` "a build refused for missing materials ..." holds it.
for (const { carried, inventory, sentence } of [
  { carried: "the missing items alone", inventory: [planks(10), DOOR], sentence: "" },
  { carried: "the whole bill", inventory: [planks(40), DOOR], sentence: READY },
  { carried: "the whole bill over two stacks", inventory: [planks(39), planks(1), DOOR], sentence: READY },
  { carried: "one plank under the bill", inventory: [planks(39), DOOR], sentence: "" },
  { carried: "no billed door", inventory: [planks(40)], sentence: "" },
]) {
  test(`${carried} carried: ${sentence === "" ? "no sentence" : "the sentence"}`, () => {
    assert.equal(carriedSentence(inventory), sentence);
  });
}
