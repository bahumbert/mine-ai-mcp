// Server waits and acknowledged commands: the neutral helpers every driver and contract subject shares.
import test from "node:test";
import assert from "node:assert/strict";
import { createFakeBot, createFakeClock, listenerCounts } from "../../../src/test-support/fake-bot/index.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";

test("server waits and acknowledged commands retire on answer, abort and stopped clocks", async () => {
  for (const rate of [20, 10]) for (const subject of ["wait", "command"]) for (const end of ["answer", "abort", "stalled"]) {
    const clock = createFakeClock({ mode: "mocked" });
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    using _timers = clock.install();
    const abort = new AbortController();
    const context = { bot: h.bot, signal: abort.signal };
    const age = h.bot.time.age;
    const baseline = h.bot.listenerCount("messagestr");
    let sends = 0;
    h.bot.chat = command => {
      sends++;
      if (end === "answer" && command.startsWith("/tellraw")) {
        const message = JSON.parse(command.slice("/tellraw @s ".length));
        const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
        h.server.answer(() => h.bot.emit("messagestr", `${message[0].text}1`, "system", new ChatMessage("reply")));
      }
    };
    const pending = (subject === "wait" ? waitServerTicksOrStall(context, 20) : acknowledgedCommand(context, ["kill @e[tag=driver_Actor]"]))
      .then(value => ({ value }), error => ({ error }));
    if (end === "abort") abort.abort(new Error("trial cancelled"));
    if (end === "stalled") h.server.stop();
    const result = await clock.settle(pending, 31_000, 1000);
    if (end === "answer") assert.equal("value" in result && result.value, subject === "wait" ? "moved" : true);
    else assert.match(String("error" in result && result.error), end === "abort" ? /trial cancelled/ : /stalled/);
    if (subject === "wait" && end === "answer") assert.equal(h.bot.time.age, age + 20);
    if (end === "stalled") assert.equal(h.bot.time.age, age);
    assert.equal(h.bot.listenerCount("messagestr"), baseline);
    const before = sends;
    const timers = clock.pendingGlobalTimers();
    await clock.advance(61_000, 1000);
    assert.equal(sends, before);
    assert.equal(clock.pendingGlobalTimers(), timers);
  }
});

/** A `wait` that counts its calls and moves the mocked clock: the proof a context's `wait` is the one the sender sleeps on. */
function countingWait(clock: ReturnType<typeof createFakeClock>) {
  const state = { calls: 0 };
  return { state, wait: (ms: number) => { state.calls++; return clock.advance(ms); } };
}

test("a context with now and wait drives the clock: a wait and an acknowledged command answer and retire", async () => {
  for (const rate of [20, 10]) for (const subject of ["wait", "command"]) {
    const clock = createFakeClock({ mode: "mocked" });
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    using _timers = clock.install();
    const { state, wait } = countingWait(clock);
    const age = h.bot.time.age;
    const listeners = listenerCounts(h.bot);
    h.bot.chat = command => {
      if (!command.startsWith("/tellraw")) return;
      const message = JSON.parse(command.slice("/tellraw @s ".length));
      const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
      h.server.answer(() => h.bot.emit("messagestr", `${message[0].text}1`, "system", new ChatMessage("reply")));
    };
    const context = { bot: h.bot, now: clock.now, wait };
    const pending: Promise<string | boolean> = subject === "wait" ? waitServerTicksOrStall(context, 20) : acknowledgedCommand(context, ["kill @e[tag=driver_Actor]"]);
    await clock.advance(0);
    assert.ok(state.calls > 0, `the ${subject} slept on the passed wait (${rate} tps)`);
    assert.equal(await clock.settle(pending, 31_000, 1000), subject === "wait" ? "moved" : true);
    if (subject === "wait") assert.equal(h.bot.time.age, age + 20);
    assert.deepEqual(listenerCounts(h.bot), listeners);
    const timers = clock.pendingGlobalTimers();
    const calls = state.calls;
    await clock.advance(61_000, 1000);
    assert.equal(clock.pendingGlobalTimers(), timers);
    assert.equal(state.calls, calls, "no wait is left running after the end");
  }
});

test("a stopped server ends a driven wait on the passed clock", async () => {
  for (const rate of [20, 10]) {
    const clock = createFakeClock({ mode: "mocked" });
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    const { state, wait } = countingWait(clock);
    const age = h.bot.time.age;
    h.server.stop();
    const listeners = listenerCounts(h.bot);
    const start = clock.now();
    const pending = waitServerTicksOrStall({ bot: h.bot, now: clock.now, wait }, 20).then(value => ({ value }), error => ({ error }));
    await clock.advance(0);
    assert.ok(state.calls > 0, `the sender slept on the passed wait (${rate} tps)`);
    const result = await clock.settle(pending, 31_000, 1000);
    assert.match(String("error" in result && result.error), /server clock stalled/);
    assert.ok(clock.now() - start >= 30_000, "ended on the passed clock, not the real one");
    assert.equal(h.bot.time.age, age);
    assert.deepEqual(listenerCounts(h.bot), listeners);
    const calls = state.calls;
    await clock.advance(61_000, 1000);
    assert.equal(state.calls, calls, "no wait is left running after the end");
  }
});
