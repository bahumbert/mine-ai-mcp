import assert from "node:assert/strict";
import test, { mock } from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { arenaFrame } from "../../arena/frame.ts";
import { setupCommands, ARENA } from "../setup-commands.ts";
import { listenersAddedSince } from "../../../../src/test-support/fake-bot/index.ts";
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
    await assert.rejects(harness.clock.settle(check.run(subject), 1000), { message: "setup command failed" });
    assert.deepEqual(sent.slice(1), [
      "/fill 994 -61 1994 1006 -61 2006 stone", "/fill 994 -60 1994 1006 -55 2006 air",
      "/kill @e[type=falling_block,x=994,y=-60,z=1994,dx=12,dy=5,dz=12]",
      "/kill @e[type=item,x=994,y=-60,z=1994,dx=12,dy=5,dz=12]",
    ]);
    for (const event of ["death", "end", "entitySpawn", "messagestr"]) assert.equal(added(event), 0, event);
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
      return asked.map((_, i) => ({ present: !(fault === "setblock refused" && i === 2), raw: 1 }));
    },
    send(command) {
      commands.push(command);
      if (fault === "cleanup throws" && command.startsWith("fill ")) throw new Error("cleanup failed");
    },
  };
  return { harness, subject, reader, commands, batches: () => batches };
}

test("the whole sweep settles and releases each batch on success, bot loss, read failure, stall and throwing cleanup", async () => {
  const rows = [
    { fault: "none", failure: null },
    { fault: "death in setup", failure: /bot died/u },
    { fault: "death in observation", failure: /bot died/u },
    { fault: "end in second batch", failure: /bot ended/u },
    { fault: "read fails", failure: /read failed/u },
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
    const maxBatchTicks = 4 * FALL_WAIT_TICKS;
    const result = harness.clock.settle(measureFallingSlice(subject, 0, reader), maxBatchTicks / ticksPerSecond * 1000 + 3 * ANSWER_WALL_MS);
    if (row.failure) await assert.rejects(result, (error: Error) => {
      assert.match(error.message, row.failure!, `${row.fault} at ${ticksPerSecond} tps`);
      assert.equal(error.message.includes("MEASURED "), false, "invalid slices emit no partial measurement");
      return true;
    });
    else {
      const part = await result;
      assert.equal(part.covered.length, 181);
      assert.deepEqual(part.falling, [], "synthetic receipts make no claim that a block fell");
      assert.ok(harness.server.gameTime >= batches() * FALL_WAIT_TICKS);
    }
    assert.equal(commands.filter((command) => command.startsWith("fill ") && command.endsWith(" stone")).length, batches(), row.fault);
    assert.equal(commands.length, batches() * 4, "all cleanup commands attempted once, including after one throws");
    for (const event of ["death", "end", "entitySpawn", "messagestr"]) assert.equal(added(event), 0, `${row.fault}: ${event}`);
    const before = commands.length;
    await harness.clock.advance(3 * ANSWER_WALL_MS);
    assert.equal(commands.length, before, "no late batch, cleanup, or measurement");
  }
});
