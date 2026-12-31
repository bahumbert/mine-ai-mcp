// Tests the silence watch of a Minecraft connection: 30 s with no packet ends it, a host that slept does not count, and the server's 20 and 10 tps pace keeps it.
import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { test } from "node:test";
import { createFakeBot, createFakeClock, type FakeClock } from "../test-support/fake-bot/index.js";
import { watchSilence } from "./silence-watch.js";

/** The fake bot's client, with the `error` and `end` a test reads back. */
function clientOn(clock: FakeClock) {
  const { bot } = createFakeBot({ clock, loadedColumns: [] });
  return bot._client;
}

function recordEvents(client: EventEmitter): unknown[] {
  const events: unknown[] = [];
  client.on("error", (error: Error) => events.push(["error", error.message]));
  client.on("end", (reason: string) => events.push(["end", reason]));
  return events;
}

function listenerCounts(client: EventEmitter): object {
  return { packet: client.listenerCount("packet"), end: client.listenerCount("end") };
}

const SILENCE_ERROR = ["error", "no data from the server for 30 s"];
const SILENCE_END = ["end", "silence"];

test("29 999 ms without a packet keeps the connection; 30 000 ms ends it with the silence error and the client's end, and leaves no listener or timer", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const client = clientOn(clock);
  const events = recordEvents(client);
  const before = listenerCounts(client);
  using _watch = watchSilence(client);
  client.emit("packet", {}, { name: "update_time" });
  await clock.advance(29_999);
  assert.deepEqual(events, []);
  await clock.advance(1);
  assert.deepEqual(events, [SILENCE_ERROR, SILENCE_END]);
  assert.deepEqual(listenerCounts(client), before);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

// The host-slept rule: a check 4 999 ms after the previous one is not a host that slept, a check 5 000 ms after it is.
const HOST_SLEPT_CASES = [
  {
    title: "a check 4 999 ms after the previous one is not a host that slept: the silence still ends at the check at 27 000 ms",
    jumpMs: 3_999,
    endsAtMs: 27_000,
  },
  {
    title: "a check 5 000 ms after the previous one is a host that slept: the count restarts, so the silence ends at 31 000 ms",
    jumpMs: 4_000,
    endsAtMs: 31_000,
  },
];
for (const { title, jumpMs, endsAtMs } of HOST_SLEPT_CASES) {
  test(title, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const client = clientOn(clock);
    const events = recordEvents(client);
    let hostSlept = 0;
    using _watch = watchSilence(client, { now: () => clock.now() + hostSlept });
    client.emit("packet", {}, { name: "update_time" });
    // The host's reading jumps ahead of the clock: the first check reads 1 000 ms plus the jump after the packet.
    hostSlept = jumpMs;
    await clock.advance(1_000);
    assert.deepEqual(events, []);
    // Nothing ends it before the check 1 000 ms before its end.
    await clock.advance(endsAtMs - 2_000);
    assert.deepEqual(events, []);
    // The check at the end ends it. A renewed count would end it 4 000 ms later (the 4 999 case); the 5 000 case ends at its own count.
    await clock.advance(1_000);
    assert.deepEqual(events, [SILENCE_ERROR, SILENCE_END]);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

// A packet every 1 s (20 tps) or every 2 s (10 tps) for 120 s keeps the connection: the count restarts at each packet.
const PACKET_RATES = [
  { everyMs: 1_000, tps: 20 },
  { everyMs: 2_000, tps: 10 },
];
for (const { everyMs, tps } of PACKET_RATES) {
  test(`a packet every ${everyMs / 1_000} s (${tps} tps) for 120 s keeps the connection; it ends 30 s after the last packet`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const client = clientOn(clock);
    const events = recordEvents(client);
    using _watch = watchSilence(client);
    client.emit("packet", {}, { name: "update_time" });
    const stopPackets = clock.every(() => client.emit("packet", {}, { name: "update_time" }), everyMs);
    await clock.advance(120_000);
    assert.deepEqual(events, []);
    stopPackets();
    await clock.advance(30_000);
    assert.deepEqual(events, [SILENCE_ERROR, SILENCE_END]);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

// Each way the watch stops: the client's own `end` (the socket closed) or the disposal, before or after a packet.
// The listeners and the timer are gone; no silence error comes later.
const STOPS: { title: string; packet: boolean; stop: (client: EventEmitter, watch: Disposable) => void; events: unknown[] }[] = [
  {
    title: "the client's own end after a packet",
    packet: true,
    stop: (client) => client.emit("end", "socketClosed"),
    events: [["end", "socketClosed"]],
  },
  {
    title: "the disposal after a packet",
    packet: true,
    stop: (_client, watch) => watch[Symbol.dispose](),
    events: [],
  },
  {
    title: "the disposal before the first packet",
    packet: false,
    stop: (_client, watch) => watch[Symbol.dispose](),
    events: [],
  },
];
for (const { title, packet, stop, events: expected } of STOPS) {
  test(`${title} stops a watch: no timer and no listener is left, and no silence error comes later`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const client = clientOn(clock);
    const events = recordEvents(client);
    const before = listenerCounts(client);
    const watch = watchSilence(client);
    if (packet) client.emit("packet", {}, { name: "update_time" });
    stop(client, watch);
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.deepEqual(listenerCounts(client), before);
    await clock.advance(31_000);
    assert.deepEqual(events, expected);
  });
}
