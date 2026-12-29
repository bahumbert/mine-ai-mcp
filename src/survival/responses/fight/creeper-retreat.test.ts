import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../../test-support/fake-bot/index.js";
import { retreatFromCreepers } from "./creeper-retreat.js";
import { CreeperClearance } from "../../perception/combat/creepers.js";

test("an escape with no physical progress expires without claiming clearance", async () => {
  const { bot, clock } = createFakeBot({ position: new Vec3(0, 64, 0), entities: { 7: { name: "creeper", position: new Vec3(3, 64, 0) } } });
  const controls = new Map<string, boolean>();
  const setControlState = bot.setControlState.bind(bot);
  bot.setControlState = (control, value) => { controls.set(control, value); setControlState(control, value); };
  let ticks = 0;
  bot.on("physicsTick", () => { ticks++; });
  const clearance = new CreeperClearance(bot);
  const outcome = retreatFromCreepers(bot, new AbortController().signal, () => false, { clearance, tick: () => ticks, dead: new Set() });
  // 90 ticks of no progress: 4.5 s of clock.
  await clock.advance(5_000);
  assert.equal(await outcome, "expired");
  assert.equal(clearance.pending, true);
  assert.equal(controls.get("forward"), false);
  assert.equal(controls.get("sprint"), false);
  const abort = new AbortController();
  const retreat = retreatFromCreepers(bot, abort.signal, () => false);
  await Promise.resolve();
  abort.abort(new Error("stop without another physics tick"));
  await assert.rejects(retreat, /stop without another physics tick/);
  assert.equal(controls.get("forward"), false);
});

/** Stone at feet height westward from the bot, open above: a one-block step on the escape side of a creeper to the east. */
function stepWest(): Record<string, string> {
  const cells: Record<string, string> = {};
  for (let x = -1; x >= -8; x--) cells[`${x},64,0`] = "stone";
  return cells;
}

/** Two-high stone on the eight cells around the bot: every heading is walled. */
function wallRing(): Record<string, string> {
  const cells: Record<string, string> = {};
  for (const x of [-1, 0, 1]) for (const z of [-1, 0, 1]) {
    if (x === 0 && z === 0) continue;
    cells[`${x},64,${z}`] = "stone";
    cells[`${x},65,${z}`] = "stone";
  }
  return cells;
}

const EAST_CREEPER = { 7: { name: "creeper", position: new Vec3(3.5, 64, 0.5) } };
const BOT_AT = new Vec3(0.5, 64, 0.5);

/** Every setControlState call in order, so the last value of a control is the one left held. */
function recordControls(bot: ReturnType<typeof createFakeBot>["bot"]): [string, boolean][] {
  const history: [string, boolean][] = [];
  const setControlState = bot.setControlState.bind(bot);
  bot.setControlState = (control, value) => { history.push([control, value]); setControlState(control, value); };
  return history;
}

function lastValue(history: readonly [string, boolean][], control: string): boolean | undefined {
  return history.filter(([name]) => name === control).at(-1)?.[1];
}

test("the escape holds jump over a one-block step and releases it when the escape ends", async () => {
  const { bot, clock } = createFakeBot({ cells: stepWest(), position: BOT_AT, entities: EAST_CREEPER });
  const history = recordControls(bot);
  let ticks = 0;
  bot.on("physicsTick", () => { ticks++; });
  const outcome = retreatFromCreepers(bot, new AbortController().signal, () => false, { clearance: new CreeperClearance(bot), tick: () => ticks, dead: new Set() });
  await clock.advance(5_000);
  assert.equal(await outcome, "expired");
  assert.ok(history.some(([control, value]) => control === "jump" && value), "jump held over the step");
  assert.equal(lastValue(history, "jump"), false);
});

test("an abort mid-run releases jump, forward and sprint", async () => {
  const { bot } = createFakeBot({ cells: stepWest(), position: BOT_AT, entities: EAST_CREEPER });
  const history = recordControls(bot);
  const abort = new AbortController();
  const retreat = retreatFromCreepers(bot, abort.signal, () => false);
  await Promise.resolve();
  abort.abort(new Error("abort mid-run"));
  await assert.rejects(retreat, /abort mid-run/);
  assert.ok(history.some(([control, value]) => control === "jump" && value), "jump was held before the abort");
  for (const control of ["jump", "forward", "sprint"]) assert.equal(lastValue(history, control), false, control);
});

test("a death mid-run releases jump, forward and sprint and returns interrupted", async () => {
  const { bot, clock } = createFakeBot({ cells: stepWest(), position: BOT_AT, entities: EAST_CREEPER });
  const history = recordControls(bot);
  let ticks = 0;
  bot.on("physicsTick", () => { ticks++; });
  const outcome = retreatFromCreepers(bot, new AbortController().signal, () => ticks >= 3, { clearance: new CreeperClearance(bot), tick: () => ticks, dead: new Set() });
  await clock.advance(5_000);
  assert.equal(await outcome, "interrupted");
  assert.ok(history.some(([control, value]) => control === "jump" && value), "jump was held before the death");
  for (const control of ["jump", "forward", "sprint"]) assert.equal(lastValue(history, control), false, control);
});

test("a finished escape releases a jump it was holding", async () => {
  const { bot, clock } = createFakeBot({ cells: stepWest(), position: BOT_AT, entities: EAST_CREEPER });
  const history = recordControls(bot);
  let ticks = 0;
  bot.on("physicsTick", () => {
    ticks++;
    // The creeper leaves the clearance after three physics ticks, so the escape finishes while jump is held.
    if (ticks === 3) bot.entities[7]!.position = new Vec3(40.5, 64, 0.5);
  });
  const outcome = retreatFromCreepers(bot, new AbortController().signal, () => false, { clearance: new CreeperClearance(bot), tick: () => ticks, dead: new Set() });
  await clock.advance(5_000);
  assert.equal(await outcome, "finished");
  assert.ok(history.some(([control, value]) => control === "jump" && value), "jump was held before the escape finished");
  assert.equal(lastValue(history, "jump"), false);
});

test("a blocked escape reports its refusal counts once before it returns blocked", async () => {
  const { bot } = createFakeBot({ cells: wallRing(), position: BOT_AT, entities: EAST_CREEPER });
  // The ring hides the creeper from sight, so it is not required by observation alone; a lit fuse is pending first.
  const clearance = new CreeperClearance(bot);
  clearance.require([{ id: 7, position: new Vec3(3.5, 64, 0.5), distance: 3, swelling: true, observed: true }]);
  const reported: { wall: number }[] = [];
  const outcome = await retreatFromCreepers(bot, new AbortController().signal, () => false, {
    clearance, tick: () => 0, dead: new Set(),
    onRefused: (refused) => { reported.push(refused); },
  });
  assert.equal(outcome, "blocked");
  assert.equal(reported.length, 1);
  assert.ok(reported[0]!.wall > 0, "the walls are counted");
});
