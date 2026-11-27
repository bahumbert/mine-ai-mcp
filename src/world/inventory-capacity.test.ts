import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { handEmptiesWithoutToss } from "./inventory-capacity.js";

// Slots 9-44 (the main inventory and the hotbar) full of dirt; a test overrides the slots it needs.
const fullBag: Record<number, { name: string } | null> = Object.fromEntries(
  Array.from({ length: 36 }, (_, index) => [index + 9, { name: "dirt" }]),
);

// A full bag tosses the held stack (false); one empty hotbar slot (40) or one empty main slot (20) takes it (true).
test("emptying the hand: a full bag tosses the held stack, a free slot in the hotbar or the main inventory takes it", () => {
  const cases: readonly { readonly freeSlot: number | null; readonly empties: boolean }[] = [
    { freeSlot: null, empties: false },
    { freeSlot: 40, empties: true },
    { freeSlot: 20, empties: true },
  ];
  for (const { freeSlot, empties } of cases) {
    const slots = { ...fullBag, 36: { name: "stone_hoe" }, ...(freeSlot === null ? {} : { [freeSlot]: null }) };
    assert.equal(handEmptiesWithoutToss(createFakeBot({ slots }).bot), empties, `free slot ${freeSlot ?? "none"}`);
  }
});
