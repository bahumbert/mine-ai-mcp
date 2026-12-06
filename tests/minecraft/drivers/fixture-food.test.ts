// check-reads: tests/minecraft/p426*/scenarios/combat/*.yaml
// The driver-owned hunger drain of the P4-26 no-food scenes, and the scenes that declare it.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { run } from "./hurt-no-food.ts";
import { drainFood } from "./fixture-food.ts";
import { trialParams } from "./hurt-no-food-judge.ts";

// Stopgap until the fake runs status effects: the chat stand-in plays `effect give ... hunger infinite 255` as the real
// server did in the traced trials (about one food point per 3 server ticks until the effect is cleared).
const TICKS_PER_FOOD = 3;
/** `ignores` never starts the effect, `keeps` never clears it. */
function hungerServer(rate: number, food: number, mode: "answers" | "ignores" | "keeps" = "answers") {
  const clock = createFakeClock({ mode: "mocked" });
  const h = createFakeBot({ clock, health: 6, food, server: { ticksPerSecond: rate } });
  const commands: string[] = [];
  let draining = false, ticks = 0;
  h.bot.chat = command => {
    commands.push(command);
    if (command.startsWith("/effect give @s minecraft:hunger") && mode !== "ignores") h.server.answer(() => { draining = true; });
    if (command.startsWith("/effect clear @s minecraft:hunger") && mode !== "keeps") h.server.answer(() => { draining = false; });
    if (command.startsWith("/tellraw @s ")) {
      const message = JSON.parse(command.slice("/tellraw @s ".length));
      const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
      // The only query asked here is "the effect is gone".
      h.server.answer(() => h.bot.emit("messagestr", `${message[0].text}${draining ? 0 : 1}`, "system", new ChatMessage("reply")));
    }
  };
  h.server.onTick(() => { if (draining && h.bot.food > 0 && ++ticks % TICKS_PER_FOOD === 0) h.combat.setHealth(6, h.bot.food - 1); });
  const clears = () => commands.filter(command => command.startsWith("/effect clear")).length;
  return { ...h, clock, commands, clears, draining: () => draining };
}

for (const rate of [20, 10]) {
  // A scene's still-goal bound can be 100 game ticks (evade-knocked-zombie): the drain says it is alive within it.
  test(`a long drain at ${rate} tps reports progress and releases hunger once, at the declared food`, async () => {
    const h = hungerServer(rate, 20);
    using _timers = h.clock.install();
    const added = listenersAddedSince(h.bot);
    const marks = [h.server.gameTime];
    // 300 ticks before the first food point: about twice the longest measured drain, still inside the bound.
    const chat = h.bot.chat;
    h.bot.chat = command => { if (command.startsWith("/effect give")) h.clock.after(300_000 / rate, () => chat(command)); else chat(command); };
    await h.clock.settle(drainFood({ bot: h.bot, progress: () => marks.push(h.server.gameTime) }, 4), 60_000, 50);
    marks.push(h.server.gameTime);
    const gaps = marks.slice(1).map((tick, i) => tick - marks[i]!);
    assert.ok(Math.max(...gaps) <= 40, `gaps ${gaps}`);
    assert.deepEqual([h.draining(), h.bot.food, h.clears(), added("health"), added("messagestr")], [false, 4, 1, 0, 0]);
    const settled = [h.bot.food, h.commands.length];
    await h.clock.advance(60_000, 1000);
    assert.deepEqual([h.bot.food, h.commands.length], settled);
  });

  test(`each failed exit of a drain at ${rate} tps releases hunger once and leaves nothing`, async () => {
    for (const [end, expected] of [["abort", /trial cancelled/], ["stalled", /server clock stalled/],
      ["ignores", /hunger did not drain to 4/], ["keeps", /hunger release unconfirmed/], ["throws", /chat closed/]] as const) {
      const h = hungerServer(rate, 20, end === "ignores" || end === "keeps" ? end : "answers");
      using _timers = h.clock.install();
      const abort = new AbortController();
      const added = listenersAddedSince(h.bot);
      const chat = h.bot.chat;
      if (end === "throws") h.bot.chat = command => { chat(command); if (command.startsWith("/effect clear")) throw new Error("chat closed"); };
      h.clock.after(2000, () => { if (end === "abort" || end === "throws") abort.abort(new Error("trial cancelled")); if (end === "stalled") h.server.stop(); });
      await assert.rejects(h.clock.settle(drainFood({ bot: h.bot, signal: abort.signal }, 4), 120_000, 50), expected, end);
      assert.deepEqual([h.clears(), added("health"), added("messagestr")], [1, 0, 0], end);
      const sent = h.commands.length;
      await h.clock.advance(60_000, 1000);
      assert.equal(h.commands.length, sent, end);
    }
  });
}

test("a body already at or below the declared food is left alone", async () => {
  const h = hungerServer(20, 4);
  await drainFood({ bot: h.bot }, 4);
  assert.deepEqual(h.commands, []);
});

test("a declared drain target is a food from 1 through 4", () => {
  const schema = trialParams(arenaFrame({ x: 0, z: 0 }));
  const params = { mode: "arm", hide_policy: "never", mobs: [{ type: "zombie", at: [2, -60, 0] }], target: [48, -60, 0],
    next_target: [8, -60, 8], successor_ticks: 680 };
  for (const [drain_food, accepted] of [[0, false], [1, true], [4, true], [5, false], [1.5, false]] as const)
    assert.equal(schema.safeParse({ ...params, drain_food }).success, accepted, String(drain_food));
});

test("a trial declaring a drain drains a full body before its precondition", async () => {
  const h = hungerServer(20, 20);
  using _timers = h.clock.install();
  const params = { mode: "arm", hide_policy: "never", mobs: [{ type: "zombie", at: [2, -60, 0] }], target: [48, -60, 0],
    next_target: [8, -60, 8], successor_ticks: 680, drain_food: 4 };
  const scenario = scenarioDefinitionSchema.parse({ params, players: [{ name: "Actor" }], goal: { kind: "completion", who: "Actor" } });
  const context = scenarioTestContext({ bot: h.bot, scenario, call: async () => { throw new Error("trial started"); } });
  await assert.rejects(h.clock.settle(run(context), 60_000, 50), /trial started/);
});

// Mine Labs' declared food is polled from the harness and accepts any value at or below it, zero included.
test("every scene of this driver drains in the driver and declares no harness food", async () => {
  let scenes = 0;
  for (const folder of ["../p426/scenarios/combat/", "../p426-reach/scenarios/combat/"]) {
    const directory = new URL(folder, import.meta.url);
    for (const file of readdirSync(directory).filter(name => name.endsWith(".yaml"))) {
      const scenario = await loadScenario(new URL(file, directory).pathname);
      assert.deepEqual([scenario.players[0]!.food, (scenario.params as { drain_food?: number }).drain_food], [undefined, 4], file);
      scenes++;
    }
  }
  assert.equal(scenes, 8);
});
