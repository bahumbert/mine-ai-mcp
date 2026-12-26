// The dig-out scene's driver with no server, in a lane at 20 and 10 tps: the framed cells, the flight held off past the
// first blow, the blows that count, each side of the bound and of the clear distance, and every exit.
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import { run } from "./evade-dig-out.ts";

const LANE = arenaFrame({ x: 64, z: 1536 });
const PLUG = new Vec3(64, -59, 1537);
const MAGMA = new Vec3(63, -61, 1536);
const WITHIN_TICKS = 200;
/** Past the delay before the flight is allowed at both rates, well inside the bound. */
const RELEASED_MS = 2_000;

function rig(rate: number, signal?: AbortSignal) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, position: new Vec3(64.5, -60, 1536.5), cells: { "64,-59,1537": "stone" },
    server: { ticksPerSecond: rate } });
  const { bot } = harness;
  const chats: string[] = [];
  const policy: Record<string, unknown> = {};
  let zombieId = 0;
  bot.chat = (text: string) => {
    chats.push(text);
    const effect = /^\/effect give \S+ minecraft:(\w+) 180 (\d+) true$/u.exec(text);
    if (effect) {
      const id = Object.values(bot.registry.effects).find((candidate) => candidate.name.toLowerCase() === effect[1])!.id;
      bot.entity.effects[id] = { id, amplifier: Number(effect[2]), duration: 3600 };
    }
    const summon = /^\/summon minecraft:zombie (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) /u.exec(text);
    if (summon) zombieId = harness.entities.spawn({ name: "zombie", position: new Vec3(Number(summon[1]), Number(summon[2]), Number(summon[3])) }).id;
  };
  const context = scenarioTestContext({ bot, arena: LANE, scenario: scenarioDefinitionSchema.parse({
    params: { zombie: [1.3, -60, 0.5], plug: { x: 0, y: -59, z: 1 }, withinTicks: WITHIN_TICKS }, goal: { kind: "completion" } }),
    call: async (action, input) => {
      if (action === "view_status") return { survivalPolicy: { revision: "1", effective: { combat: { ...policy } } } } as ScenarioCall;
      if (action === "set_survival_policy") {
        Object.assign(policy, (input as { changes: { combat: Record<string, unknown> } }).changes.combat);
        return { result: { status: "succeeded" } } as ScenarioCall;
      }
      return { action, durationMs: 0, summary: "events", result: { status: "succeeded", source: { queryIds: ["events"] },
        events: [], readThroughEventId: 0, remainingEventCount: 0 } } as ScenarioCall;
    } });
  const added = listenersAddedSince(bot);
  const addedToClient = listenersAddedSince(bot._client);
  const hit = () => harness.combat.hurtBot(0.6, zombieId);
  const start = () => run(signal ? { ...context, signal } : context);
  /** The first blow, then the wait until the flight is allowed. */
  const release = async () => {
    await clock.advance(3_000);
    hit();
    await clock.advance(RELEASED_MS);
    assert.equal(policy.retreat, true);
  };
  const nothingLeft = () => {
    for (const event of ["health", "death", "spawn"]) assert.equal(added(event), 0, `${event} listener left behind`);
    assert.equal(addedToClient("death_combat_event"), 0, "death_combat_event listener left behind");
    assert.equal(clock.pendingGlobalTimers(), 0, "a timer left behind");
  };
  const digOut = () => harness.world.setCell(PLUG, "air");
  return { clock, start, release, chats, policy, harness, hit, digOut, nothingLeft };
}

/** Whether `pending` has settled, for a case that reads it between two advances of the clock. */
function settledFlag(pending: Promise<unknown>): () => boolean {
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  return () => settled;
}

for (const rate of [20, 10]) {
  test(`${rate} tps, in a lane: the flight waits past the first blow, and reaching the clear distance in time passes`, async () => {
    const f = rig(rate);
    using _timers = f.clock.install();
    const pending = f.start();
    await f.clock.advance(3_000);
    assert.ok(f.chats.some((text) => text.startsWith("/summon minecraft:zombie 65.3 -60 1536.5 {")), f.chats.join("\n"));
    assert.equal(f.policy.retreat, false, "no flight before a hit");
    f.hit();
    await f.clock.advance(300);
    assert.equal(f.policy.retreat, false, "allowed at once, the flight would dig out before the next blow");
    await f.clock.advance(RELEASED_MS);
    assert.equal(f.policy.retreat, true);
    f.hit();
    f.digOut();
    f.harness.bot.entity.position.z += 20;
    const result = await f.clock.settle(pending, 30_000);
    assert.equal(result.status, "succeeded", result.detail ?? "");
    const detail = JSON.parse(result.detail ?? "{}") as { separated: boolean; hitsDuringEscape: number; plug: string };
    assert.deepEqual([detail.separated, detail.hitsDuringEscape, detail.plug], [true, 1, "air"]);
    f.nothingLeft();
  });

  // The bound counts server ticks: the same count is 10 s of fake time at 20 tps and 20 s at 10 tps.
  test(`${rate} tps: a bot still in the pocket after the bound fails, not before it`, async () => {
    const f = rig(rate);
    using _timers = f.clock.install();
    const pending = f.start();
    const settled = settledFlag(pending);
    await f.release();
    f.hit();
    await f.clock.advance((WITHIN_TICKS / rate) * 1_000 - RELEASED_MS - 2_000);
    assert.equal(settled(), false, "2 s of fake time before the bound");
    const result = await f.clock.settle(pending, 30_000);
    assert.equal(result.status, "failed", result.detail ?? "");
    assert.match(result.detail ?? "", /"separated":false/u);
    f.nothingLeft();
  });

  test(`${rate} tps: reaching the clear distance just after the bound fails`, async () => {
    const f = rig(rate);
    using _timers = f.clock.install();
    const pending = f.start();
    await f.release();
    f.hit();
    await f.clock.advance((WITHIN_TICKS / rate) * 1_000 - RELEASED_MS + 500);
    f.harness.bot.entity.position.z += 20;
    const result = await f.clock.settle(pending, 30_000);
    assert.equal(result.status, "failed", result.detail ?? "");
    assert.match(result.detail ?? "", /^\{"separated":true/u);
    f.nothingLeft();
  });
}

const BLOWS_THAT_DO_NOT_COUNT: readonly (readonly [string, (f: ReturnType<typeof rig>) => void])[] = [
  ["no blow after the flight was allowed", () => {}],
  ["a blow after the stone is gone", (f) => { f.digOut(); f.hit(); }],
  ["a loss of health on magma", (f) => {
    f.harness.world.setCell(MAGMA, "magma_block");
    f.harness.bot.entity.position.x -= 1;
    f.hit();
  }],
];
for (const [name, after] of BLOWS_THAT_DO_NOT_COUNT) {
  test(`${name}: the run proves nothing and fails`, async () => {
    const f = rig(20);
    using _timers = f.clock.install();
    const pending = f.start();
    await f.release();
    after(f);
    f.digOut();
    f.harness.bot.entity.position.z += 20;
    const result = await f.clock.settle(pending, 30_000);
    assert.equal(result.status, "failed", result.detail ?? "");
    assert.match(result.detail ?? "", /^not exercised/u);
    f.nothingLeft();
  });
}

test("the pocket is left behind at the clear distance, not a step before", async () => {
  const f = rig(20);
  using _timers = f.clock.install();
  const pending = f.start();
  const settled = settledFlag(pending);
  await f.release();
  f.hit();
  f.digOut();
  // The zombie is 0.8 beside the bot: 15.8 along the gallery is 15.82 from it, 16.1 is 16.12.
  f.harness.bot.entity.position.z += 15.8;
  await f.clock.advance(1_000);
  assert.equal(settled(), false, "15.82 blocks is inside the clear range");
  f.harness.bot.entity.position.z += 0.3;
  const result = await f.clock.settle(pending, 30_000);
  assert.equal(result.status, "succeeded", result.detail ?? "");
  f.nothingLeft();
});

// A dead bot respawns far from the zombie: it must neither pass as out nor be waited for.
for (const away of [true, false]) {
  test(`a death ends the run as failed${away ? ", though the bot then reads as far away" : " at once"}`, async () => {
    const f = rig(20);
    using _timers = f.clock.install();
    const pending = f.start();
    const settled = settledFlag(pending);
    await f.release();
    f.hit();
    f.harness.bot.emit("death");
    if (away) f.harness.bot.entity.position.z += 20;
    await f.clock.advance(1_000);
    assert.equal(settled(), true);
    const result = await pending;
    assert.equal(result.status, "failed", result.detail ?? "");
    assert.match(result.detail ?? "", /"deaths":1/u);
    f.nothingLeft();
  });
}

test("a zombie that never hits fails the run by that name", async () => {
  const f = rig(20);
  using _timers = f.clock.install();
  const rejected = assert.rejects(f.start(), /the zombie never hit the actor/u);
  await f.clock.advance(20_000);
  await rejected;
  f.nothingLeft();
});

const STOPPED: readonly (readonly [string, RegExp, (f: ReturnType<typeof rig>) => Promise<void>])[] = [
  ["before the first blow", /clock stood still before the first blow/u, (f) => f.clock.advance(3_000)],
  ["during the escape", /clock stood still during the escape/u, async (f) => { await f.release(); f.hit(); }],
];
for (const [name, message, reach] of STOPPED) {
  test(`a server clock stopped ${name} fails the run by that name`, async () => {
    const f = rig(20);
    using _timers = f.clock.install();
    const rejected = assert.rejects(f.start(), message);
    await reach(f);
    f.harness.server.stop();
    await f.clock.advance(40_000);
    await rejected;
    f.nothingLeft();
  });
}

test("an aborted run leaves no listener and no timer", async () => {
  const controller = new AbortController();
  const f = rig(20, controller.signal);
  using _timers = f.clock.install();
  const rejected = assert.rejects(f.start(), /called off/u);
  await f.release();
  controller.abort(new Error("called off"));
  await f.clock.advance(0);
  await rejected;
  f.nothingLeft();
});
