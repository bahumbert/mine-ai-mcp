// The creeper escape scene's verdicts and its ledge control, on values: the step escape passes only with a finished
// escape one block up, more than 7 blocks from the creeper's cell and at 20 health; the ledge control passes only blocked.
import assert from "node:assert/strict";
import test from "node:test";
import { arenaFrame } from "../arena/frame.ts";
import { escapeCells, judgeLedgeControl, judgeStepEscape, ledgeFillCommand } from "./creeper-escape-step.ts";

const START = { x: 0, y: -60, z: 0 };
const CREEPER = { x: 3, y: -60, z: 0 };
const escape = (overrides: Partial<Parameters<typeof judgeStepEscape>[0]> = {}) => ({
  outcome: "finished" as const,
  start: START,
  end: { x: -8, y: -59, z: 0 },
  creeper: CREEPER,
  health: 20,
  ...overrides,
});

// Each row: a reading, whether the step escape passes, and the detail it must give when it fails.
type Reading = Parameters<typeof judgeStepEscape>[0];
const STEP_ROWS: readonly { name: string; overrides: Partial<Reading>; passed: boolean; detail?: RegExp }[] = [
  { name: "a finished escape one block up, 11 blocks from the creeper, at 20 health, succeeds", overrides: {}, passed: true },
  { name: "an escape exactly 7 blocks from the creeper's cell fails: the bound is more than 7", overrides: { end: { x: -4, y: -59, z: 0 } }, passed: false, detail: /distance 7/u },
  { name: "an escape 8 blocks from the creeper's cell passes the distance bound", overrides: { end: { x: -5, y: -59, z: 0 } }, passed: true },
  { name: "a blocked escape fails, whatever the position", overrides: { outcome: "blocked" }, passed: false, detail: /outcome blocked/u },
  { name: "an escape that stays on the start level fails: the bot must be one block higher", overrides: { end: { x: -8, y: -60, z: 0 } }, passed: false, detail: /rise 0/u },
  { name: "an escape two blocks higher fails: only the one-block step is the case", overrides: { end: { x: -8, y: -58, z: 0 } }, passed: false, detail: /rise 2/u },
  { name: "an escape at 19 health fails: the blast must not hurt", overrides: { health: 19 }, passed: false, detail: /health 19/u },
];

test("the step escape passes only when finished, one block up, more than 7 blocks from the creeper, at 20 health", () => {
  for (const row of STEP_ROWS) {
    const verdict = judgeStepEscape(escape(row.overrides));
    assert.equal(verdict.passed, row.passed, row.name);
    if (row.detail) assert.match(verdict.detail, row.detail, row.name);
  }
});

test("the ledge control passes only when the escape stays blocked", () => {
  assert.equal(judgeLedgeControl("blocked").passed, true);
  assert.equal(judgeLedgeControl("finished").passed, false);
  assert.equal(judgeLedgeControl("expired").passed, false);
  assert.equal(judgeLedgeControl("interrupted").passed, false);
});

test("the ledge fill lands in the lane's world coordinates, two blocks above the lane floor", () => {
  const frame = arenaFrame({ x: 64, z: 1536 });
  assert.equal(ledgeFillCommand(frame), "fill 40 -59 1528 62 -59 1544 grass_block");
});

test("the start, the creeper spawn and the ledge probe land in the lane's world cells", () => {
  const scenario = { params: { start: [0.5, -60, 0.5], creeper: [3.5, -60, 0.5], observeTicks: 60 } };
  const cells = escapeCells({ arena: arenaFrame({ x: 64, z: 1536 }), scenario } as unknown as Parameters<typeof escapeCells>[0]);
  assert.deepEqual(cells.start, [64.5, -60, 1536.5]);
  assert.deepEqual(cells.creeper, [67.5, -60, 1536.5]);
  assert.deepEqual(cells.probe, [62, -59, 1536]);
  assert.equal(cells.observeTicks, 60);
});
