/**
 * The breath reflex digs a buried head free (plan 2026-12-24-r64-body T2, D1). The bot stands at (0.5, 64, 0.5) with its
 * eyes at 65.62, so the head cell is (0, 65, 0).
 */
import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Vec3 } from "vec3";
import { z } from "zod";
import { actionResultSchema, defineAction } from "../../actions/action.js";
import { installNativeDigClock } from "../../navigation/index.js";
import { BodyAbort } from "../../session/abort.js";
import { type FakeClock, createFakeClock, itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { sendCellStates } from "../../test-support/fake-bot/fake-server-digging.js";
import { setAir, waterFixture } from "../../test-support/water.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { suffocatingCell, UNBURY_FREE_TICKS } from "../responses/unbury.js";
import { attachBreathReflex } from "./breath.js";

const HEAD = new Vec3(0, 65, 0);

/** Server ticks from one gravel landing in a head to the next: the measured interval of an 8-block column (commit cd5efc6f5). */
const GRAVEL_LANDING_TICKS = 8;

/** A bot at (0.5, 64, 0.5) with a shovel in the bag and a block at its eyes, digging on the server's clock as the runtime's bot does. */
function buriedBody(t: TestContext, block: string, { ticksPerSecond = 20, timeOfDay }: { ticksPerSecond?: number; timeOfDay?: number } = {}) {
  // Installed: the reflex's waits poll on the global timers, which only the mocked clock moves.
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const fixture = waterFixture(t, {}, { clock }, { clock, server: { ticksPerSecond, ...(timeOfDay === undefined ? {} : { timeOfDay }) } });
  const { bot, harness, entity, reflex } = fixture;
  installNativeDigClock(bot);
  harness.inventory.updateSlot(37, itemOf(bot.registry, "stone_shovel"));
  entity.position.set(0.5, 64, 0.5);
  harness.world.setCell(HEAD, block);
  /** The server's tick at each finished dig. */
  const digs: number[] = [];
  bot.on("diggingCompleted", () => void digs.push(harness.server.gameTime));
  /** The client's block in the dug cell at each dig's start packet, and every dig packet's status. */
  const starts: string[] = [];
  const statuses: number[] = [];
  const startWaiters: Array<() => void> = [];
  const write = bot._client.write.bind(bot._client);
  bot._client.write = ((name: string, data: { status?: number; location?: Vec3 }) => {
    const dig = name === "block_dig" ? data.status : undefined;
    if (dig === 0) starts.push(bot.blockAt(data.location!)!.name);
    if (dig !== undefined) statuses.push(dig);
    write(name, data as never);
    if (dig === 0) for (const waiter of startWaiters) waiter();
  }) as typeof bot._client.write;
  const claims: string[] = [];
  const outcomes: Array<{ kind?: string; why?: string; limit?: string; at: number }> = [];
  const decisions: string[] = [];
  reflex.onTransition((event) => {
    const evidence = event.evidence as { response?: string; outcome?: { kind?: string; why?: string }; decision?: unknown };
    if (event.kind === "claim") claims.push(evidence.response!);
    if (event.kind === "outcome") outcomes.push({ ...evidence.outcome, at: harness.server.gameTime });
    if (event.kind === "decision") decisions.push(JSON.stringify(evidence.decision));
  });
  return {
    ...fixture, clock, digs, starts, statuses, claims, outcomes, decisions,
    onStart: (waiter: () => void) => void startWaiters.push(waiter),
    /**
     * A server block change at the head: the world's cell and the packet that tells the client. A stopgap written by hand:
     * a falling column landing in a dug cell waits for its contract check.
     */
    setHead: (name: string) => {
      harness.world.setCell(HEAD, name);
      sendCellStates(bot, harness.world, [HEAD]);
    },
    ticksMs: (ticks: number) => ticks * (1_000 / ticksPerSecond),
    [Symbol.dispose]: () => installed[Symbol.dispose](),
  };
}

type Body = ReturnType<typeof buriedBody>;

/**
 * The next block of the column: an entity over the head until it lands in the head cell `ticks` server ticks from now.
 * A stopgap written by hand (the entity `falling_block` is the registry's name, unmeasured above a head): it waits for the
 * same contract check as `setHead`.
 */
function dropNextBlock(body: Body, ticks: number, landed: () => void = () => {}): void {
  const falling = body.harness.entities.spawn({ name: "falling_block", position: new Vec3(0.5, HEAD.y + 1.5, 0.5) });
  body.clock.after(body.ticksMs(ticks), () => {
    body.harness.entities.remove(falling.id);
    body.setHead("gravel");
    landed();
  });
}

/** Steps the fake clock 50 ms at a time (the reflex's waits poll on its timers) until `done`, or `limitMs` of fake time. */
async function advanceUntil(clock: FakeClock, done: () => boolean, limitMs: number): Promise<void> {
  for (let elapsed = 0; !done() && elapsed < limitMs; elapsed += 50) await clock.advance(50);
}

/** Runs the reflex until it has answered or `limitMs` passed, then closes it. */
async function reflexRun(body: Body, limitMs: number, done: () => boolean = () => body.outcomes.length > 0): Promise<void> {
  const control = attachBreathReflex(body.bot, body.reflex);
  await advanceUntil(body.clock, done, limitMs);
  await control[Symbol.asyncDispose]();
}

for (const ticksPerSecond of [20, 10]) {
  test(`gravel that falls in twice more is dug three times, then the head is free and the action resumes (${ticksPerSecond} tps)`, async (t) => {
    using body = buriedBody(t, "air", { ticksPerSecond });
    body.bot.on("diggingCompleted", () => {
      if (body.digs.length < 3) dropNextBlock(body, GRAVEL_LANDING_TICKS);
    });
    let attempts = 0;
    const action = defineAction({
      name: "walk_on", description: "Waits, then succeeds when run again.",
      inputSchema: z.object({}), resultSchema: actionResultSchema({}), formatResult: (result) => result.status,
      execution: { kind: "resumable_task" }, parse: () => ({}),
      begin: () => async (context) => {
        if (++attempts > 1) return { status: "succeeded" as const };
        await new Promise<void>((resolve) => context.signal?.addEventListener("abort", () => resolve(), { once: true }));
        throw context.signal?.reason;
      },
    });
    const running = body.reflex.runner.run(action, {}, new AbortController().signal);
    const control = attachBreathReflex(body.bot, body.reflex);
    await body.clock.advance(100);
    body.setHead("gravel");
    await advanceUntil(body.clock, () => body.outcomes.length > 0, 20_000);
    assert.equal((await body.clock.settle(running, 5_000)).result.status, "succeeded");
    assert.equal(attempts, 2, "the interrupted action ran again");
    assert.deepEqual(body.claims, ["unbury"]);
    assert.equal(body.digs.length, 3, "one dig per fall of gravel into the head");
    assert.equal(body.outcomes.at(-1)?.kind, "freed");
    await control[Symbol.asyncDispose]();
  });

  // A turned look takes about a second: a dig whose block is read before it starts on whatever the cell holds after it,
  // and a finish that arrives while the cell is air is never answered (contract check `dig-started-on-air`): the next block
  // stayed for the dig's whole server-tick budget, 80 ticks with the head covered.
  for (const shovel of ["in the bag", "in the hand"]) {
    test(`a block that falls out before the dig starts leaves no dig on air, and the next one is dug at once (${ticksPerSecond} tps, shovel ${shovel})`, async (t) => {
      using body = buriedBody(t, "gravel", { ticksPerSecond });
      if (shovel === "in the hand") body.harness.inventory.updateSlot(36, itemOf(body.bot.registry, "stone_shovel"));
      let fell = false;
      let landedAt = 0;
      const write = body.bot._client.write.bind(body.bot._client);
      body.bot._client.write = ((name: string, data: never) => {
        write(name, data);
        // The first thing the client sends for the dig: the equip or the look.
        if (fell || (name !== "held_item_slot" && name !== "look")) return;
        fell = true;
        // The server's change reaches the client a tick later, never inside the client's own call.
        body.clock.after(50, () => {
          body.setHead("air");
          // It lands after a turned look and its dig would have ended.
          dropNextBlock(body, 40, () => void (landedAt = body.harness.server.gameTime));
        });
      }) as typeof body.bot._client.write;
      await reflexRun(body, 30_000, () => landedAt > 0 && body.digs.some((at) => at >= landedAt));
      assert.ok(fell, "the cell was emptied during the dig's preparation");
      assert.deepEqual(body.starts.filter((block) => block !== "gravel"), [], "no dig starts on an emptied cell");
      const dugAt = body.digs.find((at) => at >= landedAt);
      assert.ok(dugAt !== undefined && dugAt - landedAt <= 40, `the landed block stayed ${dugAt === undefined ? "for good" : `${dugAt - landedAt} ticks`}`);
    });
  }

  test(`a block that leaves the cell while the shovel is equipped is not dug (${ticksPerSecond} tps)`, async (t) => {
    using body = buriedBody(t, "gravel", { ticksPerSecond });
    const equip = body.bot.equip.bind(body.bot);
    body.bot.equip = (async (item, destination) => {
      await new Promise<void>((resolve) => body.clock.after(100, () => resolve()));
      await equip(item, destination);
    }) as typeof body.bot.equip;
    const control = attachBreathReflex(body.bot, body.reflex);
    for (let step = 0; step < 100 && body.reflex.runner.status().owner !== "takeover"; step++) await body.clock.advance(10);
    body.setHead("air");
    await advanceUntil(body.clock, () => body.outcomes.length > 0, 20_000);
    assert.deepEqual(body.starts, []);
    assert.equal(body.outcomes[0]?.kind, "freed");
    await control[Symbol.asyncDispose]();
  });

  // The world age comes in 20-tick packets: a free count read from it alone ended on the next packet, 1 tick after the dig at worst.
  test(`the head counts as free no sooner than the free count after the last dig, wherever the time packet falls (${ticksPerSecond} tps)`, async (t) => {
    const counted: number[] = [];
    for (const phase of [0, 4, 8, 12, 16]) {
      using body = buriedBody(t, "gravel", { ticksPerSecond });
      await body.clock.advance(body.ticksMs(phase));
      await reflexRun(body, 20_000);
      assert.equal(body.outcomes[0]?.kind, "freed");
      counted.push(body.outcomes[0]!.at - body.digs[0]!);
    }
    assert.deepEqual(counted.filter((ticks) => ticks < UNBURY_FREE_TICKS), [], `server ticks from dig to freed: ${counted.join(", ")}`);
  });

  test(`a block still falling over the head keeps the claim (${ticksPerSecond} tps)`, async (t) => {
    using body = buriedBody(t, "gravel", { ticksPerSecond });
    body.bot.on("diggingCompleted", () => {
      if (body.digs.length === 1) dropNextBlock(body, 80);
    });
    const control = attachBreathReflex(body.bot, body.reflex);
    await advanceUntil(body.clock, () => body.digs.length > 0, 2_000);
    // Past the whole free count, short of the landing.
    await body.clock.advance(body.ticksMs(60));
    assert.equal(body.outcomes.length, 0);
    await advanceUntil(body.clock, () => body.outcomes.length > 0, 20_000);
    assert.equal(body.digs.length, 2);
    await control[Symbol.asyncDispose]();
  });

  for (const times of [1, 3]) {
    test(`a dig stopped ${times} time(s) in a row ${times === 3 ? "ends the claim as stuck" : "is tried again and frees the head"} (${ticksPerSecond} tps)`, async (t) => {
      using body = buriedBody(t, "gravel", { ticksPerSecond });
      let stopped = 0;
      // The body's owner stops the dig just after its start packet.
      body.onStart(() => {
        if (stopped++ < times) body.clock.after(50, () => body.bot.stopDigging());
      });
      const added = listenersAddedSince(body.bot);
      await reflexRun(body, 30_000);
      assert.equal(body.starts.length, times === 3 ? 3 : 2);
      assert.equal(body.outcomes[0]?.kind, times === 3 ? "stuck" : "freed");
      if (times === 3) assert.match(body.outcomes[0]?.why ?? "", /did not finish three times/);
      assert.deepEqual([added("diggingCompleted"), added("diggingAborted"), body.clock.pendingGlobalTimers()], [0, 0, 0]);
    });
  }

  for (const ending of ["cancel", "death", "fire"] as const) {
    test(`a ${ending} in the middle of the dig stops it and leaves no control set (${ticksPerSecond} tps)`, async (t) => {
      using body = buriedBody(t, "stone", { ticksPerSecond });
      let ended = false;
      body.onStart(() => body.clock.after(500, () => {
        if (ended) return;
        ended = true;
        if (ending === "cancel") void body.reflex.cancel("breath_reflex", new BodyAbort({ kind: "cancelled", by: "runtime" }, "Stopped by the test."));
        // A higher reflex takes the body and keeps it.
        if (ending === "fire") body.reflex.runner.claim("fire_reflex", "A fire takes the body", (signal) =>
          new Promise<{ value: null; continuation: { kind: "resume" } }>((resolve) =>
            signal.addEventListener("abort", () => resolve({ value: null, continuation: { kind: "resume" } }), { once: true })));
        if (ending === "death") {
          body.bot.health = 0;
          body.bot.emit("death");
        }
      }));
      const added = listenersAddedSince(body.bot);
      const control = attachBreathReflex(body.bot, body.reflex);
      await advanceUntil(body.clock, () => body.statuses.includes(1), 5_000);
      // Under the reflex's next look (5 client ticks): a cancel answers nothing, so the covered head is claimed again after it.
      await body.clock.advance(50);
      assert.deepEqual(body.statuses, [0, 1]);
      assert.equal(body.bot.targetDigBlock, null);
      assert.equal(body.reflex.runner.status().owner, ending === "fire" ? "takeover" : "idle");
      assert.equal(body.controls.some(([, state]) => state), false);
      await control[Symbol.asyncDispose]();
      // A death makes Mineflayer's digging plugin drop every dig listener, the test's own among them.
      if (ending === "death") assert.equal(body.bot.listenerCount("diggingCompleted"), 0);
      else assert.deepEqual([added("diggingCompleted"), body.clock.pendingGlobalTimers()], [0, 0]);
    });
  }

  test(`stone dug by hand is not cut off by the no-progress limit: the window is longer than the dig (${ticksPerSecond} tps)`, async (t) => {
    using body = buriedBody(t, "stone", { ticksPerSecond });
    body.harness.inventory.updateSlot(37, null as never); // an empty slot is null at runtime, as in `fake-bot-held-use.ts`
    await reflexRun(body, 40_000);
    assert.equal(body.outcomes[0]?.kind, "freed");
  });
}

test("a server that stops answering mid-dig: the claim ends by its limit and the dig is stopped", async (t) => {
  using body = buriedBody(t, "gravel", { ticksPerSecond: 10 });
  body.onStart(() => body.harness.server.stop());
  await reflexRun(body, 40_000);
  assert.deepEqual([body.outcomes[0]?.kind, body.outcomes[0]?.limit], ["limit", "no_progress"]);
  // The start, the client's own finish at its dig time, then the cancel that stops the dig.
  assert.deepEqual(body.statuses, [0, 2, 1]);
  assert.equal(body.bot.targetDigBlock, null);
  assert.equal(body.reflex.runner.status().owner, "idle");
});

test("a column that never ends holds the body no longer than the claim's ceiling", async (t) => {
  using body = buriedBody(t, "gravel");
  body.bot.on("diggingCompleted", () => dropNextBlock(body, GRAVEL_LANDING_TICKS));
  const startedAt = body.harness.server.gameTime;
  await reflexRun(body, 90_000);
  assert.deepEqual([body.outcomes[0]?.kind, body.outcomes[0]?.limit], ["limit", "ceiling"]);
  assert.ok(body.outcomes[0]!.at - startedAt >= 1_200, `ended after ${body.outcomes[0]!.at - startedAt} ticks`);
});

test("a clock that stops during the free count ends the claim by its real-time bound, and says the head could not be confirmed free", async (t) => {
  // Stone by hand: a long no-progress window, so the free count's own stopped-clock bound (20 s) is the one that ends it.
  using body = buriedBody(t, "stone", { ticksPerSecond: 10 });
  body.harness.inventory.updateSlot(37, null as never);
  body.bot.on("diggingCompleted", () => body.harness.server.stop());
  await reflexRun(body, 40_000);
  assert.equal(body.outcomes[0]?.kind, "stuck");
  assert.match(body.outcomes[0]?.why ?? "", /server's clock stopped/);
});

test("an equip that never answers does not hold the body after a cancel", async (t) => {
  using body = buriedBody(t, "gravel");
  body.bot.equip = (() => new Promise<void>(() => {})) as typeof body.bot.equip;
  const control = attachBreathReflex(body.bot, body.reflex);
  await advanceUntil(body.clock, () => body.claims.length > 0, 2_000);
  void body.reflex.cancel("breath_reflex", new BodyAbort({ kind: "cancelled", by: "runtime" }, "Stopped by the test."));
  await body.clock.advance(100);
  assert.equal(body.reflex.runner.status().owner, "idle");
  await control[Symbol.asyncDispose]();
});

for (const [distance, claimed] of [[3, true], [5, false]] as const) {
  test(`a falling block ${distance} blocks above the head cell is ${claimed ? "waited for" : "not over the head"}`, async (t) => {
    using body = buriedBody(t, "gravel");
    body.harness.entities.spawn({ name: "falling_block", position: new Vec3(0.5, HEAD.y + distance + 0.5, 0.5) });
    const control = attachBreathReflex(body.bot, body.reflex);
    await advanceUntil(body.clock, () => body.outcomes.length > 0, 4_000);
    assert.equal(body.outcomes.length === 0, claimed);
    await control[Symbol.asyncDispose]();
  });
}

for (const block of ["glass", "oak_leaves", "oak_door", "oak_slab"]) {
  test(`${block} at the eyes does not suffocate: no claim`, async (t) => {
    using body = buriedBody(t, block);
    await reflexRun(body, 2_000, () => false);
    assert.deepEqual(body.claims, []);
    assert.equal(body.reflex.runner.status().owner, "idle");
  });
}

test("a block the eye box reaches in the next cell is dug", async (t) => {
  using body = buriedBody(t, "air");
  body.entity.position.set(0.8, 64, 0.5);
  body.harness.world.setCell(new Vec3(1, 65, 0), "gravel");
  const dug: string[] = [];
  body.bot.on("diggingCompleted", (block) => void dug.push(String(block.position)));
  await reflexRun(body, 5_000, () => dug.length > 0);
  assert.deepEqual(dug, [String(new Vec3(1, 65, 0))]);
});

test("a bot standing against a wall, 0.3 blocks from it at the eyes, is not claimed", async (t) => {
  using body = buriedBody(t, "air");
  body.entity.position.set(0.7, 64, 0.5);
  body.harness.world.setCell(new Vec3(1, 65, 0), "stone");
  await reflexRun(body, 2_000, () => false);
  assert.deepEqual(body.claims, []);
});

test("a crouched bot whose eyes are under the block a standing eye would be in is not claimed", async (t) => {
  using body = buriedBody(t, "air");
  // Feet on a bottom slab at 64.5 under a stone at cell 66: crouched eyes at 65.77, a standing eye at 66.12.
  body.harness.world.setCell(new Vec3(0, 64, 0), "oak_slab");
  body.harness.world.setCell(new Vec3(0, 66, 0), "stone");
  body.entity.position.set(0.5, 64.5, 0.5);
  // Hand-set as Mineflayer holds a crouch: the pose metadata (5) and the eye height (`eyes-in-water.ts`).
  Reflect.set(body.entity.metadata, body.bot.registry.entitiesByName.player!.metadataKeys!.indexOf("pose"), 5);
  Reflect.set(body.entity, "eyeHeight", 1.27);
  await reflexRun(body, 2_000, () => false);
  assert.deepEqual(body.claims, []);
});

test("a seated bot is not read as buried", async (t) => {
  using body = buriedBody(t, "air");
  const boat = body.harness.entities.spawn({ name: "oak_boat", position: new Vec3(0.5, 64, 0.5) });
  body.bot.mount(body.bot.entities[boat.id]!);
  await body.clock.advance(1_000);
  assert.ok(Reflect.get(body.bot, "vehicle"), "seated");
  body.harness.world.setCell(new Vec3(0, Math.floor(body.entity.position.y + 1.62), 0), "stone");
  assert.equal(suffocatingCell(body.bot), null);
});

test("a sleeper with a block at its eyes is not claimed: its eye height is the bed's, not the standing one", async (t) => {
  using body = buriedBody(t, "air", { timeOfDay: 13_000 });
  const { bot, harness, clock } = body;
  const foot = new Vec3(-1, 64, 0);
  harness.world.setCell(foot, { name: "red_bed", properties: { facing: "east", part: "foot", occupied: "false" } });
  harness.world.setCell(new Vec3(0, 64, 0), { name: "red_bed", properties: { facing: "east", part: "head", occupied: "false" } });
  body.entity.position.set(0.5, 64, 1.5);
  const asleep = bot.sleep(bot.blockAt(foot)!);
  await clock.advance(1_500);
  await asleep;
  // The position the server sends a sleeper, on the bed's head (facts `fake-bot-vehicles-air-and-beds.md`): the fake sends none itself.
  harness.server.sendPosition(new Vec3(0.5, 64.6875, 0.5));
  harness.world.setCell(new Vec3(0, 66, 0), "stone");
  await reflexRun(body, 1_000, () => false);
  assert.equal(bot.isSleeping, true);
  assert.equal(Math.floor(bot.entity.position.y + 1.62), 66, "a standing eye here would be inside the stone");
  assert.deepEqual(body.claims, []);
});

/** Another owner's region over the head cell. */
function claimHeadForAlice(bot: Bot): void {
  setProtectedRegionsProvider(bot, () => [{ regionId: 1, dimension: "overworld", min: HEAD, max: HEAD, owner: "Alice", label: "house" }]);
}

test("a block in another owner's region is not dug, the reason is given and the running action goes on", async (t) => {
  using body = buriedBody(t, "stone");
  claimHeadForAlice(body.bot);
  let actionSignal: AbortSignal | undefined;
  let finish: () => void = () => {};
  const action = defineAction({
    name: "stand_here", description: "Waits.", inputSchema: z.object({}), resultSchema: actionResultSchema({}),
    formatResult: (result) => result.status, execution: { kind: "task" }, parse: () => ({}),
    execute: async (_request, context) => {
      actionSignal = context.signal;
      await new Promise<void>((resolve) => (finish = resolve));
      return { status: "succeeded" as const };
    },
  });
  const running = body.reflex.runner.run(action, {}, new AbortController().signal);
  await reflexRun(body, 2_000, () => false);
  assert.deepEqual(body.claims, []);
  assert.deepEqual(body.starts, []);
  assert.equal(actionSignal?.aborted, false);
  assert.match(body.decisions.at(-1) ?? "", /stone at 0 65 0 fills the bot's head, and the block is in another owner's protected region.*Move out of this block\./);
  finish();
  await running;
});

test("an undiggable block at the eyes stands the reflex down with its reason", async (t) => {
  using body = buriedBody(t, "bedrock");
  await reflexRun(body, 2_000, () => false);
  assert.deepEqual(body.claims, []);
  assert.match(body.decisions.at(-1) ?? "", /bedrock at 0 65 0 fills the bot's head, and no tool carried digs it.*Move out of this block\./);
});

test("a head under another owner's block in water with low air surfaces", async (t) => {
  using body = buriedBody(t, "stone");
  claimHeadForAlice(body.bot);
  body.entity.isInWater = true;
  setAir(body.bot, 4);
  await reflexRun(body, 2_000, () => body.claims.length > 0);
  assert.deepEqual(body.claims, ["surface"]);
});

test("a bot that dies while the head is dug out reports it", async (t) => {
  using body = buriedBody(t, "gravel");
  body.bot.on("diggingCompleted", () => void (body.bot.health = 0));
  await reflexRun(body, 5_000);
  assert.equal(body.outcomes[0]?.kind, "bot_died");
});
