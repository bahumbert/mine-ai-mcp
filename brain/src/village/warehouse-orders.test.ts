// Any order of a village's warehouse events leaves every member knowing what stands (collaboration S3, the review's model,
// 2026-12-28): the model over fixed seeds, and the shortest order of each of its findings.
import assert from "node:assert/strict";
import { test } from "node:test";
import { type Op, play, playSeeds, type Setting, SETTINGS, UNHEARD } from "./warehouse-orders-fixtures.test.ts";

/**
 * Each setting over its first {@link SEEDS} seeds and the ones that failed on the code of 2026-12-28 (`9395dd12d`; of the
 * widened one, `e05e3f189`), which are the planted faults the size is for: the block beside them is a second of runs that
 * guards what they do not reach.
 */
const SEEDS = 500;
const RUNS = [
  { setting: SETTINGS.stay, from: 1, failed: [3316] },
  { setting: SETTINGS.leave, from: 30_000, failed: [30436, 30514, 30626, 31348, 31653, 32215, 32966, 33568, 34180, 34285, 34496, 35594, 35985] },
  { setting: SETTINGS.restart, from: 60_000, failed: [60035, 60148, 65479] },
  { setting: SETTINGS.widened, from: 90_000, failed: [1000023, 1000170, 1000199, 1000586] },
];

for (const { setting, from, failed } of RUNS) {
  test(`${setting.name}: no drawn order leaves a member knowing a warehouse wrong`, async () => {
    const run = await playSeeds(setting, [...Array.from({ length: SEEDS }, (_, at) => from + at), ...failed]);
    assert.deepEqual(run.found.filter((one) => one.wrong !== UNHEARD), []);
  });
}

/** The builder's first warehouse, finished. */
const built = (name: string): Op[] => [["start", name, 0], ["reserve", name, 0], ["finish", name, 1]];

const ORDERS: readonly { readonly name: string; readonly bots: readonly string[]; readonly setting?: Setting; readonly ops: readonly Op[] }[] = [
  {
    name: "a builder's card from before its release brings nothing back on a member that joins once it left",
    bots: ["Ayla", "Theo", "Mo", "Dirk"],
    setting: SETTINGS.widened,
    ops: [...built("Ayla"), ["chat", "Dirk", 0], ["status", "Theo", 1], ["status", "Mo", 1], ["release", "Ayla", 1], ["status", "Theo", 1], ["status", "Mo", 1], ["remove", "Ayla", 1], ["join", "Dirk", 1]],
  },
  {
    name: "a drop's end a member left behind takes nothing from the warehouse its builder came back to finish, then left",
    bots: ["Ayla", "Theo", "Mo", "Dirk"],
    ops: [["start", "Ayla", 0], ["reserve", "Ayla", 0], ["status", "Theo", 1], ["status", "Mo", 1], ["status", "Dirk", 1], ["remove", "Ayla", 1],
      ["status", "Theo", 1], ["status", "Mo", 1], ["status", "Dirk", 1], ["day", "Theo", 0], ["status", "Theo", 1], ["status", "Mo", 1], ["status", "Dirk", 1],
      ["remove", "Mo", 1], ["back", "Ayla", 1], ["status", "Ayla", 1], ["resume", "Ayla", 1], ["finish", "Ayla", 1], ["status", "Theo", 1], ["status", "Dirk", 1], ["remove", "Ayla", 1]],
  },
  {
    name: "released after the wall clock went back: none stands for any member",
    bots: ["Ayla", "Theo", "Mo"],
    ops: [...built("Ayla"), ["status", "Theo", 1], ["clock", "Ayla", 1], ["release", "Ayla", 1]],
  },
  {
    name: "built anew after the wall clock went back: unfinished for every member",
    bots: ["Ayla", "Theo", "Mo"],
    ops: [...built("Ayla"), ["status", "Theo", 1], ["status", "Mo", 1], ["release", "Ayla", 1], ["clock", "Ayla", 1], ["start", "Ayla", 1], ["reserve", "Ayla", 0]],
  },
  {
    name: "one built anew on the same door is not ready for a member that missed the release",
    bots: ["Ayla", "Theo", "Mo"],
    ops: [...built("Ayla"), ["status", "Theo", 1], ["release", "Ayla", 1], ["start", "Ayla", 1], ["reserve", "Ayla", 0]],
  },
  {
    name: "an end a member passes on is believed once the builder is not in the game",
    bots: ["Ayla", "Theo", "Mo"],
    ops: [...built("Ayla"), ["status", "Theo", 1], ["status", "Mo", 1], ["release", "Ayla", 1], ["status", "Mo", 1], ["remove", "Ayla", 1], ["restart", "Ayla", 1]],
  },
  {
    name: "a finished warehouse of a builder that left is taken from the builder's own card",
    bots: ["Ayla", "Theo", "Mo"],
    ops: [...built("Ayla"), ["remove", "Ayla", 1]],
  },
];

for (const { name, bots, setting, ops } of ORDERS) {
  test(name, async () => {
    const states: string[] = [];
    const wrongs = await play(bots, ops, { ...(setting && { setting }), trace: (state) => states.push(state) });
    assert.deepEqual(wrongs, [], states.join("\n"));
  });
}
