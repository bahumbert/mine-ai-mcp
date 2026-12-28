// What the drop_item test files share: the bot's own chest, and the next drop after one that broke off.
import assert from "node:assert/strict";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";
import type { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** A chest the runtime remembers as the bot's own (`observed_containers`), 6 blocks from the spawn point. */
export const OWN_CHEST = { x: 6, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 3 };

/** The next drop after an interrupted one runs and finishes: a new signal, the same bot. */
export async function nextDropFinishes(runtime: FakeRuntime): Promise<void> {
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: 64 }] });
  const next = await runStep(stepSchema.parse({ skill: "drop_item", items: [{ item: "cobblestone" }] }), { ...contextFor(runtime), self: "Ayla" });
  assert.equal(next.status, "done", JSON.stringify(next));
}
