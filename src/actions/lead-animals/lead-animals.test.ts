/**
 * `lead_animals` on the shared fake bot: animals led to a point by the food held in the main hand, in legs with a wait for the followers after
 * each (facts `animal-farm.md` "Tempt and follow": the follower keeps 2.11 blocks, walks 0.087 to 0.151 blocks a server tick, comes from 10 blocks,
 * stops when the food leaves the hand). The fake's tempt answer moves the cows (`fake-bot-tempt.ts`); a walk is a navigation double that moves the
 * bot along a straight line at the body's own pace of 4.317 blocks a second, which is 4.317 / tps blocks a server tick: the client ticks 20 a second
 * whatever the server rate, so at 10 tps the bot walks twice as far in a server tick as at 20. Every `lead()` checks, when its test ends, that no
 * listener of the call is left on the bot or its client and that no timer is pending (test-writing T6).
 */
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { createMovements, type NavigationRuntime, type PlannedStep } from "../../navigation/index.js";
import { createEquipAction } from "../equip/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { AGE_PACKET_TICKS, SERVER_CLOCK_STOPPED_MS, serverPacedWallMs } from "../../world/world-age.js";
import { type FakeBotOptions, type FakeHarness, createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { createLeadAnimalsAction, formatLeadAnimalsResult, followsAfterWait, leadAnimals, legTarget, waitForFollowers } from "./lead-animals.js";
import { FOLLOW_NEAR, FOLLOW_PROGRESS, FOLLOW_WAIT, LEAD_LEG, TEMPT_RANGE } from "./lead-constants.js";
import { leadAnimalsResultSchema, parseLeadAnimalsRequest, type LeadAnimalsResult } from "./contract.js";

const COW_TYPE = minecraftData("1.21.4").entitiesByName.cow!.id;
const COW_A = 10;
const COW_B = 11;
const COW_C = 12;
const HOME = new Vec3(0.5, 64, 0.5);
const RATES = [20, 10] as const;
/** The body's own walking pace in blocks a second (sprint off); the client ticks 20 a second whatever the server rate. */
const WALK_SPEED = 4.317;
/** Every call is settled within this much fake time. */
const SETTLE_MS = 600_000;
/** A fake-clock look takes slack past a stall bound. */
const LOOK_SLACK_MS = 200;
/**
 * The world age a leg wait ends at, counted from the packet age it started from: a server-paced budget of FOLLOW_WAIT ticks started on a packet's age ends at the first
 * age packet at or past that age + FOLLOW_WAIT + AGE_PACKET_TICKS (`server-paced.ts` `pacedDeadline`: the origin is the packet age, so it is never early).
 */
const WAIT_END_TICKS = FOLLOW_WAIT + AGE_PACKET_TICKS;

const cowAt = (x: number, z = 0.5, extra: Record<string, unknown> = {}) => ({ name: "cow", entityType: COW_TYPE, position: new Vec3(x, 64, z), ...extra });
/** Two cows behind the bot at the stand-off's distance, as a lead starts after the food is shown. */
const TWO_COWS: NonNullable<FakeBotOptions["entities"]> = { [COW_A]: cowAt(-1.5, 0.5), [COW_B]: cowAt(-1.5, 2.5) };

/** A walk the double made: where it went, and what the fake held at its start. */
interface Leg {
  readonly target: Vec3;
  readonly startAge: number;
  readonly startedBeside: readonly number[];
  /** The followers the call counted when the leg started. */
  readonly followedAtStart: number | null;
  /** The item in the main hand when the leg started. */
  readonly heldAtStart: string | null;
  readonly movements: { readonly allowSprinting: boolean; readonly allowDigging: boolean };
  readonly admission: Parameters<NavigationRuntime["navigate"]>[0]["routeAdmission"];
}

interface Lead extends Disposable {
  readonly harness: FakeHarness;
  readonly navigation: NavigationRuntime;
  readonly legs: Leg[];
  /** Replace the walk of the nth leg (from 0): a route that stops, or one that takes no time. */
  readonly routes: Map<number, (options: Parameters<NavigationRuntime["navigate"]>[0]) => ReturnType<NavigationRuntime["navigate"]>>;
  /** The double's own walk, for a scripted route that goes on after its own step. */
  walkOn(options: Parameters<NavigationRuntime["navigate"]>[0]): ReturnType<NavigationRuntime["navigate"]>;
  /** What the running call last said of itself. */
  progress(): { readonly checkpoint: { readonly phase: string; readonly followed: number; readonly lost: number } } | null;
  advance(ticks: number): Promise<void>;
  run(input: Record<string, unknown>, signal?: AbortSignal): Promise<LeadAnimalsResult & { readonly error: string }>;
}

interface LeadOptions extends FakeBotOptions {
  readonly tps?: number;
  /** Every walk completes at once and the bot stays where it is: a route that ends without bringing the bot nearer. */
  readonly still?: boolean;
}

/** `using f = lead(...)`: the fake clock is installed until the test body ends, then nothing of the call may be left. */
function lead(options: LeadOptions = {}): Lead {
  const { tps = 20, still = false, ...botOptions } = options;
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const harness = createFakeBot({ clock, position: HOME, carried: { wheat: 4, dirt: 2 }, entities: TWO_COWS, server: { ticksPerSecond: tps }, ...botOptions });
  createMovements(harness.bot);
  const addedOnBot = listenersAddedSince(harness.bot);
  const addedOnClient = listenersAddedSince(harness.bot._client);
  const legs: Leg[] = [];
  const routes: Lead["routes"] = new Map();
  const cowsGaps = (): number[] =>
    Object.values(harness.bot.entities).filter((entity) => entity.name === "cow").map((cow) => Math.hypot(cow.position.x - harness.bot.entity.position.x, cow.position.z - harness.bot.entity.position.z));
  const tickMs = 1_000 / tps;
  let progress: () => { readonly checkpoint: { readonly phase: string; readonly followed: number; readonly lost: number } } | null = () => null;
  /** The cell centre a leg's near goal of range 1 asks for, read from the goal's own revision (`near:x,y,z:1`). */
  const targetOf = (goal: Parameters<NavigationRuntime["navigate"]>[0]["goal"]): Vec3 => {
    const revision = (goal.resolve(undefined as never) as { revision: string }).revision;
    const [, x, y, z] = /^near:(-?\d+),(-?\d+),(-?\d+):1$/u.exec(revision) ?? [];
    assert.ok(x !== undefined, `a near goal of range 1, not ${revision}`);
    return new Vec3(Number(x) + 0.5, Number(y), Number(z) + 0.5);
  };
  const walkOn: NavigationRuntime["navigate"] = async (walkOptions) => {
    const target = targetOf(walkOptions.goal);
    const policy = walkOptions.movements as unknown as Leg["movements"];
    legs.push({ target, startAge: harness.server.gameTime, startedBeside: cowsGaps(), followedAtStart: progress()?.checkpoint.followed ?? null, heldAtStart: harness.bot.heldItem?.name ?? null, movements: { allowSprinting: policy.allowSprinting, allowDigging: policy.allowDigging }, admission: walkOptions.routeAdmission });
    const scripted = routes.get(legs.length - 1);
    if (scripted !== undefined) return scripted(walkOptions);
    if (still) return { status: "completed", elapsedMs: 0 };
    return await walkTo(walkOptions, target);
  };
  const walkTo = async (walkOptions: Parameters<NavigationRuntime["navigate"]>[0], target: Vec3): ReturnType<NavigationRuntime["navigate"]> => {
    const { bot } = harness;
    const step = WALK_SPEED / tps;
    while (bot.entity.position.distanceTo(target) > 1e-9) {
      walkOptions.signal?.throwIfAborted();
      const left = target.minus(bot.entity.position);
      const length = Math.min(step, left.norm());
      bot.entity.position.add(left.scaled(length / left.norm()));
      await new Promise<void>((resolve) => setTimeout(resolve, tickMs));
    }
    return { status: "completed", elapsedMs: 0 };
  };
  const navigation = { navigate: walkOn } as unknown as NavigationRuntime;
  const self: Lead = {
    harness, navigation, legs, routes,
    walkOn: (walkOptions) => walkTo(walkOptions, targetOf(walkOptions.goal)),
    progress: () => progress(),
    [Symbol.dispose]: () => {
      try {
        for (const event of ["entitySpawn", "entityUpdate", "entityGone", "physicsTick", "time"]) assert.equal(addedOnBot(event), 0, `${event} listeners left`);
        assert.equal(addedOnClient("entity_status"), 0, "entity_status listeners left");
        assert.equal(clock.pendingGlobalTimers(), 0, "timers left");
      } finally {
        installed[Symbol.dispose]();
      }
    },
    advance: (ticks) => clock.advance((ticks * 1_000) / tps),
    run: async (input, signal) => {
      const request = parseLeadAnimalsRequest(harness.bot, input);
      const context = { signal, observeProgress: (read: unknown) => { progress = read as typeof progress; } };
      const settled: LeadAnimalsResult = await clock.settle(leadAnimals(harness.bot, navigation, request, context as never), SETTLE_MS);
      return { ...settled, error: "error" in settled ? settled.error : "" };
    },
  };
  return self;
}

const cow = (f: Lead, id: number) => f.harness.bot.entities[id]!;
const gapOf = (f: Lead, id: number) => Math.hypot(cow(f, id).position.x - f.harness.bot.entity.position.x, cow(f, id).position.z - f.harness.bot.entity.position.z);
const here = (f: Lead) => f.harness.bot.entity.position;
const TO = { x: 12, y: 64, z: 0 };

test("the constants are the facts row's values (animal-farm.md, plan b1d): a changed value asks for a new measurement", () => {
  assert.equal(FOLLOW_NEAR, 3.11);
  assert.equal(FOLLOW_WAIT, 60);
  assert.equal(LEAD_LEG, 5);
  assert.equal(TEMPT_RANGE, 10.05);
});

// ---- admission, before the body is taken ----------------------------------------------------------------------------------------------------

const BOX = { min: { x: 0, y: 64, z: 10 }, max: { x: 4, y: 64, z: 14 } };
/** The ring of that box: x -1 or 5, or z 9 or 15. */
const gateAt = (x: number, z: number) => ({ x, y: 64, z });
const parse = (input: unknown) => parseLeadAnimalsRequest(createFakeBot({ carried: { wheat: 4 } }).bot, input);
const UNAVAILABLE = /into a pen is not available yet/u;

test("unknown key refused before the body", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, speed: 2 }), /speed/u);
  const action = createLeadAnimalsAction(createFakeBot({ carried: { wheat: 4 } }).bot, { navigate: () => assert.fail("the body ran") } as unknown as NavigationRuntime);
  assert.throws(() => action.parse({ animal: "cow", to: TO, speed: 2 }), /speed/u);
});

test("a fractional or missing `to` is refused", () => {
  assert.throws(() => parse({ animal: "cow", to: { x: 1.5, y: 64, z: 0 } }));
  assert.throws(() => parse({ animal: "cow" }));
});

test("an unknown kind, a hostile one and a non-animal are refused", () => {
  assert.throws(() => parse({ animal: "cowz", to: TO }), /Unknown entity type cowz/u);
  assert.throws(() => parse({ animal: "zombie", to: TO }), /zombie is not a farm animal kind/u);
});

test("food not in the tag refused, a kind with no food tag refused, a food of the tag accepted", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, food: "dirt" }), /dirt is not food cow eats \(wheat\)/u);
  assert.throws(() => parse({ animal: "cow", to: TO, food: "no_such_item" }), /Unknown item no_such_item/u);
  assert.throws(() => parse({ animal: "mooshroom", to: TO }), /no item tag says what mooshroom eats/u);
  assert.equal(parse({ animal: "cow", to: TO, food: "wheat" }).food, "wheat");
});

test("gates and box come together or not at all", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, box: BOX }), /gates and box go together/u);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9)] }), /gates and box go together/u);
});

test("malformed box refused before the body", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9)], box: { min: { x: 4, y: 64, z: 10 }, max: { x: 0, y: 64, z: 14 } } }), /box min .* exceeds its max/u);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9)], box: { min: { x: 0.5, y: 64, z: 10 }, max: { x: 4, y: 64, z: 14 } } }));
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [], box: BOX }));
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9), gateAt(3, 9), gateAt(4, 9)], box: BOX }));
});

test("a gate off the ring refused, a gate on the ring accepted up to the pen's own answer", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 11)], box: BOX }), /gate at 2 64 11 is not on the box's ring/u);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 8)], box: BOX }), /gate at 2 64 8 is not on the box's ring/u);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9)], box: BOX }), UNAVAILABLE);
});

test("a gate on a corner refused, the cell beside the corner accepted", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(-1, 9)], box: BOX }), /gate at -1 64 9 is on a corner of the box's ring/u);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(5, 15)], box: BOX }), /is on a corner/u);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(0, 9)], box: BOX }), UNAVAILABLE);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(5, 14)], box: BOX }), UNAVAILABLE);
});

test("two gates not side by side refused: apart, on two sides, or the same cell", () => {
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(1, 9), gateAt(3, 9)], box: BOX }), /two gates must be side by side on one side/u);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9), gateAt(5, 12)], box: BOX }), /two gates must be side by side on one side/u);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9), gateAt(2, 9)], box: BOX }), /two gates must be side by side on one side/u);
  assert.throws(() => parse({ animal: "cow", to: TO, gates: [gateAt(2, 9), gateAt(3, 9)], box: BOX }), UNAVAILABLE);
});

test("`to` inside the box refused", () => {
  assert.throws(() => parse({ animal: "cow", to: { x: 2, y: 64, z: 12 }, gates: [gateAt(2, 9)], box: BOX }), /to 2 64 12 is inside the box/u);
});

// ---- the walk, its legs and its wait --------------------------------------------------------------------------------------------------------

test("a walk of 5 blocks is one leg, 5.01 two: the leg's end is the point LEAD_LEG along the way", () => {
  assert.deepEqual(legTarget(new Vec3(0.5, 64, 0.5), { x: 5, y: 64, z: 0 }), { cell: { x: 5, y: 64, z: 0 }, last: true });
  const farther = legTarget(new Vec3(0.49, 64, 0.5), { x: 5, y: 64, z: 0 });
  assert.equal(farther.last, false);
  assert.deepEqual(farther.cell, { x: 5, y: 64, z: 0 });
  assert.deepEqual(legTarget(new Vec3(0.5, 64, 0.5), { x: 12, y: 64, z: 0 }), { cell: { x: 5, y: 64, z: 0 }, last: false });
  assert.deepEqual(legTarget(new Vec3(5.5, 64, 0.5), { x: 12, y: 64, z: 0 }), { cell: { x: 10, y: 64, z: 0 }, last: false });
  assert.deepEqual(legTarget(new Vec3(10.5, 64, 0.5), { x: 12, y: 64, z: 0 }), { cell: { x: 12, y: 64, z: 0 }, last: true });
});

test("followsAfterWait: near counts, progress of FOLLOW_PROGRESS counts, less does not", () => {
  assert.equal(followsAfterWait(FOLLOW_NEAR, FOLLOW_NEAR), true);
  assert.equal(followsAfterWait(FOLLOW_NEAR + 0.01, FOLLOW_NEAR + 0.01), false);
  assert.equal(followsAfterWait(8, 8 - FOLLOW_PROGRESS), true);
  assert.equal(followsAfterWait(8, 8 - FOLLOW_PROGRESS + 0.01), false);
  assert.equal(followsAfterWait(8, 9), false);
});

for (const tps of RATES) {
  const rate = `at ${tps} tps`;

  test(`two cows follow to the point in three legs, each leg starting with both within FOLLOW_NEAR ${rate}`, async () => {
    using f = lead({ tps });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "succeeded");
    assert.deepEqual([result.followed, result.lost, result.inside, result.gateOpen, result.food], [2, 0, 0, null, "wheat"]);
    assert.equal(formatLeadAnimalsResult(result), "led 2 cow to 12 64 0 (0 lost)");
    assert.deepEqual(f.legs.map((leg) => [leg.target.x, leg.target.z]), [[5.5, 0.5], [10.5, 0.5], [12.5, 0.5]]);
    for (const leg of f.legs) assert.deepEqual(leg.movements, { allowSprinting: false, allowDigging: false }, "no sprint, no dig on every leg");
    for (const leg of f.legs.slice(1)) assert.ok(leg.startedBeside.every((gap) => gap <= FOLLOW_NEAR), `a leg started with the cows ${leg.startedBeside.map((g) => g.toFixed(2))} behind`);
    assert.ok(here(f).distanceTo(new Vec3(12.5, 64, 0.5)) <= 1, "the bot stands at the point");
    assert.ok(gapOf(f, COW_A) <= FOLLOW_NEAR && gapOf(f, COW_B) <= FOLLOW_NEAR, "both cows came with it");
    assert.equal(f.harness.bot.heldItem?.name, "wheat", "the food is still held");
    const { error: _noError, ...receipt } = result;
    assert.deepEqual(leadAnimalsResultSchema.safeParse(receipt).success, true);
  });

  test(`a wall-bound cow ends the wait on FOLLOW_WAIT: the next leg starts ${WAIT_END_TICKS} world ticks after the one before ended ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const result = await f.run({ animal: "cow", to: TO });
    const starts = f.legs.map((leg) => leg.startAge);
    assert.ok(f.legs.length >= 2);
    // The walk of a leg is 5 blocks at 4.317 / tps blocks a server tick; the wait after it ends on the bound, as the walled cow never comes.
    const walkTicks = Math.ceil(5 / (WALK_SPEED / tps));
    const gap = starts[1]! - starts[0]!;
    // The wait starts at the client's last age packet (up to 19 ticks before the server's age) and ends at the first packet at or past that + WAIT_END_TICKS.
    assert.ok(gap >= walkTicks + WAIT_END_TICKS - (AGE_PACKET_TICKS - 1) && gap <= walkTicks + WAIT_END_TICKS + AGE_PACKET_TICKS, `leg 2 started ${gap} ticks after leg 1: ${walkTicks} walking + the wait of ${WAIT_END_TICKS}`);
    assert.equal(result.status, "succeeded");
  });

  test(`one stops: a cow in a closed ring is dropped after two waits without progress, the other is led ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "succeeded");
    assert.deepEqual([result.followed, result.lost], [1, 1]);
    assert.equal(formatLeadAnimalsResult(result), "led 1 cow to 12 64 0 (1 lost)");
    assert.ok(gapOf(f, COW_A) <= FOLLOW_NEAR, "the free cow came");
    assert.ok(gapOf(f, COW_B) > TEMPT_RANGE - 1, "the walled one stayed");
  });

  test(`a cow behind a wall within range is counted followed after the first wait and dropped after the second ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.lost, 1);
    // The count each leg started with: both at the first leg, both at the second (one wait without progress is not two), one at the third.
    assert.deepEqual(f.legs.map((leg) => leg.followedAtStart), [2, 2, 1]);
  });

  test(`all lost: the one cow stops, the call ends where the bot stands with the exact text ${rate}`, async () => {
    using f = lead({ tps, entities: { [COW_A]: cowAt(-1.5, 2.5) }, cells: fenceRing(-1.5, 2.5) });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "failed");
    assert.equal(result.error, `[LEAD_ALL_LOST] the cow stopped following at ${Math.floor(here(f).x)} ${Math.floor(here(f).y)} ${Math.floor(here(f).z)}; 1 lost`);
    assert.deepEqual([result.followed, result.lost], [0, 1]);
    assert.ok(here(f).x < 12, "the walk stopped short of the point");
  });

  test(`an unloaded follower is dropped, the other is led ${rate}`, async () => {
    using f = lead({ tps });
    f.routes.set(1, async (options) => {
      f.harness.entities.remove(COW_B);
      return await f.walkOn(options);
    });
    const result = await f.run({ animal: "cow", to: TO });
    assert.deepEqual([result.status, result.followed, result.lost], ["succeeded", 1, 1]);
  });

  test(`a cow beyond TEMPT_RANGE after a wait is lost ${rate}`, async () => {
    using f = lead({ tps });
    f.routes.set(0, async () => {
      here(f).set(5.5 + TEMPT_RANGE, 64, 0.5);
      return { status: "completed", elapsedMs: 0 };
    });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "failed");
    assert.match(result.error, /\[LEAD_ALL_LOST\]/u);
    assert.equal(result.lost, 2);
  });

  test(`waitForFollowers ends near at FOLLOW_NEAR with no wait, not near at FOLLOW_NEAR + 0.01, and ends at the world age ${WAIT_END_TICKS} later ${rate}`, async () => {
    using f = lead({ tps, position: new Vec3(0, 64, 0), entities: { [COW_A]: cowAt(FOLLOW_NEAR, 0) } });
    await f.harness.bot.equip(f.harness.bot.registry.itemsByName.dirt!.id, "hand");
    const near = await f.harness.clock.settle(waitForFollowers(f.harness.bot, [cow(f, COW_A)], undefined), SETTLE_MS);
    assert.deepEqual({ near: near.near, ticks: near.ticks }, { near: true, ticks: 0 });
    cow(f, COW_A).position.set(FOLLOW_NEAR + 0.01, 64, 0);
    const before = f.harness.bot.time.age;
    assert.equal(before % AGE_PACKET_TICKS, 0, "the wait starts on a packet's age");
    const late = await f.harness.clock.settle(waitForFollowers(f.harness.bot, [cow(f, COW_A)], undefined), SETTLE_MS);
    assert.deepEqual({ near: late.near, ticks: late.ticks }, { near: false, ticks: WAIT_END_TICKS });
    assert.equal(f.harness.bot.time.age - before, WAIT_END_TICKS, "world age moved by exactly the packet-origin budget (the fake's age comes in jumps of 20)");
  });

  test(`waitForFollowers ends near as soon as the cow arrives, before the bound ${rate}`, async () => {
    using f = lead({ tps, entities: { [COW_A]: cowAt(-6.5) } });
    await f.harness.bot.equip(f.harness.bot.registry.itemsByName.wheat!.id, "hand");
    const waited = await f.harness.clock.settle(waitForFollowers(f.harness.bot, [cow(f, COW_A)], undefined), SETTLE_MS);
    assert.equal(waited.near, true);
    assert.ok(waited.ticks > 0 && waited.ticks < WAIT_END_TICKS, `${waited.ticks} ticks`);
  });

  test(`a stopped server ends a leg wait on the stall backstop, the world age still: the call ends with its receipt ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    f.routes.set(0, async () => {
      f.harness.server.stop();
      here(f).set(5.5, 64, 0.5);
      return { status: "completed", elapsedMs: 0 };
    });
    const started = f.harness.clock.now();
    const age = f.harness.server.gameTime;
    const result = await f.run({ animal: "cow", to: TO });
    const waited = f.harness.clock.now() - started;
    assert.equal(result.status, "failed");
    assert.match(result.error, /^\[LEAD_SERVER_STALLED\] the server's clock stopped at 5 64 0; 2 following/u);
    assert.equal(f.harness.server.gameTime, age, "the world age did not move");
    // The wait's own backstop: 3 x (FOLLOW_WAIT + 20 ticks) at 50 ms, which is before the 20 s still-age bound (`serverPacedWallMs`).
    const bound = serverPacedWallMs(FOLLOW_WAIT);
    assert.ok(bound < SERVER_CLOCK_STOPPED_MS);
    assert.ok(waited >= bound - LOOK_SLACK_MS && waited <= bound + LOOK_SLACK_MS, `ended ${waited} ms after the stop, the backstop is ${bound}`);
    assert.equal(f.legs.length, 1, "no leg started after it");
  });

  test(`cancel mid-leg: a receipt with what it holds, the body free, nothing left ${rate}`, async () => {
    using f = lead({ tps });
    const cancel = new AbortController();
    // The cancel comes 5 server ticks into the first leg's walk: 1.1 blocks at 20 tps, 2.2 at 10.
    f.routes.set(0, async (options) => {
      setTimeout(() => cancel.abort(new Error("cancelled by the model")), (5 * 1_000) / tps);
      return await f.walkOn(options);
    });
    const result = await f.run({ animal: "cow", to: TO }, cancel.signal);
    assert.equal(result.status, "cancelled");
    assert.match(result.error, /cancelled by the model; 2 following/u);
    assert.equal(result.food, "wheat");
    assert.ok(here(f).x > 0.5 && here(f).x < 5.5, "it stopped inside the first leg");
  });

  test(`a reflex takes the body during the second leg's walk: the receipt as it stands ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const stop = new AbortController();
    f.routes.set(1, async () => {
      stop.abort(new Error("reflex takeover"));
      return { status: "stopped", reason: "cancelled", elapsedMs: 0 };
    });
    const result = await f.run({ animal: "cow", to: TO }, stop.signal);
    assert.equal(result.status, "cancelled");
    assert.match(result.error, /reflex takeover; 2 following/u);
    assert.equal(f.legs.length, 2);
  });

  test(`cancel during the wait after a leg ends the wait and the call ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const cancel = new AbortController();
    const pending = f.run({ animal: "cow", to: TO }, cancel.signal);
    const waitStarts = Math.ceil(5 / (WALK_SPEED / tps)) + 5;
    await f.advance(waitStarts);
    cancel.abort(new Error("cancelled in the wait"));
    const result = await pending;
    assert.equal(result.status, "cancelled");
    assert.equal(f.legs.length, 1, "the second leg did not start");
  });

  test(`next action from the end state (food held, animals following): a second lead runs to its end, and the equip action to dirt stands the cows ${rate}`, async () => {
    using f = lead({ tps });
    const first = await f.run({ animal: "cow", to: TO });
    assert.equal(first.status, "succeeded");
    assert.equal(f.harness.bot.heldItem?.name, "wheat", "the end state: the food is held with the animals following");
    const second = await f.run({ animal: "cow", to: { x: 18, y: 64, z: 0 } });
    assert.deepEqual([second.status, second.followed, second.lost], ["succeeded", 2, 0]);
    const equip = createEquipAction(f.harness.bot);
    const equipped = await f.harness.clock.settle(equip.begin(equip.parse({ items: [{ item_name: "dirt" }] }), new AbortController().signal, () => {})({}), SETTLE_MS);
    assert.equal(equipped.status, "succeeded");
    const placed = cow(f, COW_A).position.clone();
    await f.advance(120);
    // The fake stops a follower at the next tick when the food leaves the hand; the real one stopped 6 of 6 within 19 ticks at 20 tps and 5 of 6 at 10 (facts `animal-farm.md` "Tempt and follow", `stop dirt`).
    assert.ok(placed.distanceTo(cow(f, COW_A).position) < 0.001, "the cow stands once the food left the hand");
  });

  test(`a walk of one leg ends with a cow that made no progress counted lost, not followed ${rate}`, async () => {
    using f = lead({ tps, cells: fenceRing(-1.5, 2.5) });
    const result = await f.run({ animal: "cow", to: { x: 4, y: 64, z: 0 } });
    assert.equal(f.legs.length, 1);
    assert.deepEqual([result.status, result.followed, result.lost], ["succeeded", 1, 1]);
    assert.equal(formatLeadAnimalsResult(result), "led 1 cow to 4 64 0 (1 lost)");
  });

  test(`after a wait a cow at TEMPT_RANGE is kept and one TEMPT_RANGE + 0.01 away is lost ${rate}`, async () => {
    using f = lead({ tps, position: new Vec3(0, 64, 0), entities: { [COW_A]: cowAt(-3, 0), [COW_B]: cowAt(-3, 2) } });
    f.routes.set(0, async () => {
      // The food leaves the hand so the cows stand where the test puts them.
      await f.harness.bot.equip(f.harness.bot.registry.itemsByName.dirt!.id, "hand");
      cow(f, COW_A).position.set(-TEMPT_RANGE, 64, 0);
      cow(f, COW_B).position.set(-TEMPT_RANGE - 0.01, 64, 0);
      return { status: "completed", elapsedMs: 0 };
    });
    await f.run({ animal: "cow", to: TO });
    assert.equal(f.legs[1]!.followedAtStart, 1, "the cow at the range is still counted, the one past it is not");
  });

  test(`a follower that came FOLLOW_PROGRESS nearer over a wait is kept, one that came less is dropped at its second wait ${rate}`, async () => {
    using f = lead({ tps, position: new Vec3(0, 64, 0), entities: { [COW_A]: cowAt(-8, 0), [COW_B]: cowAt(-8, 0) } });
    const dirt = f.harness.bot.registry.itemsByName.dirt!.id;
    for (const leg of [0, 1]) {
      f.routes.set(leg, async () => {
        await f.harness.bot.equip(dirt, "hand");
        if (leg === 0) {
          // 5 server ticks into the first wait: A comes 1 block nearer (8 - 7 = FOLLOW_PROGRESS), B 0.99.
          setTimeout(() => {
            cow(f, COW_A).position.set(-8 + FOLLOW_PROGRESS, 64, 0);
            cow(f, COW_B).position.set(-8 + FOLLOW_PROGRESS - 0.01, 64, 0);
          }, (5 * 1_000) / tps);
        }
        return { status: "completed", elapsedMs: 0 };
      });
    }
    await f.run({ animal: "cow", to: TO });
    assert.deepEqual(f.legs.slice(0, 3).map((leg) => leg.followedAtStart), [2, 2, 1], "A kept (progress 1 counts, then one stall), B dropped at its second wait");
  });

  test(`the food is held again at the start of every leg ${rate}`, async () => {
    using f = lead({ tps });
    f.routes.set(0, async (options) => {
      await f.harness.bot.equip(f.harness.bot.registry.itemsByName.dirt!.id, "hand");
      return await f.walkOn(options);
    });
    await f.run({ animal: "cow", to: TO });
    assert.deepEqual(f.legs.map((leg) => leg.heldAtStart), f.legs.map(() => "wheat"), "the dirt put in hand during leg 0 is swapped for the food before leg 1");
  });

  test(`routes that never bring the bot nearer end the call after the legs the walk needs plus two ${rate}`, async () => {
    using f = lead({ tps, still: true });
    const result = await f.run({ animal: "cow", to: TO });
    // 12 blocks at LEAD_LEG - LEAD_GOAL_RANGE = 4 a leg is 3 legs, and 2 more are allowed.
    assert.equal(f.legs.length, 5);
    assert.equal(result.status, "failed");
    assert.equal(result.error, "[LEAD_UNREACHABLE] could not walk to 12 64 0: 5 legs did not bring you there; 2 following, 0 lost");
  });
}

/** The cells of a one-cell fence ring around the 1x1 cell the point is in (so the animal at the point can never leave). */
function fenceRing(x: number, z: number): NonNullable<FakeBotOptions["cells"]> {
  const cells: Record<string, string> = {};
  const cx = Math.floor(x);
  const cz = Math.floor(z);
  for (let dx = -1; dx <= 1; dx += 1) for (let dz = -1; dz <= 1; dz += 1) if (dx !== 0 || dz !== 0) cells[`${cx + dx},64,${cz + dz}`] = "oak_fence";
  return cells;
}

// ---- refusals and stops ---------------------------------------------------------------------------------------------------------------------

test("no food: the call ends before any walk, naming what the kind eats", async () => {
  using f = lead({ carried: { dirt: 2, wheat_seeds: 3 } });
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.status, "failed");
  assert.equal(result.error, "[LEAD_NO_FOOD] you carry no food cow eats (wheat)");
  assert.equal(result.food, null);
  assert.equal(f.legs.length, 0);
});

for (const [name, entities, tail] of [
  ["the nearest cow's distance", { [COW_A]: cowAt(14.5) }, "the nearest is 14.0 away"],
  ["none loaded when no cow is", {}, "none loaded"],
  ["the gap is read in three dimensions: a cow 3 blocks off and 10 above is not near", { [COW_A]: cowAt(3.5, 0.5, { position: new Vec3(3.5, 74, 0.5) }) }, "the nearest is 10.4 away"],
] as const) {
  test(`none near: the text names the range and ${name}`, async () => {
    using f = lead({ entities });
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "failed");
    assert.equal(result.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; ${tail}`);
    assert.equal(f.legs.length, 0);
  });
}

test("a cow at TEMPT_RANGE is a follower, one just past it is not", async () => {
  using f = lead({ position: new Vec3(0, 64, 0), entities: { [COW_A]: cowAt(-TEMPT_RANGE, 0), [COW_B]: cowAt(-TEMPT_RANGE - 0.01, 0) } });
  // The bot walks to the cell beside it, towards the cows: the follower at the range's edge is never farther than it was.
  const result = await f.run({ animal: "cow", to: { x: -1, y: 64, z: -1 } });
  assert.equal(result.status, "succeeded");
  assert.equal(result.followed, 1, "only the cow within the range was counted");
});

test("an animal of another kind is no follower", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(-1.5), [COW_C]: { name: "pig", position: new Vec3(-1.5, 64, 2.5) } } });
  const result = await f.run({ animal: "cow", to: { x: 3, y: 64, z: 0 } });
  assert.equal(result.followed, 1);
});

test("an animal inside a protected region is not led; when only those are near the text counts them", async () => {
  using f = lead({ entities: { [COW_A]: cowAt(-1.5), [COW_B]: cowAt(-1.5, 2.5) } });
  setProtectedRegionsProvider(f.harness.bot, () => [{ regionId: 1, dimension: f.harness.bot.game.dimension, min: { x: -3, y: 60, z: 2 }, max: { x: 0, y: 70, z: 4 }, owner: "me", label: "pen" }]);
  const some = await f.run({ animal: "cow", to: { x: 3, y: 64, z: 0 } });
  assert.equal(some.followed, 1, "the penned cow is not counted (the game's cow still comes for the food: only the call's count and the receipt change)");
  setProtectedRegionsProvider(f.harness.bot, () => [{ regionId: 1, dimension: f.harness.bot.game.dimension, min: { x: -3, y: 60, z: -3 }, max: { x: 0, y: 70, z: 4 }, owner: "me", label: "pen" }]);
  const none = await f.run({ animal: "cow", to: { x: 3, y: 64, z: 0 } });
  assert.equal(none.error, `[LEAD_NONE_NEAR] no cow within ${TEMPT_RANGE} blocks; none loaded (2 inside protected areas)`);
});

test("food named by the call is the one held; the first carried food of the tag otherwise", async () => {
  using f = lead({ carried: { wheat: 2, dirt: 1 }, entities: { [COW_A]: cowAt(-1.5) } });
  const result = await f.run({ animal: "cow", to: { x: 3, y: 64, z: 0 }, food: "wheat" });
  assert.equal(result.food, "wheat");
  assert.equal(f.harness.bot.heldItem?.name, "wheat");
});

test("the food leaving the inventory mid-walk ends the call with the text and the receipt", async () => {
  using f = lead();
  f.routes.set(0, async () => {
    for (const item of f.harness.bot.inventory.items()) if (item.name === "wheat") f.harness.inventory.tossStack(item);
    here(f).set(5.5, 64, 0.5);
    return { status: "completed", elapsedMs: 0 };
  });
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.status, "failed");
  assert.match(result.error, /^\[LEAD_NO_FOOD\] the wheat left your inventory; 2 following, 0 lost/u);
});

for (const [what, leg, reason, goal] of [["a route that stops", 1, "no path", "10 64 0"], ["a death during a leg", 0, "bot died", "5 64 0"]] as const) {
  test(`${what}: the call ends with the route's reason and the receipt`, async () => {
    using f = lead();
    f.routes.set(leg, async () => ({ status: "stopped", reason, elapsedMs: 0 }));
    const result = await f.run({ animal: "cow", to: TO });
    assert.equal(result.status, "failed");
    assert.equal(result.error, `[LEAD_UNREACHABLE] could not walk to ${goal}: ${reason}; 2 following, 0 lost`);
  });
}

// ---- the detour limit -----------------------------------------------------------------------------------------------------------------------

/** A route of `blocks` blocks east from the cell (x 0), as the admission reads its steps. */
const stepsOf = (blocks: number): PlannedStep[] => [{ from: { x: 0, y: 64, z: 0 }, to: { x: blocks, y: 64, z: 0 } } as unknown as PlannedStep];

test("a detour longer than twice the straight way is refused with the text, at the boundary", async () => {
  using f = lead();
  f.routes.set(0, async () => ({ status: "completed", elapsedMs: 0 }));
  await f.run({ animal: "cow", to: { x: 5, y: 64, z: 0 } });
  const admission = f.legs[0]!.admission!()!;
  const world = undefined as never;
  const start = { x: 0, y: 64, z: 0 };
  assert.equal(admission.check({ start, steps: stepsOf(10) }, world), null, "twice the straight way is admitted");
  assert.equal(admission.check({ start, steps: stepsOf(10.01) }, world), "[LEAD_DETOUR] the way to 5 64 0 is 10.0 blocks round; the animals cannot follow so far");
  assert.equal(admission.check({ start, steps: stepsOf(5) }, world), null);
});

test("a refused detour ends the call with the admission's own text", async () => {
  using f = lead();
  const refusal = "[LEAD_DETOUR] the way to 5 64 0 is 14.0 blocks round; the animals cannot follow so far";
  // The navigation ends a refused route with `route_refused: <the admission's text>` (`navigate.ts` `describeFailure`, pinned by `navigate.test.ts:359`).
  f.routes.set(0, async () => ({ status: "stopped", reason: `route_refused: ${refusal}`, routeRefused: true, elapsedMs: 0 }));
  const result = await f.run({ animal: "cow", to: TO });
  assert.equal(result.status, "failed");
  assert.equal(result.error, refusal, "the admission's words without the navigation's prefix");
});
