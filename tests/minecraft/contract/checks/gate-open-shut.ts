// Measure fence-gate updates and uses that do not have a known outcome yet.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import { waitForServerPaced } from "../../../../src/world/server-paced.ts";
import type { ContractCheck } from "../checks.ts";
import { ANSWER_WALL_MS, serverQuiet } from "../server-answer.ts";
import { holdsWhileMoving, settleWithin, type ContractSubject } from "../subject.ts";
import { recordCells } from "./bed-scene.ts";
import { markTimed, readingWindow, type TimedMark } from "./late-reading-window.ts";
import { logPackets } from "./packet-log.ts";
import { markNow, tickOf, type Mark } from "./server-tick-marks.ts";

const GATE = [2, -60, 0] as const;
const NEAR = [0.5, -60, 0.5] as const;
const FAR = [-5.5, -60, 0.5] as const;
const CLOSED_GATE = { name: "oak_fence_gate", properties: { facing: "north", open: false } } as const;
type Update = { open: unknown; age: number; mark: TimedMark };
type Send = { phase: string; age: number; mark: Mark; cow?: { x: number; y: number; z: number; width: number; height: number } };

function overlapsGate(subject: ContractSubject, cow: Entity): boolean {
  const cell = subject.world(GATE);
  const { x, y, z } = cow.position;
  return x + cow.width / 2 > cell.x && x - cow.width / 2 < cell.x + 1 &&
    z + cow.width / 2 > cell.z && z - cow.width / 2 < cell.z + 1 &&
    y + cow.height > cell.y && y < cell.y + 1.5;
}

function observeGate(subject: ContractSubject) {
  const { bot } = subject;
  const cell = subject.world(GATE);
  const packets = logPackets(subject, ["update_time"]);
  const updates: Update[] = [];
  const sends: Send[] = [];
  let phase = "setup";
  let occupiedCow: Entity | undefined;
  let atSend: (() => void) | undefined;
  const marker = (name: string, packet: Record<string, unknown> = {}) =>
    packets.packets.push({ atMs: packets.sinceStartMs(), name, packet: { phase, ...packet } });
  const atGate = (location: { x: number; y: number; z: number }) =>
    location.x === cell.x && location.y === cell.y && location.z === cell.z;
  const onBlockChange = (packet: { location: { x: number; y: number; z: number }; type: unknown }) => {
    if (atGate(packet.location)) marker("block_change", { location: packet.location, state: packet.type, age: bot.time.age });
  };
  const onMulti = (packet: Parameters<typeof recordCells>[0]) => {
    const cells = recordCells(packet).filter(({ location }) => atGate(location));
    if (cells.length) marker("multi_block_change", { cells, age: bot.time.age });
  };
  const onUpdate = (_before: unknown, after: { getProperties(): { open?: unknown } } | null) => {
    const open = after?.getProperties().open;
    updates.push({ open, age: bot.time.age, mark: markTimed(subject) });
    marker("blockUpdate", { open, age: bot.time.age });
  };
  const event = `blockUpdate:${cell}` as "blockUpdate:(x, y, z)";
  const write = bot._client.write;
  bot.on(event, onUpdate);
  bot._client.prependListener("block_change", onBlockChange);
  bot._client.prependListener("multi_block_change", onMulti);
  bot._client.write = (...args: Parameters<typeof write>) => {
    const location = args[1]?.location;
    if (args[0] === "block_place" && location?.x === cell.x && location.y === cell.y && location.z === cell.z) {
      let cow: Send["cow"];
      if (occupiedCow) {
        assert.equal(bot.entities[occupiedCow.id], occupiedCow, "the doorway cow disappeared before the use");
        assert.ok(overlapsGate(subject, occupiedCow), "the cow did not overlap the doorway at the use");
        cow = { ...occupiedCow.position, width: occupiedCow.width, height: occupiedCow.height };
      }
      const mark = markNow(subject);
      sends.push({ phase, age: bot.time.age, mark, ...(cow && { cow }) });
      marker("send", { age: bot.time.age, ...(cow && { cow }) });
      atSend?.();
    }
    return write.apply(bot._client, args);
  };
  return {
    updates, sends, packets: packets.packets,
    phase(name: string) { phase = name; marker("case"); },
    occupied(cow: Entity | undefined) { occupiedCow = cow; },
    onSend(listener: (() => void) | undefined) { atSend = listener; },
    trace: () => packets.packets,
    stop() {
      bot._client.write = write;
      bot.off(event, onUpdate);
      bot._client.off("block_change", onBlockChange);
      bot._client.off("multi_block_change", onMulti);
      packets.stop();
    },
  };
}
type Observer = ReturnType<typeof observeGate>;

/** Mineflayer's use waits for a look; an expired look must not send after the check has returned. */
async function activateGate<T>(subject: ContractSubject, activate: () => Promise<T>, what: string): Promise<void> {
  const { bot } = subject;
  const look = bot.lookAt;
  let expired = false;
  bot.lookAt = async (...args: Parameters<typeof look>) => {
    await look.apply(bot, args);
    if (expired) throw new Error(`${what}: client look expired`);
  };
  try {
    const result = await settleWithin(subject, activate(), ANSWER_WALL_MS);
    assert.ok(result !== null && result.error === undefined, `${what}: ${result?.error?.message ?? "client look stalled"}`);
  } finally {
    expired = true;
    bot.lookAt = look;
  }
}

async function useGate(subject: ContractSubject, observer: Observer): Promise<void> {
  const gate = subject.bot.blockAt(subject.world(GATE));
  assert.ok(gate, "gate is not loaded");
  const before = observer.sends.length;
  await activateGate(subject, () => subject.bot.activateBlock(gate), "activateBlock did not send");
  assert.equal(observer.sends.length, before + 1, "gate use did not send exactly one target packet");
}

/** Start the server-paced deadline at the target write, and retain the uncertainty of the two server queries. */
async function toggle(subject: ContractSubject, observer: Observer, phase: string, expected: boolean) {
  observer.phase(phase);
  const count = observer.updates.length;
  const sendCount = observer.sends.length;
  const controller = new AbortController();
  let pending: ReturnType<typeof waitForServerPaced> | undefined;
  let settled = false;
  observer.onSend(() => {
    pending = waitForServerPaced(subject.bot, 40, {
      until: () => observer.updates.slice(count).some((update) => update.open === expected),
      signal: controller.signal, wallMs: Number.POSITIVE_INFINITY, stoppedMs: ANSWER_WALL_MS,
    });
    void pending.then(() => { settled = true; }, () => { settled = true; });
  });
  try {
    await useGate(subject, observer);
    assert.ok(pending, "gate deadline was not started by the target write");
    assert.ok(await holdsWhileMoving(subject, () => settled, () => subject.bot.time.age, ANSWER_WALL_MS), "gate answer: server clock stalled");
    const ended = await pending;
    assert.notEqual(ended, "stalled", "gate answer: server clock stalled");
    assert.equal(ended, "until", `gate did not update to open=${expected} within the observed tick window`);
    const update = observer.updates.slice(count).find((reading) => reading.open === expected);
    const send = observer.sends[sendCount];
    assert.ok(update && send, "gate update or send disappeared");
    const ticks = (await tickOf(subject, update.mark)) - (await tickOf(subject, send.mark));
    const roundTripMs = await update.mark.roundTripMs;
    const window = readingWindow(40, roundTripMs);
    assert.ok(ticks >= 0, `gate update open=${expected}: reversed server tick readings (${ticks})`);
    assert.ok(ticks <= 40, `cannot prove gate update open=${expected} within 40 ticks: ${ticks} ticks read, ` +
      `${ticks <= window.max ? `possibly late query (up to ${window.lateTicks} ticks)` : "late even with query allowance"}`);
    assert.equal(await subject.blockIs(subject.world(GATE), "oak_fence_gate", { open: expected }), true, `gate postcondition open=${expected}`);
    const afterUpdate = observer.packets.length;
    await serverQuiet(subject, `${phase}: next age packet`);
    assert.ok(observer.packets.slice(afterUpdate).some((entry) => entry.name === "update_time"), `${phase}: no raw age packet after the update`);
    return { ticks, roundTripMs, window };
  } finally {
    observer.onSend(undefined);
    controller.abort();
    if (pending && !settled) await pending.catch(() => undefined);
  }
}

async function reachExperiment(subject: ContractSubject, observer: Observer) {
  observer.phase("far-use");
  {
    using _fixed = subject.holdBodyStill();
    await subject.teleportFeet(subject.world(FAR));
    await useGate(subject, observer);
    await serverQuiet(subject, "the out-of-reach gate use");
    assert.equal(await subject.blockIs(subject.world(GATE), "oak_fence_gate", { open: false }), true, "out-of-reach use changed the gate");
  }
  {
    using _fixed = subject.holdBodyStill();
    await subject.teleportFeet(subject.world(NEAR));
  }
  return toggle(subject, observer, "reachable-after-far", true);
}

async function occupiedExperiment(subject: ContractSubject, observer: Observer) {
  const cell = subject.world(GATE);
  const cow = await subject.summonMob("cow", cell.offset(0.5, 0, 0.5), "{NoAI:1b}");
  try {
    observer.phase("occupied-use");
    assert.equal(await subject.blockIs(cell, "oak_fence_gate", { open: true }), true, "gate was not open before occupied use");
    observer.occupied(cow);
    await useGate(subject, observer);
    observer.occupied(undefined);
    await serverQuiet(subject, "the occupied doorway use");
    const open = await subject.blockIs(cell, "oak_fence_gate", { open: true });
    const closed = await subject.blockIs(cell, "oak_fence_gate", { open: false });
    assert.ok(open || closed, "gate disappeared during occupied use");
    return { open, closed };
  } finally {
    observer.occupied(undefined);
    await subject.removeMob(cow);
  }
}

async function pairExperiment(subject: ContractSubject, observer: Observer) {
  const { bot } = subject;
  const cell = subject.world(GATE);
  observer.phase("pair-reset");
  await subject.setBlock(cell, CLOSED_GATE);
  await serverQuiet(subject, "the gate reset before consecutive uses");
  assert.equal(await subject.blockIs(cell, "oak_fence_gate", { open: false }), true, "gate reset did not close it");
  const gate = bot.blockAt(cell);
  assert.ok(gate && gate.getProperties().open === false, "client did not receive the gate reset");
  observer.phase("pair-use");
  const sends = observer.sends.length;
  const updates = observer.updates.length;
  let updatesBeforeSecondSend = -1;
  observer.onSend(() => {
    if (observer.sends.length === sends + 2) updatesBeforeSecondSend = observer.updates.length - updates;
  });
  try {
    await activateGate(subject, () => Promise.all([bot.activateBlock(gate), bot.activateBlock(gate)]), "consecutive gate uses did not send");
  } finally {
    observer.onSend(undefined);
  }
  assert.equal(observer.sends.length - sends, 2, "both gate uses must send a target packet");
  assert.equal(updatesBeforeSecondSend, 0, "the first answer arrived before both uses were sent");
  await serverQuiet(subject, "the two consecutive uses");
  const finalOpen = await subject.blockIs(cell, "oak_fence_gate", { open: true });
  const finalClosed = await subject.blockIs(cell, "oak_fence_gate", { open: false });
  assert.ok(finalOpen || finalClosed, "gate disappeared after consecutive uses");
  const next = await toggle(subject, observer, "after-pair", !finalOpen);
  return { updatesBeforeSecondSend, finalOpen, finalClosed, next };
}

export const gateOpenShut: ContractCheck = {
  name: "gate-open-shut",
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  waitsForFake: "a4 installs the measured gate fake and raw age packets",
  fixture: { cells: { "2,-60,0": CLOSED_GATE }, carried: {}, position: NEAR },
  async run(subject) {
    const observer = observeGate(subject);
    try {
      const open = await toggle(subject, observer, "open", true);
      const shut = await toggle(subject, observer, "shut", false);
      const reachable = await reachExperiment(subject, observer);
      const occupied = await occupiedExperiment(subject, observer);
      const pair = await pairExperiment(subject, observer);
      const sends = await Promise.all(observer.sends.map(async ({ mark, ...send }) => ({ ...send, tick: await tickOf(subject, mark) })));
      const updates = await Promise.all(observer.updates.map(async ({ mark, ...update }) => ({ ...update, tick: await tickOf(subject, mark) })));
      return JSON.stringify({ open, shut, reachable, occupied, pair, sends, updates, trace: observer.trace(),
        sameStateRequests: "unverified: a5 desired-state layer must prove no use is sent" });
    } finally {
      observer.stop();
    }
  },
};
