// A dig made while the body hangs on a climbable: it is held there until the dig ends, then let go.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, type FakeClock } from "../../test-support/fake-bot/index.js";
import { breakBlockInPlace } from "../execution/in-place-break.js";
import { createMovementPolicy } from "../movements/policy.js";
import { installNetherVinePhysics, MineflayerBot, mineflayerBotSurface } from "./bot.js";
import { installNativeDigClock } from "./native-dig-clock.js";
import { MineflayerWorldView } from "./world.js";

const START = 70;
const TARGET = new Vec3(1, 71, 0);

/**
 * The bot in the air of cell 0,70,0 beside a dirt block, over `column` blocks down to the floor at y 64, one tick on:
 * the client knows it is off the ground, so the dig is timed five times slower.
 */
async function perched(clock: FakeClock, options: { readonly column?: string; readonly rate?: number; readonly y?: number } = {}) {
  const column = options.column ?? "vine";
  const cells: Record<string, string> = { "0,64,0": "bedrock", "1,71,0": "dirt" };
  for (let y = 65; y <= 73; y += 1) cells[`0,${y},0`] = column;
  const fake = createFakeBot({ clock, cells, simulatePhysics: true, server: { ticksPerSecond: options.rate ?? 20 }, position: { x: 0.5, y: options.y ?? START, z: 0.5 } });
  installNativeDigClock(fake.bot);
  installNetherVinePhysics(mineflayerBotSurface(fake.bot));
  await clock.advance(50);
  const world = new MineflayerWorldView(fake.bot);
  const bot = new MineflayerBot(mineflayerBotSurface(fake.bot), world);
  /** The feet height at each finish packet: the server judges the reach there. */
  const finishedAt: number[] = [];
  fake.server.onPacket("block_dig", (data) => {
    if ((data as { status: number }).status === 2) finishedAt.push(fake.bot.entity.position.y);
  });
  const dig = (signal?: AbortSignal) => breakBlockInPlace({ bot, world }, { position: TARGET, movements: createMovementPolicy(), ...(signal && { signal }) });
  return { fake, world, bot, dig, finishedAt };
}

// The hold waits on nothing from the server: the second rate on one column.
for (const [column, rate] of [["vine", 20], ["vine", 10], ["ladder", 20], ["twisting_vines_plant", 20]] as const) {
  test(`a dig from a hang on ${column} holds the body until the finish, then lets go (${rate} tps)`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _clock = clock.install();
    const h = await perched(clock, { column, rate });
    try {
      assert.deepEqual(await clock.settle(h.dig(), 30_000), { status: "broken" });
      assert.equal(h.finishedAt.length, 1);
      // Without the hold the body slides 0.15 a tick: dirt by hand off the ground is 75 ticks, over 10 blocks.
      assert.ok(Math.abs(h.finishedAt[0]! - START) < 0.2, `finished at y ${h.finishedAt[0]}, hung at ${START}`);
      assert.equal(h.fake.bot.getControlState("sneak"), false);
      assert.equal(h.bot.ownedControlCount, 0);
      await clock.advance(1_000);
      assert.ok(h.fake.bot.entity.position.y < START - 1, "let go: the body slides again");
    } finally { h.world.close(); }
  });
}

test("a cancelled dig from a hang lets go at once", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _clock = clock.install();
  const h = await perched(clock);
  const abort = new AbortController();
  try {
    const digging = h.dig(abort.signal);
    const rejected = assert.rejects(digging);
    await clock.advance(500);
    assert.equal(h.fake.bot.getControlState("sneak"), true, "held while the dig runs");
    abort.abort();
    assert.equal(h.fake.bot.getControlState("sneak"), false);
    await clock.settle(rejected, 5_000);
    assert.equal(h.bot.ownedControlCount, 0);
  } finally { h.world.close(); }
});

test("a dig from a hang by a body already sneaking leaves it sneaking", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _clock = clock.install();
  const h = await perched(clock);
  h.fake.bot.setControlState("sneak", true);
  try {
    assert.deepEqual(await clock.settle(h.dig(), 30_000), { status: "broken" });
    assert.equal(h.fake.bot.getControlState("sneak"), true);
  } finally { h.world.close(); }
});

test("a dig by a body standing at the foot of a vine does not sneak", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _clock = clock.install();
  const h = await perched(clock, { y: 65 });
  h.fake.world.setCell(new Vec3(1, 66, 0), "dirt");
  await clock.advance(200);
  let sneaked = false;
  h.fake.bot.on("physicsTick", () => { sneaked ||= h.fake.bot.getControlState("sneak"); });
  try {
    assert.equal(h.fake.bot.entity.onGround, true);
    const dig = breakBlockInPlace({ bot: h.bot, world: h.world }, { position: new Vec3(1, 66, 0), movements: createMovementPolicy() });
    assert.deepEqual(await clock.settle(dig, 30_000), { status: "broken" });
    assert.equal(sneaked, false);
  } finally { h.world.close(); }
});
