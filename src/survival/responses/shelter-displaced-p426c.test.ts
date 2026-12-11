// A body displaced after the shaft cell broke restarts the shaft in its new column (plan 2026-12-11-l5-hurt-no-food-a1
// Task 1c, D5). A skeleton arrow's knockback moves the body 0.9 block sideways onto the next stone cell after the dig
// opened the cell below; the footing reflex releases such an impulse at once (its landing is observed ground), so no knock
// is pending and the cell reads "broke". The fake runs no physics, so a scripted `dig` breaks the cell and places the
// body, as `hide.test.ts` "crossing into the dug cell while airborne" does.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { combatTestContext } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock, listenersAddedSince, type FakeBot, type FakeBotOptions } from "../../test-support/fake-bot/index.js";
import { DEFAULT_COMBAT_POLICY } from "../policy/combat/contract.js";
import { hideInPlace, HIDE_DEPTH } from "./hide.js";
import { knockedHide, leave, type KnockedHide } from "./hide-knock-fixture.test.js";

type Harness = ReturnType<typeof createFakeBot>;
type DigBlock = Parameters<FakeBot["dig"]>[0];
/** What the scripted dig does with the body after the cell broke: `dig` counts from 1. */
type Push = (dig: number, harness: Harness, block: DigBlock) => void;

/**
 * The measured push: trace `b4/trace` of `shell-stone-pick-bare` `impulse {"x":0.218,"y":0.275}`, landing x 1.695 released,
 * final x 1.3978 from x 0.5 (the body ends 0.9 block east, on the next cell, grounded).
 */
const PUSH_X = 0.9;
/** The clock a hide may take before the test calls it stuck. */
const HIDE_LIMIT_MS = 150_000;
/** One carried block is the cap: with `WALL_IN_BLOCKS` carried the ring goes up instead of the shaft. */
const CAP_ONLY = { cobblestone: 1 };
/** The scene's feet cell: stone at y 63 and below, sky above. */
const ORIGIN = new Vec3(0, 64, 0);

/** A hide on stone whose every dig breaks the cell below the body, then `push` places the body. */
function displacedScene(push: Push, options: Omit<FakeBotOptions, "clock" | "overrides"> & { readonly mockedClock?: boolean } = {}) {
  const { mockedClock, ...bot } = options;
  const calls = { digs: 0 };
  const holder: { harness?: Harness } = {};
  const harness = createFakeBot({
    health: 20,
    carried: CAP_ONLY,
    ...bot,
    clock: createFakeClock({ mode: mockedClock ? "mocked" : "manual" }),
    overrides: {
      dig: async (block: DigBlock) => {
        calls.digs += 1;
        holder.harness!.world.setCell(block.position, "air");
        push(calls.digs, holder.harness!, block);
      },
    },
  });
  holder.harness = harness;
  const added = listenersAddedSince(harness.bot);
  /** The hide to its end, then (T6) none of the listeners it used is left on the bot. */
  const hide = async (maximumMs?: number) => {
    const result = await harness.clock.settle(hideFor(harness.bot, maximumMs), HIDE_LIMIT_MS);
    for (const event of ["physicsTick", "death", "entityGone"]) assert.equal(added(event), 0, `${event} listener left by the hide`);
    return result;
  };
  return { ...harness, calls, hide };
}

function hideFor(bot: FakeBot, maximumMs: number = DEFAULT_COMBAT_POLICY.recovery_timeout_ms) {
  return hideInPlace(bot, {
    threatContext: { ...combatTestContext(bot), resolvedIds: new Set(), attackerIds: new Set() },
    signal: new AbortController().signal,
    recoverTo: 18,
    maximumMs,
  });
}

/** The body ends `PUSH_X` east of the centre of the cell it was digging in (no physics runs here to centre it between digs). */
const pushedEast = (bot: FakeBot, block: DigBlock) => {
  bot.entity.position.x = block.position.x + 0.5 + PUSH_X;
};
/** The first dig pushes the body one cell east, grounded; each later dig drops it into the cell it broke. */
const pushThenDrop: Push = (dig, { bot }, block) => {
  if (dig === 1) pushedEast(bot, block);
  else bot.entity.position.y = block.position.y;
};
/** Every dig pushes the body one cell east, grounded. */
const pushEveryDig: Push = (_dig, { bot }, block) => pushedEast(bot, block);

const airAt = (bot: FakeBot, x: number, y: number, z: number) => bot.blockAt(new Vec3(x, y, z))?.name === "air";

for (const rate of [20, 10]) {
  const options = { server: { ticksPerSecond: rate } };

  test(`a body pushed onto the next cell after the dig digs its shaft in that column and caps it at ${rate} tps`, async () => {
    const { bot, calls, hide } = displacedScene(pushThenDrop, options);
    const result = await hide();
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(result.dug, 4, "the abandoned cell counts with the shaft's three");
    assert.equal(result.capped, true);
    assert.equal(result.knocks, 0);
    assert.equal(calls.digs, 4);
    assert.deepEqual(bot.entity.position.floored(), ORIGIN.offset(1, -3, 0));
    assert.equal(airAt(bot, 0, 63, 0), true, "the abandoned cell stays open beside the cap");
  });

  test(`a body displaced by every dig ends after ${HIDE_DEPTH} cells with today's failure at ${rate} tps`, async () => {
    const { calls, hide } = displacedScene(pushEveryDig, options);
    const result = await hide();
    assert.equal(result.kind, "failed");
    assert.match(result.error ?? "", /^Dug at .*, but the bot did not land below the shaft opening$/);
    assert.equal(result.dug, HIDE_DEPTH);
    assert.equal(calls.digs, HIDE_DEPTH);
  });
}

test("a push that leaves the body airborne first waits for the ground, then restarts the shaft in the new column", async () => {
  const { bot, calls, hide } = displacedScene((dig, harness, block) => {
    if (dig > 1) return pushThenDrop(dig, harness, block);
    // The measured apex: y -59.4 over the floor top -60, the vertical impulse 0.275 of the trace.
    pushedEast(bot, block);
    bot.entity.position.y = 64.6;
    bot.entity.onGround = false;
    let ticks = 0;
    bot.on("physicsTick", function ground() {
      if (++ticks < 3) return;
      bot.off("physicsTick", ground);
      bot.entity.position.y = 64;
      bot.entity.onGround = true;
    });
  });
  const result = await hide();
  assert.equal(result.kind, "recovered", result.error ?? "");
  assert.equal(result.dug, 4);
  assert.equal(calls.digs, 4);
  assert.deepEqual(bot.entity.position.floored(), ORIGIN.offset(1, -3, 0));
});

/**
 * Where the body ends after the first dig, in x, with today's failure kept: 0.5 (not moved, did not fall: also
 * `hide.test.ts` "breaking a block without falling into its cell") and 0.65. `shelterFeet` names the cell the body's box
 * rests on: past x 0.7 the box (half width 0.3) touches the next cell's ground and that cell answers (a body at x 0.85 is a
 * displaced body and restarts); at 0.65 only the dug cell lies under it.
 */
for (const x of [0.5, 0.65]) {
  test(`a body whose box stays over the dug cell (x ${x}) keeps today's failure`, async () => {
    const { calls, hide } = displacedScene((_dig, { bot: pushed }) => {
      pushed.entity.position.x = x;
    });
    const result = await hide();
    assert.equal(result.kind, "failed");
    assert.match(result.error ?? "", /did not land/);
    assert.equal(result.dug, 1);
    assert.equal(calls.digs, 1);
  });
}

test("a body displaced after a cell landed (a shaft record exists) keeps today's failure, not a second shaft", async () => {
  const { calls, hide } = displacedScene((dig, harness, block) => {
    if (dig === 1) harness.bot.entity.position.y = block.position.y;
    else pushedEast(harness.bot, block);
  });
  const result = await hide();
  assert.equal(result.kind, "failed");
  assert.match(result.error ?? "", /did not land/);
  assert.equal(result.dug, 2);
  assert.equal(calls.digs, 2);
});

test("a restarted column whose first cell is too slow names no cell the bot does not stand in", async () => {
  const { hide } = displacedScene((dig, harness, block) => {
    pushThenDrop(dig, harness, block);
    // Bare hand on obsidian: the game's own dig time is far over the time the hide has left.
    if (dig === 1) harness.world.setCell(new Vec3(1, 63, 0), "obsidian");
  });
  const result = await hide();
  assert.equal(result.kind, "failed");
  assert.match(result.error ?? "", /^shaft cell obsidian digs in /);
  assert.doesNotMatch(result.error ?? "", /already dug/, "the abandoned cell is not one the bot stands in");
  assert.equal(result.dug, 1);
});

test("after a restart and one landed cell a too slow next cell names the one cell the bot stands in, not the abandoned one", async () => {
  const { hide } = displacedScene((dig, harness, block) => {
    pushThenDrop(dig, harness, block);
    if (dig === 1) harness.world.setCell(new Vec3(1, 62, 0), "obsidian");
  });
  const result = await hide();
  assert.equal(result.kind, "failed");
  assert.match(result.error ?? "", /^shaft cell obsidian digs in .*; 1 shaft cell already dug, the bot stands in them\./);
  assert.equal(result.dug, 2, "the abandoned cell counts in dug, the text names only the landed one");
});

test("with the server stopped after the push the hide ends at its own deadline", async () => {
  const { clock, hide } = displacedScene((dig, harness, block) => {
    pushThenDrop(dig, harness, block);
    harness.bot.physicsEnabled = false;
  }, { mockedClock: true, carried: { ...CAP_ONLY, iron_pickaxe: 1 } }); // an iron pickaxe digs the cell inside the 3 s
  using _installed = clock.install();
  const started = clock.now();
  const result = await hide(3_000);
  assert.equal(result.kind, "failed");
  assert.match(result.error ?? "", /The shelter was not finished within 3 s/);
  const tookMs = clock.now() - started;
  assert.ok(tookMs >= 3_000 && tookMs < 3_200, `the hide ended after ${tookMs} ms of clock, not at its 3000 ms deadline`);
  assert.equal(clock.pendingGlobalTimers(), 0, "no deadline timer outlives the hide");
  await clock.advance(HIDE_LIMIT_MS);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

// The next action from the two new end states (`code-changes.md`): the bot on the surface beside the open cells of a hide that
// ended after `HIDE_DEPTH` displaced digs, and a capped shaft with an abandoned cell beside its cap. Each leaves through the
// public navigation runtime and ends in its documented result within a bound. Real physics and native digging (the
// `knockedHide` fixture), the push applied the tick the cell opens, before the body can fall into it.
/**
 * Server ticks the navigate out may take: twice the worst span measured in the fake over 10 runs at each rate (20 tps / 10 tps,
 * all runs equal): the surface 16 / 8, the capped shaft 62 / 36; one bound per state at the worse rate, the factor of
 * `LEAVE_SHAFT_TICKS` (`hide-cap-next-a3.test.ts`).
 */
const LEAVE_SURFACE_TICKS = 32;
const LEAVE_CAPPED_SHAFT_TICKS = 124;

/** The body is pushed one cell east the tick the cell of each dig `when` names opens. */
function pushWhenCellOpens(f: KnockedHide, when: (dig: number) => boolean): void {
  const dig = f.bot.dig.bind(f.bot);
  let digs = 0;
  f.bot.dig = (async (block: DigBlock, look?: boolean | "ignore") => {
    digs += 1;
    if (when(digs)) f.bot.once("diggingCompleted", () => pushedEast(f.bot, block));
    await dig(block, look);
  }) as FakeBot["dig"];
}

for (const rate of [20, 10]) {
  test(`after ${HIDE_DEPTH} displaced digs a navigate out of the open cells ends in its documented result, owning nothing, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 5, iron_pickaxe: 1 }, rate });
    const clean = f.leavesNothing();
    pushWhenCellOpens(f, () => true);
    const result = await f.run();
    assert.equal(result.kind, "failed");
    assert.match(result.error ?? "", /did not land below the shaft opening/);
    for (const x of [0, 1, 2]) assert.equal(airAt(f.bot, x, 63, 0), true, `cell ${x} stays open`);
    assert.equal(f.bot.entity.position.floored().y, 64, "the hide ends on the surface");
    const { route, ticks } = await leave(f);
    assert.equal(route.status, "completed", JSON.stringify(route));
    assert.ok(ticks <= LEAVE_SURFACE_TICKS, `left the surface beside the open cells in ${ticks} server ticks`);
    await clean();
  });

  test(`after a restarted shaft was capped a navigate out beside the abandoned cell ends in its documented result, owning nothing, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: { cobblestone: 5, iron_pickaxe: 1 }, rate });
    const clean = f.leavesNothing();
    pushWhenCellOpens(f, (dig) => dig === 1);
    const result = await f.run();
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(result.capped, true);
    assert.equal(airAt(f.bot, 0, 63, 0), true, "the abandoned cell stays open beside the cap");
    const { route, ticks } = await leave(f);
    assert.equal(route.status, "completed", JSON.stringify(route));
    assert.ok(ticks <= LEAVE_CAPPED_SHAFT_TICKS, `left the capped shaft in ${ticks} server ticks`);
    await clean();
  });
}
