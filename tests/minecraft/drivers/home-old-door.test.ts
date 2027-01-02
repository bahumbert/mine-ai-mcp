// The old home's scene parts with no server: each wait on the server fails by name at 20 tps, at 10 tps and with the server
// stopped, and leaves no listener and no timer; the closed roof is witnessed by the server's block over the door.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { FakeRuntime } from "../../../brain/src/testing.ts";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { createBedtimeAgent } from "../bedtime/agent.ts";
import { carryOneDirt, closeRoofByStep, openRoofOverDoor, witnessClosedRoof } from "./home-old-door.ts";
import { cellText, homeOf } from "./home-scene.ts";

const DOOR = { x: 0, y: 64, z: 6 };
const OVER = { x: DOOR.x, y: DOOR.y + 2, z: DOOR.z };
const servers = [
  { name: "at 20 tps", ticksPerSecond: 20, stopped: false, ends: "moved" },
  { name: "at 10 tps", ticksPerSecond: 10, stopped: false, ends: "moved" },
  { name: "with the server stopped", ticksPerSecond: 20, stopped: true, ends: "stalled" },
] as const;
// The fake answers no `/setblock`, `/clear` or `/give`: each command's wait runs out on what the server would have changed.
const waits: { label: string; carried: Record<string, number>; run: typeof carryOneDirt }[] = [
  { label: "the cell over the door reads air", carried: {}, run: (bot, signal) => openRoofOverDoor(bot, OVER, signal) },
  { label: "the bag holds no full block", carried: { dirt: 2 }, run: carryOneDirt },
  { label: "the bot carries one dirt", carried: {}, run: carryOneDirt },
];
const waitCases = waits.flatMap((wait) => servers.map((server) => ({ ...wait, ...server })));

for (const { label, carried, run, name, ticksPerSecond, stopped, ends } of waitCases) test(`"${label}" that never comes ${name} fails by name and leaves no listener or timer`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock, carried, cells: { [`${OVER.x},${OVER.y},${OVER.z}`]: "dirt" }, server: { ticksPerSecond } });
  const added = listenersAddedSince(bot);
  if (stopped) server.stop();
  await assert.rejects(clock.settle(run(bot, new AbortController().signal), 120_000), new RegExp(`${label}: ${ends}`));
  assert.equal(added("time") + added("physicsTick") + added("blockUpdate"), 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

for (const { name, ticksPerSecond, stopped, ends } of servers) test(`a roof build that never ends ${name} fails by name`, async (t) => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock, username: "Bedtime", server: { ticksPerSecond } });
  const artifacts = mkdtempSync(path.join(tmpdir(), "small-home-old-door-"));
  t.after(() => rmSync(artifacts, { recursive: true, force: true }));
  // The agent is not started: it takes the order and runs no step.
  const scene = await createBedtimeAgent(bot, artifacts, undefined, {}, { quitBot: false });
  try {
    if (stopped) server.stop();
    const closed = closeRoofByStep(scene, bot, homeOf("small-home-europe", DOOR, "north"), new AbortController().signal);
    await assert.rejects(clock.settle(closed, 120_000), new RegExp(`the roof's build ends: ${ends}`));
  } finally {
    await scene.close();
  }
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left after the scene closes");
});

for (const { name, ticksPerSecond, stopped } of servers) test(`the closed roof read ${name}: ${stopped ? "refused, the clock stopped" : "the dirt over the door and the door below it"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond } });
  const runtime = new FakeRuntime();
  runtime.world.set(`${DOOR.x},${DOOR.y},${DOOR.z}`, "birch_door").set(`${OVER.x},${OVER.y},${OVER.z}`, "dirt");
  if (stopped) server.stop();
  const read = clock.settle(witnessClosedRoof(bot, runtime, DOOR, OVER, new AbortController().signal), 120_000);
  if (stopped) await assert.rejects(read, /the server clock stopped before the roof was read/);
  else assert.equal(await read, `F dirt over the door at ${cellText(OVER)}, birch_door at ${cellText(DOOR)}`);
});

for (const { open, says } of [
  { open: OVER, says: /witness F: the cell over the door .* holds air/ },
  { open: DOOR, says: /witness F: the door .* holds air/ },
]) test(`a roof that reads air at ${cellText(open)} is not witnessed as closed`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { bot } = createFakeBot({ clock });
  const runtime = new FakeRuntime();
  runtime.world.set(`${DOOR.x},${DOOR.y},${DOOR.z}`, "birch_door").set(`${OVER.x},${OVER.y},${OVER.z}`, "dirt").set(`${open.x},${open.y},${open.z}`, "air");
  await assert.rejects(clock.settle(witnessClosedRoof(bot, runtime, DOOR, OVER, new AbortController().signal), 120_000), says);
});
