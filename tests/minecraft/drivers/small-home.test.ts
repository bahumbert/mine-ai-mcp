// The home scene's night with no server. The health watch (Z2 of the zombie night): a loss is counted when it happens, a loss
// that heals before the end still counts, a rise or a repeat counts nothing, and the listener is gone after `stop`. The night's
// exits: a night that fails part way (the night never comes; the cancel point never shows; the server stops) leaves none of
// its block listeners and no timer, at 20 and 10 tps.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { homeLayout } from "#brain/shelter/home-shelter.ts";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { columnRevision } from "../../../src/world/column-changes.ts";
import { createBedtimeAgent } from "../bedtime/agent.ts";
import { type Night, runNightMode, watchHealthLoss, zombieKeptOut } from "./home-night.ts";
import { homeOf } from "./home-scene.ts";

// The bot stands where `walkOutside` sends it, two blocks north of the door, so its walk ends at once. The room's floor level
// reads as a bed (the night's `/setblock` and `/give` get no answer from the fake) and the bot carries the night's dirt.
const DOOR = { x: 0, y: 64, z: 6 };
const nightExits = [
  { mode: "outside", timeOfDay: 6_000, waits: "the night comes" },
  { mode: "stopped", timeOfDay: 13_000, waits: "the cancel point: first block" },
] as const;
const servers = [
  { name: "at 20 tps", ticksPerSecond: 20, stopped: false, ends: "not reached" },
  { name: "at 10 tps", ticksPerSecond: 10, stopped: false, ends: "not reached" },
  { name: "with the server stopped", ticksPerSecond: 20, stopped: true, ends: "the server clock stalled" },
] as const;
const nightCases = nightExits.flatMap((exit) => servers.map((server) => ({ ...exit, ...server })));

for (const { mode, timeOfDay, waits, name, ticksPerSecond, stopped, ends } of nightCases) test(`a ${mode} night that fails part way ${name} leaves no block listener and no timer`, async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const home = homeOf("small-home-europe", DOOR, "north");
  const layout = homeLayout({ template: home.template, house: { door: DOOR, facing: "north", materials: {} } })!;
  const cells = Object.fromEntries([
    ...layout.room.filter((cell) => cell.y === DOOR.y).map((cell) => [`${cell.x},${cell.y},${cell.z}`, "red_bed"]),
    ...(mode === "outside" ? layout.doorway.map((cell) => [`${cell.x},${cell.y},${cell.z}`, "dirt"]) : []),
  ]);
  const { bot, server } = createFakeBot({ clock, username: "Bedtime", position: { x: 0.5, y: 64, z: 4.5 }, cells, carried: { dirt: 4 }, server: { timeOfDay, ticksPerSecond } });
  bot.setMaxListeners(40);
  const artifacts = mkdtempSync(path.join(tmpdir(), "small-home-night-"));
  t.after(() => rmSync(artifacts, { recursive: true, force: true }));
  const scene = await createBedtimeAgent(bot, artifacts, undefined, {}, { quitBot: false });
  try {
    columnRevision(bot); // the bot's column counter listens for its whole life: it is not the night's
    const added = listenersAddedSince(bot);
    if (stopped) server.stop();
    const night = runNightMode(scene, bot, home, mode, [], new AbortController().signal, () => {});
    await assert.rejects(clock.settle(night, 60_000), new RegExp(`${waits}: ${ends}`));
    assert.equal(added("blockUpdate"), 0, "every block listener of the night is removed");
  } finally {
    await scene.close();
  }
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left after the scene closes");
});

// Only the doorway and the room of the night are read by the zombie check: the rest of the layout is not used here.
const zombieNight: Pick<Night, "doorway" | "room"> = { doorway: [{ x: 0, y: -60, z: 6 }, { x: 0, y: -59, z: 6 }], room: [{ x: 0, y: -60, z: 7 }] };

test("a zombie night's hit that heals before the end fails Z2 and leaves no health listener", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock });
  const added = listenersAddedSince(bot);
  clock.after(2_000, () => {
    bot.health = 14;
    bot.emit("health");
  });
  clock.after(4_000, () => {
    bot.health = 20;
    bot.emit("health");
  });
  await assert.rejects(clock.settle(zombieKeptOut(bot, zombieNight, new AbortController().signal), 60_000), /Z2 the bot lost health 1 time/);
  assert.equal(added("health"), 0, "the health listener is removed when the night ends");
});

test("an aborted zombie night leaves no health listener", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock });
  const added = listenersAddedSince(bot);
  const abort = new AbortController();
  clock.after(500, () => abort.abort());
  await assert.rejects(clock.settle(zombieKeptOut(bot, zombieNight, abort.signal), 60_000));
  assert.equal(added("health"), 0, "the abort removes the health listener too");
});

test("a health loss is counted when its packet arrives", () => {
  const { bot } = createFakeBot();
  const watch = watchHealthLoss(bot);
  bot.health = 17;
  bot.emit("health");
  assert.equal(watch.lost(), 1);
  watch.stop();
});

test("a loss that heals before the end is still counted", () => {
  const { bot } = createFakeBot();
  const watch = watchHealthLoss(bot);
  bot.health = 14;
  bot.emit("health");
  bot.health = 20;
  bot.emit("health");
  assert.equal(watch.lost(), 1, "the dip is a loss although the health is back at 20");
  watch.stop();
});

test("a repeat of the same health and a rise count nothing", () => {
  const { bot } = createFakeBot();
  const watch = watchHealthLoss(bot);
  bot.emit("health");
  assert.equal(watch.lost(), 0, "a packet at the same health is no loss");
  bot.health = 15;
  bot.emit("health");
  bot.emit("health");
  assert.equal(watch.lost(), 1, "one loss, however many packets repeat it");
  bot.health = 18;
  bot.emit("health");
  assert.equal(watch.lost(), 1, "a rise is not a loss");
  watch.stop();
});

test("after stop, no packet is counted", () => {
  const { bot } = createFakeBot();
  const before = bot.listenerCount("health");
  const watch = watchHealthLoss(bot);
  watch.stop();
  assert.equal(bot.listenerCount("health"), before, "the listener is removed");
  bot.health = 5;
  bot.emit("health");
  assert.equal(watch.lost(), 0);
});
