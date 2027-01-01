// The night cause texts: what happens if nobody sleeps, how many sleepers end the night, and the last nights' lengths.
import assert from "node:assert/strict";
import test from "node:test";
import { nightFull } from "./night-words.ts";

test("the full text says the sleepers needed and the last nights, each as given", () => {
  const cases: Array<[number, Parameters<typeof nightFull>[1], string]> = [
    [9.3, { sleepersNeeded: 2, lastNightsMinutes: [1.4, 9.3] }, "2 sleeping players end the night; your last nights took 1.4, 9.3 min"],
    [9.3, { sleepersNeeded: 1, lastNightsMinutes: [9.3] }, "1 sleeping player ends the night; your last nights took 9.3 min"],
    [9.3, { lastNightsMinutes: [9.3] }, "enough sleeping players end it sooner; your last nights took 9.3 min"],
    [9.3, { sleepersNeeded: 2, lastNightsMinutes: [] }, "2 sleeping players end the night"],
    [9.3, {}, "enough sleeping players end it sooner"],
    [2, { sleepersNeeded: 2, lastNightsMinutes: [5, 3, 2] }, "2 sleeping players end the night; your last nights took 5.0, 3.0, 2.0 min"],
  ];
  for (const [minutes, facts, clauses] of cases) {
    const head = `(day comes in ${minutes.toFixed(1)} min) if nobody sleeps; `;
    assert.equal(nightFull(minutes, facts), head + clauses);
  }
});
