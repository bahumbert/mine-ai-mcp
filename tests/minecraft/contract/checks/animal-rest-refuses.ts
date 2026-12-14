// Contract observation of feeding a cow immediately after it has bred.
import assert from "node:assert/strict";
import { acknowledgedCommand } from "../../drivers/server-commands.ts";
import type { ContractCheck } from "../checks.ts";
import { afterServerTicks } from "../server-answer.ts";
import { ageWindow, feedAnimal, feedAnswer, type AnimalEvent } from "./animal-feed-love.ts";
import { breedPair, pairFixture } from "./animal-breed-young.ts";

export function refeedWindow(birth: AnimalEvent, sent: AnimalEvent) {
  const refed = ageWindow(birth.age, sent.age);
  // Provisional until the master's real 20/10-tps measurements.
  assert.ok(refed.max <= 120, `parent refeed too late or ambiguous: ${JSON.stringify(refed)}`);
  return refed;
}

export const animalRestRefuses: ContractCheck = {
  name: "animal-rest-refuses",
  fixture: { ...pairFixture, carried: { wheat: 3 } },
  withoutRuntime: true,
  fakeTickRates: [],
  async run(subject) {
    let refed: { min: number; max: number } | undefined;
    const result = await breedPair(subject, "cow", "wheat", 2, async (parent, birth, events) => {
      assert.ok(await acknowledgedCommand({ bot: subject.bot }, [`data merge entity ${parent.uuid} {NoAI:1b}`],
        `if data entity ${parent.uuid} {NoAI:1b}`), "could not freeze the parent for the refusal probe");
      const { sent, before, slot } = await feedAnimal(subject, parent, "wheat", events);
      refed = refeedWindow(birth, sent);
      await afterServerTicks(subject, 40, "resting parent feed");
      feedAnswer(events, sent, parent.id, slot, before, false);
      assert.equal(subject.bot.heldItem?.count, before, "resting parent consumed food");
    });
    return JSON.stringify({ ...result, birthToRefeed: refed });
  },
};
