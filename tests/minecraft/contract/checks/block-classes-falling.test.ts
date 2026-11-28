import assert from "node:assert/strict";
import test, { mock } from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { arenaFrame } from "../../arena/frame.ts";
import { setupCommands, ARENA } from "../setup-commands.ts";
import { listenersAddedSince } from "../../../../src/test-support/fake-bot/index.ts";
import { serverTickPace } from "../../../../src/world/server-tick-pace.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject } from "../subject.ts";
import { ANSWER_WALL_MS } from "../server-answer.ts";
import { createMeasureReader, type MeasureReader } from "./combat-data-measure.ts";
import { ARENA_COLUMNS, BLOCK_CLASS_FALLING_CHECKS, FALL_WAIT_TICKS, columnOutcome, sliceOf, sweptBlocks, spawnedInColumn, measureFallingSlice } from "./block-classes-falling.ts";

test("the swept registry excludes every air and liquid and keeps registry id order", () => {
  const blocks = sweptBlocks(minecraftData("1.21.4"));
  assert.ok(blocks.length > 0);
  for (const name of ["air", "cave_air", "void_air", "water", "lava", "bubble_column"]) assert.equal(blocks.some((block) => block.name === name), false, name);
  assert.deepEqual(blocks.map(({ id }) => id), blocks.map(({ id }) => id).sort((a, b) => a - b));
});

test("contiguous slices cover each registry block once including uneven and empty tails", () => {
  const blocks = sweptBlocks(minecraftData("1.21.4"));
  const count = BLOCK_CLASS_FALLING_CHECKS.length;
  assert.ok(count > 1);
  assert.deepEqual(Array.from({ length: count }, (_, i) => sliceOf(blocks, i, count)).flat(), blocks);
  assert.deepEqual([0, 1, 2].map((i) => sliceOf([1, 2], i, 3)).flat(), [1, 2]);
});

test("measurement columns stay inside the fixture, clear of the bot, and shift with the lane", () => {
  const cells: Record<string, string> = {};
  assert.equal(ARENA_COLUMNS.length, 48);
  for (const [x, z] of ARENA_COLUMNS) {
    assert.ok(x % 2 === 0);
    assert.ok(z % 2 === 0);
    assert.ok(Math.abs(x) <= ARENA.radius && Math.abs(z) <= ARENA.radius);
    assert.ok(Math.abs(x) + Math.abs(z) > 1);
    for (const y of [-61, -60, -59]) cells[`${x},${y},${z}`] = "stone";
    const zero = arenaFrame({ x: 0, z: 0 }).world([x, -59, z]);
    const lane = arenaFrame({ x: 1000, z: 1000 }).world([x, -59, z]);
    assert.deepEqual(lane, [zero[0] + 1000, zero[1], zero[2] + 1000]);
  }
  assert.doesNotThrow(() => setupCommands({ cells, carried: {}, position: [0.5, -60, 0.5] }));
});

test("a recorded spawn counts as falling even when it breaks; block disappearance alone does not", () => {
  assert.deepEqual(columnOutcome("sand", true, "air", "air"), { falling: true, landed: false, broke: true, stayed: false });
  assert.deepEqual(columnOutcome("sand", false, "air", "air"), { falling: false, landed: false, broke: true, stayed: false });
  assert.deepEqual(columnOutcome("sand", true, "sand", "air"), { falling: true, landed: true, broke: false, stayed: false });
  assert.deepEqual(columnOutcome("stone", false, "air", "stone"), { falling: false, landed: false, broke: false, stayed: true });
  assert.equal(columnOutcome("sand", true, "air", "air", true).broke, false, "a moving entity has not broken yet");
});

test("spawn capture accepts only its two floored cells and entity type, including a negative lane", () => {
  const column = { name: "sample", top: new Vec3(-1006, -59, 994) };
  const cases = [
    { position: [-1005.5, -58.5, 994.5], yes: true },
    { position: [-1005.5, -59.5, 994.5], yes: true },
    { position: [-1006, -59, 994], yes: true },
    { position: [-1006, -60, 994], yes: true },
    { position: [-1005.5, -58, 994.5], yes: false },
    { position: [-1005.5, -60.01, 994.5], yes: false },
    { position: [-1006.01, -59, 994.5], yes: false },
    { position: [-1005, -59, 994.5], yes: false },
    { position: [-1005.5, -59, 993.99], yes: false },
    { position: [-1005.5, -59, 995], yes: false },
    { position: [-5.5, -59, 994.5], yes: false },
    { position: [-1005.5, -59, 994.5], name: "item", yes: false },
  ];
  // These protocol records exercise attribution only; no fake falling physics is introduced.
  for (const row of cases) assert.equal(spawnedInColumn({ name: row.name ?? "falling_block", position: new Vec3(...row.position as [number, number, number]) }, column), row.yes, JSON.stringify(row));
});

test("a setup command failure emits no measurement and cleans its lane exactly once", async () => {
  const check = BLOCK_CLASS_FALLING_CHECKS[0]!;
  const frame = arenaFrame({ x: 1000, z: 2000 });
  const harness = fakeHarnessFor(check.fixture, frame);
  using _clock = harness.clock.install();
  const subject = fakeContractSubject(harness, frame);
  const added = listenersAddedSince(harness.bot);
  const sent: string[] = [];
  const failSetup = mock.method(harness.bot, "chat", (command: string) => {
    sent.push(command);
    if (sent.length === 1) throw new Error("setup command failed");
  });
  try {
    await assert.rejects(harness.clock.settle(check.run(subject), 10_000), { message: "setup command failed" });
    assert.deepEqual(sent.slice(1), [
      "/fill 994 -61 1994 1006 -61 2006 stone", "/fill 994 -60 1994 1006 -55 2006 air",
      "/kill @e[type=falling_block,x=994,y=-60,z=1994,dx=12,dy=5,dz=12]",
      "/kill @e[type=item,x=994,y=-60,z=1994,dx=12,dy=5,dz=12]",
    ]);
    for (const event of SWEEP_EVENTS) assert.equal(added(event), 0, event);
    await harness.clock.advance(20_000);
    assert.equal(sent.length, 5, "no late cleanup or measurement after the former deadlines");
  } finally {
    failSetup.mock.restore();
  }
});

/** Synthetic command receipts isolate sweep control/cleanup. They never mutate blocks or simulate game gravity. */
function sweepTransport(fault: string, ticksPerSecond: number) {
  const frame = arenaFrame({ x: 1000, z: 2000 });
  const harness = fakeHarnessFor(BLOCK_CLASS_FALLING_CHECKS[0]!.fixture, frame, { ticksPerSecond });
  const subject = { ...fakeContractSubject(harness, frame), wait: (ms: number) => harness.clock.sleep(ms) };
  const commands: string[] = [];
  let batches = 0;
  if (fault === "warmup stalls") harness.server.stop();
  if (fault === "stall during warmup") harness.clock.after(100, () => harness.server.stop());
  if (fault === "warmup query fails") subject.serverGameTime = async () => { throw new Error("warmup query failed"); };
  if (fault === "death in warmup") harness.clock.after(100, () => harness.bot.emit("death"));
  if (fault === "end in warmup") harness.clock.after(100, () => harness.bot.emit("end", "warmup disconnect"));
  const reader: MeasureReader = {
    async read(asked) {
      batches += 1;
      if (fault === "read fails") throw new Error("read failed");
      if (fault === "reply missing") return createMeasureReader(subject).read(asked);
      if (fault === "death in setup") harness.bot.emit("death");
      if (fault === "end in second batch" && batches === 2) harness.bot.emit("end", "test disconnect");
      if (fault === "death in observation") harness.clock.after(100, () => harness.bot.emit("death"));
      if (fault === "stopped before query") harness.server.stop();
      if (fault === "stopped during observation") harness.clock.after(100, () => harness.server.stop());
      if (fault === "unloaded observation") harness.world.setCell(subject.world([-6, -59, -6]), "void");
      if (fault === "unresolved entity" && batches === 1) harness.entities.spawn({ name: "falling_block", position: subject.world([-6, -59, -6]) });
      if (["same block", "cross block", "excursion"].includes(fault) && batches === 1) {
        const feet = harness.bot.entity.position.clone();
        harness.bot.entity.position.x += fault === "same block" ? 0.1 : 1;
        harness.bot.emit("move", feet);
        if (fault === "excursion") {
          harness.bot.entity.position.x = feet.x;
          harness.bot.emit("move", feet.offset(1, 0, 0));
        }
      }
      return asked.map((_, i) => ({ present: !(fault === "setblock refused" && i === 2), raw: 1 }));
    },
    send(command) {
      commands.push(command);
      if (fault === "cleanup throws" && command.startsWith("fill ")) throw new Error("cleanup failed");
    },
  };
  return { harness, subject, reader, commands, batches: () => batches };
}

const SWEEP_EVENTS = ["death", "end", "entitySpawn", "messagestr", "time", "blockUpdate", "entityGone", "move"] as const;

test("the whole sweep settles and releases each batch on success, bot loss, read failure, stall and throwing cleanup", async () => {
  const rows = [
    { fault: "none", failure: null },
    { fault: "same block", failure: null },
    { fault: "cross block", failure: /gravity sweep: bot left its measurement block/u },
    { fault: "excursion", failure: /gravity sweep: bot left its measurement block/u },
    { fault: "unresolved entity", failure: /stone.*unresolved falling entity/u },
    { fault: "warmup stalls", failure: /server.*(?:stalled|answer)/u },
    { fault: "stall during warmup", failure: /server.*(?:stalled|answer)/u },
    { fault: "warmup query fails", failure: /warmup query failed/u },
    { fault: "death in warmup", failure: /bot died/u },
    { fault: "end in warmup", failure: /bot ended/u },
    { fault: "death in setup", failure: /bot died/u },
    { fault: "death in observation", failure: /bot died/u },
    { fault: "end in second batch", failure: /bot ended/u },
    { fault: "read fails", failure: /read failed/u },
    { fault: "unloaded observation", failure: /measurement column is unloaded/u },
    { fault: "reply missing", failure: /reply missing/u },
    { fault: "setblock refused", failure: /setblock failed/u },
    { fault: "stopped before query", failure: /server.*(?:stalled|answer)/u },
    { fault: "stopped during observation", failure: /server.*(?:stalled|answer)/u },
    { fault: "cleanup throws", failure: /cleanup failed/u },
  ];
  for (const ticksPerSecond of [20, 10]) for (const row of rows) {
    const { harness, subject, reader, commands, batches } = sweepTransport(row.fault, ticksPerSecond);
    using _clock = harness.clock.install();
    const added = listenersAddedSince(harness.bot);
    const traces: string[] = [];
    const log = mock.method(console, "log", (line: string) => traces.push(line));
    using _log = { [Symbol.dispose]: () => log.mock.restore() };
    const maxBatchTicks = 60 + 4 * FALL_WAIT_TICKS;
    const result = harness.clock.settle((async () => {
      using pace = serverTickPace(harness.bot);
      return await measureFallingSlice(subject, 0, pace, reader);
    })(), maxBatchTicks / ticksPerSecond * 1000 + 3 * ANSWER_WALL_MS);
    if (row.failure) await assert.rejects(result, (error: Error) => {
      assert.match(error.message, row.failure!, `${row.fault} at ${ticksPerSecond} tps`);
      assert.equal(error.message.includes("MEASURED "), false, "invalid slices emit no partial measurement");
      return true;
    });
    else {
      const part = await result;
      assert.equal(part.covered.length, 181);
      assert.deepEqual(part.falling, [], "synthetic receipts make no claim that a block fell");
      assert.deepEqual(part.timing?.fallTicks, []);
      assert.ok(part.timing!.longestStillTicks >= maxBatchTicks);
      assert.ok(harness.server.gameTime >= batches() * FALL_WAIT_TICKS);
    }
    assert.equal(commands.filter((command) => command.startsWith("fill ") && command.endsWith(" stone")).length, batches(), row.fault);
    assert.equal(commands.length, batches() * 4, "all cleanup commands attempted once, including after one throws");
    for (const event of SWEEP_EVENTS) assert.equal(added(event), 0, `${row.fault}: ${event}`);
    const before = commands.length;
    const beforeTraces = traces.length;
    await harness.clock.advance(3 * ANSWER_WALL_MS);
    assert.equal(commands.length, before, "no late batch, cleanup, or measurement");
    assert.equal(traces.length, beforeTraces, "no late timing diagnostic after disposal");
  }
});

/** Injected records test packet attribution only; neither their timing nor their order is game evidence. */
function injectFalls(transport: ReturnType<typeof sweepTransport>, order: string, ticksPerSecond: number, walls: number[]) {
  const { harness, subject } = transport;
  const names = sliceOf(sweptBlocks(harness.bot.registry), 0, BLOCK_CLASS_FALLING_CHECKS.length).slice(0, 2).map(({ name }) => name);
  for (const [i, ticks] of [6, 11].entries()) {
    const top = subject.world([ARENA_COLUMNS[i]![0], -59, ARENA_COLUMNS[i]![1]]);
    const entity = harness.entities.spawn({ name: "falling_block", position: top.offset(0.5, 0, 0.5) });
    const spawnedMs = harness.clock.now();
    const update = () => harness.world.setCell(top.offset(0, -1, 0), i === 0 ? names[i]! : "air");
    const gone = () => harness.entities.remove(entity.id);
    harness.clock.after(ticks / ticksPerSecond * 1000, () => {
      if (i === 1) walls.push(harness.clock.now() - spawnedMs);
      if (order === "update first") { update(); gone(); }
      else { gone(); update(); }
    });
    harness.clock.after(15 / ticksPerSecond * 1000, () => {
      harness.bot.emit("entityGone", entity);
      harness.world.resend(top.offset(0, -1, 0));
    });
  }
  harness.entities.spawn({ name: "falling_block", position: subject.world([100, -59, 100]) });
  harness.entities.spawn({ name: "zombie", position: subject.world([-6, -59, -6]) });
  return names;
}

test("fall timing retains the first terminal packet pair at 6 and 11 ticks in either order at both rates", async () => {
  const walls: number[] = [];
  for (const ticksPerSecond of [20, 10]) for (const order of ["update first", "removal first"]) {
    const transport = sweepTransport("none", ticksPerSecond);
    const { harness, subject, reader } = transport;
    using _clock = harness.clock.install();
    const added = listenersAddedSince(harness.bot);
    const traces: string[] = [];
    const log = mock.method(console, "log", (line: string) => traces.push(line));
    let names: string[] = [];
    const read = reader.read;
    reader.read = async (asked) => {
      if (transport.batches() === 0) names = injectFalls(transport, order, ticksPerSecond, walls);
      return read(asked);
    };
    try {
      using pace = serverTickPace(harness.bot);
      const part = await harness.clock.settle(measureFallingSlice(subject, 0, pace, reader), 40_000);
      assert.ok(part.timing, "missing timing field");
      assert.deepEqual(part.timing.fallTicks.map(({ name }) => name), names);
      for (const [i, ticks] of [6, 11].entries()) assert.ok(Math.abs(part.timing.fallTicks[i]!.ticks - ticks) <= 1, `${order}: expected ${ticks} ticks, got ${part.timing.fallTicks[i]!.ticks}`);
      assert.equal(Math.max(...part.timing.fallTicks.map(({ ticks }) => ticks)), part.timing.fallTicks[1]!.ticks);
      assert.ok(part.timing.longestStillTicks >= 220);
      const events = traces.map((line) => JSON.parse(line.slice("FALL_TRACE ".length)));
      assert.equal(events.filter((event) => event.event === "spawn").length, 2);
      assert.ok(events.every((event) => event.slice === 0 && event.column && Number.isInteger(event.entityId) && Number.isFinite(event.ticks)));
      assert.deepEqual(events.slice(2, 4).map((event) => event.event), order === "update first" ? ["blockUpdate", "entityGone"] : ["entityGone", "blockUpdate"]);
    } finally {
      log.mock.restore();
    }
    for (const event of SWEEP_EVENTS) assert.equal(added(event), 0, event);
  }
  assert.deepEqual(walls, [550, 550, 1100, 1100], "the same game schedule takes twice the fake wall time at 10 tps");
});

test("whole-slice still span includes 60 warmup, four 20-tick setups and observations, and final 20-tick cleanup", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const transport = sweepTransport("none", ticksPerSecond);
    const { harness, subject, reader } = transport;
    using _clock = harness.clock.install();
    using pace = serverTickPace(harness.bot);
    let currentReceipt = true;
    let pending = false;
    subject.serverGameTime = () => {
      if (currentReceipt) { currentReceipt = false; pending = false; return Promise.resolve(harness.server.gameTime); }
      pending = true;
      return new Promise<number>((resolve) => harness.server.answer(() => { pending = false; resolve(harness.server.gameTime); }));
    };
    subject.wait = async (ms) => { await Promise.resolve(); if (pending) await harness.clock.sleep(ms); };
    const read = reader.read;
    reader.read = async (asked) => {
      await harness.clock.sleep(20 / ticksPerSecond * 1000);
      currentReceipt = true;
      return read(asked);
    };
    const send = reader.send;
    reader.send = (command) => { currentReceipt = true; send(command); };
    const query = subject.serverGameTime;
    subject.serverGameTime = async () => {
      if (currentReceipt && transport.batches() === 4 && transport.commands.length === 16) {
        pending = true;
        await harness.clock.sleep(20 / ticksPerSecond * 1000);
      }
      return query();
    };
    const part = await harness.clock.settle(measureFallingSlice(subject, 0, pace, reader), 40_000);
    assert.ok(part.timing, "missing timing field");
    assert.ok(Math.abs(part.timing.longestStillTicks - 320) <= 1, `whole-slice span: expected 320 ticks, got ${part.timing.longestStillTicks}`);
  }
});

test("a measurement borrows an existing pace without disposing its owner's observer", async () => {
  const { harness, subject, reader } = sweepTransport("none", 10);
  using _clock = harness.clock.install();
  const before = listenersAddedSince(harness.bot);
  {
    using owner = serverTickPace(harness.bot);
    const baseline = listenersAddedSince(harness.bot);
    await harness.clock.settle(measureFallingSlice(subject, 0, owner, reader), 40_000);
    for (const event of SWEEP_EVENTS) assert.equal(baseline(event), 0, event);
    const mark = owner.mark();
    await harness.clock.advance(2000);
    assert.equal(owner.creditedSince(mark), 20);
    assert.equal(serverTickPace(harness.bot), owner);
    assert.equal(before("time"), 1);
  }
  assert.equal(before("time"), 0);
});
