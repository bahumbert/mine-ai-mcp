/**
 * The fake server's answer to a use on a fence gate (`installGateAnswers`), as contract check `gate-open-shut` measured it on the real
 * 1.21.4 server (facts `animal-farm.md` "Pen and gate", 2026-12-14, 6 runs at 20 and 10 tps): the use flips `open` and the block update
 * reaches the client 0 or 1 tick after the use; two uses sent together toggle twice; a use from out of reach changes nothing and sends no update.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { type FakeBotOptions, type FakeHarness, createFakeBot } from "./fake-bot.js";
import { blockUpdateEventOf } from "./fake-world.js";

const GATE = new Vec3(2, -60, 0);
const NEAR = new Vec3(0.5, -60, 0.5);
const FAR = new Vec3(-5.5, -60, 0.5);
const CLOSED_GATE = { name: "oak_fence_gate", properties: { facing: "north", open: false, powered: false, in_wall: false } } as const;
const RATES = [20, 10] as const;
/** Long enough for the look Mineflayer turns before a use (about 11 client ticks) and the server's answer, at 10 tps. */
const USE_MS = 1_000;

function gateYard(options: FakeBotOptions = {}): FakeHarness {
  return createFakeBot({ position: NEAR, cells: { "2,-60,0": CLOSED_GATE, "2,-60,1": "oak_fence" }, ...options });
}

const stateOf = ({ bot }: FakeHarness, cell = GATE) => bot.blockAt(cell)!.getProperties();

/** Use the block at `cell` and let the look and the server's answer pass. */
async function use(h: FakeHarness, cell = GATE): Promise<void> {
  const using = h.bot.activateBlock(h.bot.blockAt(cell)!);
  await h.clock.advance(USE_MS);
  await using;
}

/** The server's tick of each block update the cell sends, and the tick of each use packet written for it. */
function watchCell(h: FakeHarness, cell = GATE) {
  const updatesAt: number[] = [];
  const usesAt: number[] = [];
  h.bot.on(blockUpdateEventOf(cell), () => void updatesAt.push(h.server.gameTime));
  const write = h.bot._client.write;
  h.bot._client.write = (...args: Parameters<typeof write>) => {
    if (args[0] === "block_place") usesAt.push(h.server.gameTime);
    return write.apply(h.bot._client, args);
  };
  return { updatesAt, usesAt };
}

/** Each direction at each rate: the gate turns over, the update comes 0 or 1 tick after the use (measured), the other properties stay (one geometry measured). */
for (const [name, open] of [["a gate opens", true], ["a gate shuts", false]] as const) {
  for (const ticksPerSecond of RATES) {
    test(`${name} at ${ticksPerSecond} tps, 0 or 1 tick after the use, keeping its other properties`, async () => {
      // Facing east, the way the player looks: a gate facing the player's side turns when it opens (contract check `door-hinge-and-use` V6).
      const from = { name: "oak_fence_gate", properties: { facing: "east", open: !open, powered: true, in_wall: true } };
      const h = gateYard({ cells: { "2,-60,0": from }, server: { ticksPerSecond } });
      const heard = watchCell(h);
      await use(h);
      assert.deepEqual({ ...stateOf(h) }, { ...from.properties, open });
      assert.equal(heard.usesAt.length, 1);
      assert.ok(heard.updatesAt.length >= 1, "the client heard no update");
      const delay = heard.updatesAt[0]! - heard.usesAt[0]!;
      assert.ok(delay >= 0 && delay <= 1, `the update came ${delay} ticks after the use (measured: 0 or 1)`);
    });
  }
}

test("a fence does not open", async () => {
  const fence = new Vec3(2, -60, 1);
  const h = gateYard();
  const heard = watchCell(h, fence);
  await use(h, fence);
  assert.equal(h.bot.blockAt(fence)!.name, "oak_fence");
  assert.deepEqual(heard.updatesAt, []);
});

// The test "a door is left as the fake found it: only a gate was measured" is not kept: the door's use was measured since
// (contract check `door-hinge-and-use` V1) and the block use answers it (`fake-bot-block-use.test.ts`).

for (const ticksPerSecond of RATES) {
  test(`the answer comes after the packet that asked, at ${ticksPerSecond} tps`, async () => {
    const h = gateYard({ server: { ticksPerSecond } });
    const order: string[] = [];
    h.bot.on(blockUpdateEventOf(GATE), () => void order.push("update"));
    const write = h.bot._client.write;
    h.bot._client.write = (...args: Parameters<typeof write>) => {
      if (args[0] === "block_place") order.push("use");
      return write.apply(h.bot._client, args);
    };
    await use(h);
    // The block use sends the gate's cell twice (the packets contract check `door-hinge-and-use` measured), both after the use.
    assert.deepEqual(order, ["use", "update", "update"]);
  });
}

test("two uses sent together toggle twice: the gate ends as it was", async () => {
  const h = gateYard();
  const gate = h.bot.blockAt(GATE)!;
  const heard = watchCell(h);
  const both = Promise.all([h.bot.activateBlock(gate), h.bot.activateBlock(gate)]);
  await h.clock.advance(USE_MS);
  await both;
  assert.equal(heard.usesAt.length, 2);
  assert.ok(heard.updatesAt.length >= 2, "an update for each use");
  assert.equal(stateOf(h).open, false);
});

test("a use from out of reach changes nothing and sends no update; the next use in reach works", async () => {
  const h = gateYard({ position: FAR });
  const heard = watchCell(h);
  await use(h);
  assert.equal(stateOf(h).open, false);
  assert.deepEqual(heard.updatesAt, []);
  h.server.setServerPosition(1, NEAR);
  h.bot.entity.position.set(NEAR.x, NEAR.y, NEAR.z);
  await use(h);
  assert.equal(stateOf(h).open, true);
});

// (unverified) the real server was not measured with a block in hand (the check carries nothing); this pins the fake's choice, as it does for a bed.
test("a block carried in hand is not placed against a gate", async () => {
  const h = gateYard({ carried: { cobblestone: 4 } });
  await use(h);
  assert.equal(h.bot.blockAt(GATE.offset(0, 1, 0))!.name, "air");
  assert.equal(stateOf(h).open, true);
});

test("a bed still answers as before", async () => {
  const h = createFakeBot({
    cells: {
      "1,64,0": { name: "red_bed", properties: { facing: "east", occupied: "false", part: "foot" } },
      "2,64,0": { name: "red_bed", properties: { facing: "east", occupied: "false", part: "head" } },
    },
    server: { timeOfDay: 14_000 },
  });
  const events: string[] = [];
  h.bot.on("sleep", () => void events.push("sleep"));
  const sleeping = h.bot.sleep(h.bot.blockAt(new Vec3(1, 64, 0))!);
  await h.clock.advance(USE_MS);
  await sleeping;
  assert.deepEqual(events, ["sleep"]);
});

test("suppressGateAnswer: the use is written and no update comes", async () => {
  const h = gateYard({ suppressGateAnswer: true });
  const heard = watchCell(h);
  await use(h);
  assert.equal(heard.usesAt.length, 1);
  assert.deepEqual(heard.updatesAt, []);
  assert.equal(stateOf(h).open, false);
});

for (const ticksPerSecond of RATES) {
  test(`a stopped server answers nothing until it runs again, at ${ticksPerSecond} tps`, async () => {
    const h = gateYard({ server: { ticksPerSecond } });
    const heard = watchCell(h);
    h.server.stop();
    const using = h.bot.activateBlock(h.bot.blockAt(GATE)!);
    await h.clock.advance(USE_MS * 3);
    await using;
    assert.deepEqual(heard.updatesAt, []);
    assert.equal(stateOf(h).open, false);
    h.server.resume();
    await h.clock.advance(USE_MS);
    assert.ok(heard.updatesAt.length >= 1, "the update comes once the server runs");
    assert.equal(stateOf(h).open, true);
  });
}
