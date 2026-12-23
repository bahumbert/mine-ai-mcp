// One bounded open of a window: it gives up after 40 server ticks, and a window answered later is closed by its watch.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { createFakeClock } from "../test-support/fake-bot/fake-clock.js";
import { listenersAddedSince } from "../test-support/fake-bot/listener-counts.js";
import { AGE_PACKET_TICKS, serverPacedWallMs } from "../world/world-age.js";
import { openWindow, WINDOW_OPEN_TICKS } from "./open-window.js";

const BOT_AT = new Vec3(-2.5, 64, 0.5);
const CHEST = new Vec3(0, 64, 0);
const OTHER_CHEST = new Vec3(0, 64, 2);
const NO_WINDOW = `no window within ${WINDOW_OPEN_TICKS} server ticks`;
/** A chest under a solid block: the game does not open it (contract check `window-open-ticks`, 20 and 10 tps). */
const SOLID_ABOVE = { "0,65,0": "stone" } as const;

/** A fake bot on a mocked clock: the helper's bounds read the globals (`performance.now`, timers), so each test installs it. */
function world(ticksPerSecond: number, cells: Record<string, string> = { "0,64,0": "chest" }) {
  return createFakeBot({
    version: "1.21.4",
    position: BOT_AT,
    cells,
    server: { ticksPerSecond },
    clock: createFakeClock({ mode: "mocked" }),
  });
}

type World = ReturnType<typeof world>;

/** Run the server `ticks` more ticks, from where it stands now. */
async function passTicks(h: World, ticksPerSecond: number, ticks: number): Promise<void> {
  const until = h.server.gameTime + ticks;
  while (h.server.gameTime < until) await h.clock.advance(1_000 / ticksPerSecond);
}

/**
 * Run the server until `done` holds, at most `maxTicks` ticks on; fails when it never does. The paced budgets read world age in
 * packets of `AGE_PACKET_TICKS`, so the state a budget ends is seen only at a packet: a wait for it, never a fixed tick count.
 */
async function untilTicks(h: World, ticksPerSecond: number, done: () => boolean, maxTicks: number): Promise<void> {
  const until = h.server.gameTime + maxTicks;
  while (!done()) {
    if (h.server.gameTime >= until) throw new Error(`the state did not come within ${maxTicks} server ticks`);
    await h.clock.advance(1_000 / ticksPerSecond);
  }
}

/**
 * The fake installs its window plugins, with a permanent `windowOpen` listener of its own, at the first open. A window opened and
 * closed here moves that install out of the counts a test takes after it.
 */
async function primeWindows(h: World): Promise<void> {
  const window = await h.clock.settle(h.bot.openContainer(h.bot.blockAt(OTHER_CHEST)!), 5_000);
  window.close();
}

/** Every window the bot opens, and whether it was closed afterwards (the bot's `windowClose` event for that window). */
function recordWindows(bot: World["bot"]) {
  const windows: { readonly window: object; closed: boolean }[] = [];
  bot.on("windowOpen", (window) => {
    windows.push({ window, closed: false });
  });
  bot.on("windowClose", (closed) => {
    for (const seen of windows) if (seen.window === closed) seen.closed = true;
  });
  return windows;
}

/** The open's outcome as text: the window's type when it opens, else the message it failed with. */
function outcomeOf(open: Promise<{ readonly type: unknown }>): Promise<string> {
  return open.then((window) => String(window.type), (error: Error) => error.message);
}

for (const ticksPerSecond of [20, 10]) {
  test(`a chest that never answers gives up after ${WINDOW_OPEN_TICKS} server ticks at ${ticksPerSecond} tps, and its watch ends with no listener of ours left`, async () => {
    const h = world(ticksPerSecond, { "0,64,0": "chest", ...SOLID_ABOVE, "0,64,2": "chest" });
    using _timers = h.clock.install();
    await primeWindows(h);
    const added = listenersAddedSince(h.bot);
    const startedAt = h.server.gameTime;
    const outcome = await h.clock.settle(
      outcomeOf(openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!))),
      20_000,
      1_000 / ticksPerSecond,
    );
    const gaveUpAt = h.server.gameTime - startedAt;
    assert.equal(outcome, NO_WINDOW);
    // The budget counts from a packet origin, one packet stale at most (world-age.ts `serverTickDeadline`): the give-up lands
    // between the bound and the bound plus two packets (probe: tick 61 at 20 and at 10 tps).
    assert.ok(
      gaveUpAt >= WINDOW_OPEN_TICKS && gaveUpAt <= WINDOW_OPEN_TICKS + 2 * AGE_PACKET_TICKS,
      `gave up after ${gaveUpAt} ticks`,
    );

    // Mineflayer's own once (promise_utils.js:102, 20 s) still holds its listener, and the watch holds one too.
    assert.equal(added("windowOpen"), 2, "the abandoned open's once and the watch");
    await untilTicks(h, ticksPerSecond, () => added("windowOpen") === 1, 2 * (WINDOW_OPEN_TICKS + 2 * AGE_PACKET_TICKS));
    assert.equal(added("windowOpen"), 1, "the watch ended; only Mineflayer's own once is left");
    await h.clock.advance(20_000);
    assert.equal(added("windowOpen"), 0, "no listener left once Mineflayer's own bound ends");
    assert.equal(h.clock.pendingGlobalTimers(), 0, "no timer of the open or of its watch is left");
  });
}

for (const ticksPerSecond of [20, 10]) {
  test(`a cancel at tick 10 ends the open at once with the signal's reason, at ${ticksPerSecond} tps`, async () => {
    const h = world(ticksPerSecond, { "0,64,0": "chest", ...SOLID_ABOVE });
    using _timers = h.clock.install();
    const controller = new AbortController();
    const reason = new Error("the caller stopped the open");
    const startedAt = h.server.gameTime;
    const open = openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!), controller.signal).then(
      () => "opened",
      (error: unknown) => error,
    );
    await passTicks(h, ticksPerSecond, 10);
    controller.abort(reason);
    const outcome = await h.clock.settle(open, 1_000);
    assert.equal(outcome, reason);
    assert.ok(h.server.gameTime - startedAt <= 11, `the cancel ended the open after ${h.server.gameTime - startedAt} ticks`);
  });

  test(`a cancel raised by the window's own event ends the open and closes that window, at ${ticksPerSecond} tps`, async () => {
    const h = world(ticksPerSecond);
    using _timers = h.clock.install();
    const windows = recordWindows(h.bot);
    const controller = new AbortController();
    const reason = new Error("the reflex took the body");
    h.bot.on("windowOpen", () => controller.abort(reason));
    const outcome = await h.clock.settle(
      openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!), controller.signal).then(
        () => "opened",
        (error: unknown) => error,
      ),
      5_000,
    );
    assert.equal(outcome, reason);
    assert.equal(windows.length, 1, "the server answered with a window in the same event");
    assert.equal(windows[0]!.closed, true, "that window is closed, not left open with no caller");
    assert.equal(h.bot.currentWindow, null);
  });

  test(`a window answered after the give-up is closed by the watch, at ${ticksPerSecond} tps`, async () => {
    const h = world(ticksPerSecond);
    using _timers = h.clock.install();
    const windows = recordWindows(h.bot);
    h.server.stop();
    const outcome = await h.clock.settle(outcomeOf(openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!))), 120_000);
    assert.equal(outcome, NO_WINDOW);
    assert.equal(windows.length, 0);
    h.server.resume();
    await h.clock.advance(200);
    assert.equal(windows.length, 1, "the server answered the open after its give-up");
    assert.equal(windows[0]!.closed, true, "the late window is closed");
  });
}

test("a window that comes in time is returned and left open, with no watch", async () => {
  const h = world(20);
  using _timers = h.clock.install();
  const windows = recordWindows(h.bot);
  const window = await h.clock.settle(openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!)), 5_000);
  assert.equal(window.type, "minecraft:generic_9x3");
  await passTicks(h, 20, WINDOW_OPEN_TICKS * 2);
  assert.equal(windows.length, 1);
  assert.equal(windows[0]!.closed, false, "the window in time is not closed by any watch");
});

test("a stopped world clock ends the open by the real-time backstop, not by ticks", async () => {
  const h = world(20);
  using _timers = h.clock.install();
  h.server.stop();
  const startedMs = h.clock.now();
  const startedTicks = h.server.gameTime;
  const outcome = await h.clock.settle(outcomeOf(openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!))), 120_000);
  assert.equal(outcome, NO_WINDOW);
  assert.equal(h.server.gameTime, startedTicks, "the world clock stood still");
  assert.ok(h.clock.now() - startedMs >= serverPacedWallMs(WINDOW_OPEN_TICKS), "the backstop waited the whole bound in real time");
  assert.ok(h.clock.now() - startedMs <= serverPacedWallMs(WINDOW_OPEN_TICKS) + 1_000, "the backstop ended it in real time");
});

for (const ticksPerSecond of [20, 10]) {
  test(`a second open asked during the watch waits for it: the late window is closed, and the second open gets its own, at ${ticksPerSecond} tps`, async () => {
    const h = world(ticksPerSecond);
    using _timers = h.clock.install();
    const windows = recordWindows(h.bot);
    h.server.stop();
    const first = await h.clock.settle(outcomeOf(openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!))), 120_000);
    assert.equal(first, NO_WINDOW);
    const second = openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!));
    h.server.resume();
    const opened = await h.clock.settle(second, 10_000);
    assert.equal(windows.length, 2);
    assert.equal(windows[0]!.closed, true, "the first window, answered during the watch, is closed");
    assert.equal(windows[1]!.closed, false, "the second window stays open");
    assert.equal(opened, windows[1]!.window, "the second open returns its own window");
  });
}

for (const ticksPerSecond of [20, 10]) {
  test(`the next open of another chest returns a window that stays open for its caller after a give-up, at ${ticksPerSecond} tps`, async () => {
    const h = world(ticksPerSecond, { "0,64,0": "chest", ...SOLID_ABOVE, "0,64,2": "chest" });
    using _timers = h.clock.install();
    const first = await h.clock.settle(outcomeOf(openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!))), 20_000, 1_000 / ticksPerSecond);
    assert.equal(first, NO_WINDOW);
    // The abandoned open's once still listens for 20 s: the next window must not be closed under its caller by that open.
    await passTicks(h, ticksPerSecond, WINDOW_OPEN_TICKS + 5);
    const next = await h.clock.settle(openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(OTHER_CHEST)!)), 5_000, 1_000 / ticksPerSecond);
    assert.equal(next.type, "minecraft:generic_9x3");
    assert.equal(h.bot.currentWindow, next, "the window the next open returns is still open");
  });
}

test("a second open during a silent watch sends its block_place only once the watch's bound has passed", async () => {
  const h = world(20);
  using _timers = h.clock.install();
  h.server.stop();
  const first = await h.clock.settle(outcomeOf(openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!))), 120_000);
  assert.equal(first, NO_WINDOW);
  const placed = () => h.server.packets.filter((packet) => packet.name === "block_place").length;
  const before = placed();
  const second = openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!));
  // The watch started at the first give-up, and its bound is a wall-time backstop while the server is stopped.
  await h.clock.advance(serverPacedWallMs(WINDOW_OPEN_TICKS) - 2_000);
  assert.equal(placed(), before, "the second open waits: no block_place while the watch runs");
  await h.clock.advance(4_000);
  assert.equal(placed(), before + 1, "the second open's block_place is sent once the watch has ended");
  h.server.resume();
  const window = await h.clock.settle(second, 10_000);
  assert.equal(window.type, "minecraft:generic_9x3");
});

test("a cancel while an open waits for a silent watch ends the wait with the signal's reason, and that open never starts", async () => {
  const h = world(20);
  using _timers = h.clock.install();
  h.server.stop();
  const first = await h.clock.settle(outcomeOf(openWindow(h.bot, () => h.bot.openContainer(h.bot.blockAt(CHEST)!))), 120_000);
  assert.equal(first, NO_WINDOW);
  const controller = new AbortController();
  const reason = new Error("the caller stopped while the watch ran");
  let started = 0;
  const waiting = openWindow(
    h.bot,
    () => {
      started += 1;
      return h.bot.openContainer(h.bot.blockAt(CHEST)!);
    },
    controller.signal,
  ).then(
    () => "opened",
    (error: unknown) => error,
  );
  await h.clock.advance(1_000);
  controller.abort(reason);
  const outcome = await h.clock.settle(waiting, 1_000);
  assert.equal(outcome, reason);
  assert.equal(started, 0, "the open never started: the cancel ended the wait for the watch");
});

test("an already-aborted signal rejects at once with its reason and starts no open", async () => {
  const h = world(20);
  using _timers = h.clock.install();
  const controller = new AbortController();
  const reason = new Error("aborted before the open");
  controller.abort(reason);
  let started = 0;
  const outcome = await openWindow(
    h.bot,
    () => {
      started += 1;
      return h.bot.openContainer(h.bot.blockAt(CHEST)!);
    },
    controller.signal,
  ).then(
    () => "opened",
    (error: unknown) => error,
  );
  assert.equal(outcome, reason);
  assert.equal(started, 0);
});
