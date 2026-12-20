// What the brain adds to a runtime's unknown-item answer: a farm animal named as an item gets its pen's bring.
import assert from "node:assert/strict";
import test from "node:test";
import type { CraftingNeeds } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { unknownItem } from "./how-to-get.ts";

const COW = "cow is a mob, not an item: alive: lead_animals or breed_animals with its food, use_on_animals; killed it drops beef, leather (get_items beef hunts it)";
// The measured text of a hostile mob (`src/world/mob-drops.test.ts:88`).
const ZOMBIE = "zombie is a mob, not an item: it drops rotten_flesh, carrot, iron_ingot, potato (get_items rotten_flesh hunts it)";
const DONKEY = "donkey is a mob, not an item: alive: use_on_animals; killed it drops leather (get_items leather hunts it)";
const PEN_BRING = `; with your pen, pen do:"bring" leads them in`;

/** The runtime's answer to `view_crafting_requirements` for an item it does not know: its text, in the contract's wrapper. */
function runtimeAnswering(answer: string): FakeRuntime {
  const runtime = new FakeRuntime();
  const needs: CraftingNeeds = { status: "unknown", missing: [], error: `[UNKNOWN_CRAFT_ITEMS] Minecraft has no registry items named: ${answer}.` };
  runtime.craftingNeeds = async () => needs;
  return runtime;
}

test("only a farm animal with its living food way gets the pen's bring, before the answer's period", async () => {
  for (const { mob, answer, suffix } of [
    { mob: "cow", answer: COW, suffix: PEN_BRING },
    { mob: "zombie", answer: ZOMBIE, suffix: "" },
    { mob: "donkey", answer: DONKEY, suffix: "" },
  ]) {
    assert.equal(await unknownItem(runtimeAnswering(answer), mob), `[UNKNOWN_CRAFT_ITEMS] Minecraft has no registry items named: ${answer}${suffix}.`, mob);
  }
});
