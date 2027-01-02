import assert from "node:assert/strict";
import test from "node:test";
import { Body, INSTANT_TYPING, type ActOutcome } from "../body.ts";
import type { CarriedStack, ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { stackOf } from "../testing-foods.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { navigateOutcomes } from "../../../src/actions/navigate/contract.ts";
import { distanceBetween } from "../skills/positions.ts";
import type { SkillResult } from "../skills.ts";
import { digShelterFlow, outsideWords, type ShelterContext, type ShelterHole, type ShelterTimings } from "./dig-in.ts";
import { readMyHole } from "./spot.ts";

/** Quick clocks for a night in the fake: the landing and the wait slices last milliseconds. */
const FAST = { landingMs: 60, landingPollMs: 5, waitSliceMs: 5 };
/** The middle of cell 0 64 0: the bot stands over its hole, so no flow test steps in unless it asks for it. */
const SURFACE = { x: 0.5, y: 64, z: 0.5 };
/** Where the bot starts when its box rests on the neighbour cell: its centre is over the hole, 0.35 off the cell's middle. */
const OFF_CENTRE = { x: 0.85, y: 64, z: 0.5 };

interface RigOptions {
  readonly inventory?: readonly CarriedStack[];
  readonly timings?: Partial<ShelterTimings>;
  readonly dayCame?: () => Promise<boolean>;
  readonly start?: { readonly x: number; readonly y: number; readonly z: number };
  /** The bot's box rests on the neighbour: a dig moves its feet down only after a `control` `forward` (scenario `shelter/off-centre-stays-up`). */
  readonly offCentre?: boolean;
  /** The fall is never seen after a dig (a lagging server or client), even after the step-in. */
  readonly neverLands?: boolean;
  readonly needed?: ReadonlySet<string>;
  /** Digging dirt yields its item (shelter/dig-in-and-climb-out uses the dug dirt for its roof). */
  readonly collectDirt?: boolean;
}

/**
 * A fake bot on flat dirt. A dig moves its feet down into the dug cell, to the middle of the cell (the game: the bot
 * falls when the block under it goes; scenario `shelter/dig-in-and-climb-out` shows it), a navigate puts it on the
 * middle of its target. With `offCentre` the fall waits for a `control` `forward` (scenario
 * `shelter/off-centre-stays-up`, 6 of 6 on 2026-11-08: a bot at x 0.85 stays up after the dig; `off-centre-drop-in`,
 * 6 of 6: two forward ticks drop it in), which also brings the bot to the middle of the cell.
 */
function rig(options: RigOptions = {}) {
  const runtime = new FakeRuntime();
  // view-blocks.ts kindOf: non-block items have no registry block and are omitted.
  runtime.notBlocks = new Set(["wooden_pickaxe"]);
  runtime.snapshot = { ...runtime.snapshot, position: options.start ?? (options.offCentre === true ? OFF_CENTRE : SURFACE), inventory: [...(options.inventory ?? [{ name: "dirt", count: 4 }])] };
  const controller = new AbortController();
  const night = { over: false };
  const moveTo = (x: number, y: number, z: number) => { runtime.snapshot = { ...runtime.snapshot, position: { x, y, z } }; };
  let pendingFall: { readonly x: number; readonly y: number; readonly z: number } | null = null;
  runtime.succeedEffects.raw_action = (input) => {
    if (input.operation === "dig") {
      const [x, y, z] = [Number(input.x), Number(input.y), Number(input.z)];
      runtime.world.set(`${x},${y},${z}`, "air");
      if (options.collectDirt) runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "dirt", count: 1 }] };
      const here = runtime.snapshot.position;
      // The player box is 0.3 each side, so it fits a 1-wide hole when its centre is within 0.2 of the middle; only the
      // offset 0.35 (no fall) is measured, by the scenarios. The fake also puts the feet at the cell's middle: the game keeps the bot's x and z.
      const falls = options.offCentre !== true || Math.abs(here.x - (x + 0.5)) <= 0.2;
      if (options.neverLands === true) return;
      if (!falls) pendingFall = { x, y, z };
      else if (y < here.y) moveTo(x + 0.5, y, z + 0.5);
    }
    if (input.operation === "place") {
      const offsets: Record<string, readonly [number, number]> = { west: [-1, 0], east: [1, 0], north: [0, -1], south: [0, 1] };
      const [dx, dz] = offsets[String(input.face)] ?? [0, 0];
      runtime.world.set(`${Number(input.x) + dx},${Number(input.y)},${Number(input.z) + dz}`, String(input.block_name));
    }
    if (input.operation === "control" && input.state === "forward" && pendingFall !== null && options.neverLands !== true) {
      moveTo(pendingFall.x + 0.5, pendingFall.y, pendingFall.z + 0.5);
      pendingFall = null;
    }
  };
  runtime.succeedEffects.navigate = (input) => moveTo(Number(input.x) + 0.5, Number(input.y), Number(input.z) + 0.5);
  const context: ShelterContext = {
    runtime,
    body: new Body(runtime, () => undefined, INSTANT_TYPING),
    signal: controller.signal,
    areas: [],
    dayCame: options.dayCame ?? (async () => night.over),
    ...(options.needed !== undefined && { needed: options.needed }),
    timings: { ...FAST, ...options.timings },
  };
  /** The day comes `ms` after the call. */
  const dayIn = (ms: number) => { setTimeout(() => { night.over = true; }, ms); };
  const calls = (operation: string) => runtime.submitted.filter((call) => call.tool === "raw_action" && call.input.operation === operation).map((call) => call.input);
  const walks = () => runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input);
  /** Runs `then` when the roof is placed. */
  const onPlace = (then: () => void) => {
    const before = runtime.succeedEffects.raw_action!;
    runtime.succeedEffects.raw_action = (input) => { before(input); if (input.operation === "place") then(); };
  };
  return { runtime, context, controller, moveTo, dayIn, calls, walks, onPlace };
}

const detailOf = (result: { readonly status: string; readonly detail?: string }) => result.detail ?? "";
const keptShutOf = (result: SkillResult) => "keptShut" in result && result.keptShut === true;
const sendAgainOf = (result: SkillResult) => "sendAgain" in result && result.sendAgain === true;
const failed = (error: string, status: ActOutcome["status"] = "failed", code: string | null = status === "refused" ? "ACTION_BUSY" : null): ActOutcome => ({ status, error, code, preempted: false });

/** Intercepts body outcomes to model an unmeasured reflex handing control back. */
function intercept(r: ReturnType<typeof rig>, hook: (tool: string, input: Readonly<Record<string, unknown>>) => ActOutcome | null) {
  const original = r.context.body.act.bind(r.context.body);
  r.context.body.act = async (tool, input, reason, options) => hook(tool, input) ?? original(tool, input, reason, options);
}

// The runtime refuses unsupported range-zero targets before routing (navigate.ts / target-ground.ts; live T11 A24).
function refuseMidAir(r: ReturnType<typeof rig>) {
  intercept(r, (tool, input) => {
    if (tool !== "navigate" || input.range !== 0) return null;
    const x = Number(input.x), y = Number(input.y), z = Number(input.z);
    if (r.runtime.world.get(`${x},${y - 1},${z}`) !== "air") return null;
    let ground = y - 1;
    while (r.runtime.world.get(`${x},${ground},${z}`) === "air") ground--;
    return failed(navigateOutcomes.unsupportedTarget({ x, y, z }, 0, ground + 1));
  });
}

function openColumn(r: ReturnType<typeof rig>, x: number, capped = false) {
  for (const y of [61, 62, 63]) r.runtime.world.set(`${x},${y},0`, "air");
  if (capped) for (const y of [64, 65]) r.runtime.world.set(`${x},${y},0`, "dirt");
  refuseMidAir(r);
}

test("open columns are entered on supported ground, roofed when possible and exited", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  for (const row of [
    { x: 1, capped: true, inventory: [{ name: "dirt", count: 4 }], digs: [60, 59, 61], roof: "dirt", words: /roofed with dirt/u },
    { x: 2, capped: false, inventory: [{ name: "dirt", count: 4 }], digs: [63], roof: "dirt", words: /roofed with dirt/u },
    { x: 0, capped: false, inventory: [{ name: "dirt", count: 4 }], digs: [63], roof: "dirt", words: /roofed with dirt/u },
    { x: 0, capped: false, inventory: [{ name: "wooden_pickaxe", count: 1 }], digs: [], roof: null, words: /open hole/u },
  ]) {
    const r = rig({ inventory: row.inventory }); openColumn(r, row.x, row.capped);
    if (row.x === 0) setTimeout(() => r.moveTo(0.5, 61, 0.5), 0);
    const result = await clock.settle(digShelterFlow({ ...r.context, onHole: () => r.dayIn(0) }), 100, 20);
    assert.deepEqual(r.walks()[0], { x: row.x, y: 61, z: 0, range: 0 });
    assert.deepEqual(r.calls("dig").map((dig) => dig.y), row.digs);
    assert.deepEqual(r.calls("place"), row.roof === null ? [] : [{ operation: "place", block_name: row.roof, x: row.x + 1, y: row.capped ? 61 : 63, z: 0, face: "west" }]);
    if (!row.capped && row.roof !== null) assert.equal(r.runtime.submitted.find((call) => call.tool === "raw_action")?.input.operation, "place");
    assert.match(detailOf(result), row.words);
    assert.equal(result.status, "done", detailOf(result));
  }
});

test("already on the entry cell after the search, in the open: no entry walk, the hole is dug there", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig();
  const cellsAt = r.runtime.cellsAt.bind(r.runtime);
  r.runtime.cellsAt = async (...args) => { const cells = await cellsAt(...args); r.moveTo(-0.5, 64, 0.5); return cells; };
  r.onPlace(() => r.dayIn(20));
  const result = await clock.settle(digShelterFlow({ ...r.context, areas: [OWN_COLUMN_PROTECTED] }), 200, 20);
  assert.equal(r.walks().some((walk) => walk.range === 0), false);
  assert.deepEqual([r.calls("dig")[0]?.x, r.calls("dig")[0]?.z], [-1, 0]);
  assert.equal(r.calls("place").length, 1);
  assert.equal(result.status, "done", detailOf(result));
});

test("already in a closed entry cell after the search: no entry walk, its open top roofed and held to day", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); openColumn(r, 2);
  const cellsAt = r.runtime.cellsAt.bind(r.runtime);
  r.runtime.cellsAt = async (...args) => { const cells = await cellsAt(...args); r.moveTo(2.5, 61, 0.5); return cells; };
  r.onPlace(() => r.dayIn(20));
  const result = await clock.settle(digShelterFlow(r.context), 100, 20);
  assert.deepEqual(r.walks(), []);
  assert.equal(r.calls("place").length, 1);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /roofed with dirt at 2 61 0/u);
});

test("dawn right after entry into an open column: she climbs out", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  for (const [x, capped, top] of [[1, true, 62], [2, false, 64]] as const) {
    let dawn = false;
    const r = rig({ dayCame: async () => dawn }); openColumn(r, x, capped);
    const navigate = r.runtime.succeedEffects.navigate!;
    r.runtime.succeedEffects.navigate = (input) => { navigate(input); if (input.range === 0) dawn = true; };
    const result = await clock.settle(digShelterFlow(r.context), 100, 20);
    assert.equal(r.calls("dig").length, 0);
    assert.deepEqual(r.walks().at(-1), { x, y: top, z: 0, range: 1, open_own_plots: true });
    assert.match(detailOf(result), /climbed out/u);
    assert.equal(result.status, "done", detailOf(result));
  }
});

test("dawn while passing already open cells climbs from the actual floor without roofing", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  for (const dawnCall of [3, 4]) {
    let checks = 0;
    const r = rig({ dayCame: async () => ++checks >= dawnCall }); openColumn(r, 2);
    const result = await clock.settle(digShelterFlow(r.context), 100, 20);
    assert.equal(r.calls("place").length, 0);
    assert.equal(r.calls("dig").length, 0);
    assert.match(detailOf(result), /at 2 61 0.*climbed out/u);
    assert.equal(result.status, "done", detailOf(result));
  }
});

test("a reflex displaces her during the first dig: return to the supported floor", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); openColumn(r, 1, true); let interrupted = false;
  intercept(r, (tool, input) => {
    if (!interrupted && tool === "raw_action" && input.operation === "dig" && input.y === 60) {
      interrupted = true; r.moveTo(0.5, 64, 0.5); return failed("[HOSTILE_CONTACT] a zombie hit me");
    }
    return null;
  });
  const result = await clock.settle(digShelterFlow({ ...r.context, onHole: () => r.dayIn(0) }), 100, 20);
  assert.deepEqual(r.walks().filter((walk) => walk.range === 0), [{ x: 1, y: 61, z: 0, range: 0 }, { x: 1, y: 61, z: 0, range: 0 }]);
  assert.equal(r.calls("dig")[0]?.y, 60);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /resumes: 1/u);
});

test("by day without minutes nothing is submitted and the model is told how to shelter", async () => {
  const { runtime, context } = rig({ dayCame: async () => true });
  const result = await digShelterFlow(context);
  assert.equal(result.status, "done");
  assert.match(detailOf(result), /give minutes to stay in a while/u);
  assert.deepEqual(runtime.submitted, []);
});

test("minutes by day expire after digging and climbing out", async () => {
  const { context, calls } = rig({ dayCame: async () => true, timings: { minuteMs: 10, waitSliceMs: 1 } });
  let now = 0;
  const result = await digShelterFlow({ ...context, now: () => now, alive: () => { now += 5; } }, { minutes: 2 });
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(calls("dig").map((dig) => dig.y), [63, 62, 61, 63]);
  assert.equal(now, 20);
});

test("a night from tools only roofs with dug dirt, waits and climbs out", async () => {
  const { runtime, context, dayIn, calls, onPlace } = rig({ inventory: [{ name: "wooden_pickaxe", count: 1 }], collectDirt: true });
  const order: string[] = [];
  let hole: ShelterHole | null = null;
  onPlace(() => order.push("place"));
  const result = await digShelterFlow({ ...context, onHole: (made) => { order.push("onHole"); hole = made; dayIn(20); } });
  assert.equal(result.status, "done");
  assert.deepEqual(calls("place"), [{ operation: "place", block_name: "dirt", x: 1, y: 63, z: 0, face: "west" }]);
  assert.deepEqual(order, ["place", "onHole"], "onHole after the roof step, never before it");
  assert.deepEqual(hole, { x: 0, y: 64, z: 0, depth: 3, roofed: true });
  assert.deepEqual(calls("dig").map((dig) => dig.y), [63, 62, 61, 63]);
  assert.deepEqual(runtime.submitted.at(-1), { tool: "navigate", input: { x: 0, y: 64, z: 0, range: 1, open_own_plots: true } });
  assert.match(detailOf(result), /roofed with dirt at 0 61 0.*climbed out/u);
  assert.equal(runtime.snapshot.position.y, 64);
  assert.equal(calls("control").length, 0, "a bot over its hole never steps in");
});

test("off-centre: dig 63, look at the hole, control forward 2 ticks, lands, digs on, roofs, done", async () => {
  const { runtime, context, dayIn, calls, onPlace } = rig({ offCentre: true });
  onPlace(() => dayIn(20));
  const result = await digShelterFlow(context);
  assert.equal(result.status, "done", detailOf(result));
  const raw = runtime.submitted.filter((call) => call.tool === "raw_action").map((call) => call.input);
  assert.deepEqual(raw.slice(0, 6).map((input) => input.operation), ["dig", "look", "control", "dig", "dig", "place"]);
  // The bot is 0.35 east of the cell's middle: it faces west (yaw pi/2 in mineflayer: forward is -x), level. `look` at a cell takes whole numbers, so angles.
  assert.equal(raw[1]?.operation, "look");
  assert.ok(Math.abs(Number(raw[1]?.yaw) - Math.PI / 2) < 1e-9, `yaw ${String(raw[1]?.yaw)}`);
  assert.equal(raw[1]?.pitch, 0);
  assert.deepEqual(raw[2], { operation: "control", state: "forward", ticks: 2 });
  assert.deepEqual(calls("dig").slice(0, 3).map((dig) => dig.y), [63, 62, 61]);
});

test("still not landed after the step-in: one dig, failed could not drop into the hole", async () => {
  const { context, calls } = rig({ offCentre: true, neverLands: true });
  const result = await digShelterFlow(context);
  assert.equal(result.status, "failed");
  assert.equal(calls("dig").length, 1);
  assert.match(detailOf(result), /could not drop into the hole at 0 63 0 \(feet at 0 64 0\)/u);
});

test("an order between the dig and the step-in: stopped at once, no look and no control submitted", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { runtime, context, controller, calls } = rig({ offCentre: true, timings: { landingMs: 60_000, landingPollMs: 60_000 } });
  const dug = runtime.succeedEffects.raw_action!;
  runtime.succeedEffects.raw_action = (input) => { dug(input); if (input.operation === "dig") setTimeout(() => controller.abort(), 20); };
  const result = await clock.settle(digShelterFlow(context), 100, 20);
  assert.equal(result.status, "stopped");
  assert.deepEqual([calls("look").length, calls("control").length], [0, 0]);
});

test("a look that is refused is not followed by a walk: the heading is unknown, so no control is sent", async () => {
  const { runtime, context, calls } = rig({ offCentre: true });
  const dug = runtime.succeedEffects.raw_action!;
  runtime.succeedEffects.raw_action = (input) => {
    dug(input);
    if (input.operation === "dig") runtime.failNext.raw_action = { error: "[ACTION_BUSY] a reflex holds the body" };
  };
  const result = await digShelterFlow(context);
  assert.equal(result.status, "failed");
  assert.equal(calls("control").length, 0);
  assert.match(detailOf(result), /could not drop into the hole at 0 63 0/u);
});

test("a bot already in the middle of its cell that is not seen landing: no look, no control, failed could not drop", async () => {
  const { context, calls } = rig({ neverLands: true });
  const result = await digShelterFlow(context);
  assert.equal(result.status, "failed");
  assert.deepEqual([calls("dig").length, calls("look").length, calls("control").length], [1, 0, 0]);
  assert.match(detailOf(result), /could not drop into the hole at 0 63 0 \(feet at 0 64 0\)/u);
});

/** The live wait slice (`waitSliceMs`, 15 s) and the night's end on the mocked clock of the cases below. */
const SLICE_MS = 15_000;
const DAY_AT_MS = 150_000;
const STILL_AIR = "[RAW_ACTION_FAILED] Server processed placement, but block at 0 63 0 is still air";
const FLOOR_WALK = { x: 0, y: 61, z: 0, range: 0 };
const CLIMB_WALK = { x: 0, y: 64, z: 0, range: 1, open_own_plots: true };

interface RetryRow {
  readonly name: string;
  /** How the first roof try is lost: a late fall (the feet stay one cell up) or none (the place is refused, see `refusesFirst`). */
  readonly fault?: (r: ReturnType<typeof rig>) => void;
  readonly refusesFirst: boolean;
  /** Roof tries made before the slice's last millisecond (the first try of a refused place is one of them). */
  readonly placesBeforeSlice: number;
  /** The retry walks to the shaft floor first. */
  readonly floorWalk: boolean;
}

// One wait slice after the dig, the roof is tried once more, from the floor: the pins read the tries on both sides of the slice's end.
const retryRows: readonly RetryRow[] = [
  {
    name: "the third dig's fall is not seen (lag): the roof is tried once, a slice later, after the walk to the floor",
    fault: (r) => {
      // Only the third dig's fall is late: the feet stay one cell up. The late client fall is assumed, not measured (unverified).
      r.runtime.succeedEffects.raw_action = (input) => {
        if (input.operation === "dig") r.moveTo(0.5, Number(input.y) === 61 ? 62 : Number(input.y), 0.5);
      };
    },
    refusesFirst: false,
    placesBeforeSlice: 0,
    floorWalk: true,
  },
  {
    name: "a roof place answered still air: tried once more a slice later, from the floor, with no walk",
    refusesFirst: true,
    placesBeforeSlice: 1,
    floorWalk: false,
  },
];

for (const row of retryRows) {
  test(row.name, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const r = rig({ timings: { landingMs: 0, waitSliceMs: SLICE_MS }, dayCame: async () => clock.now() >= DAY_AT_MS });
    row.fault?.(r);
    let places = 0;
    intercept(r, (tool, input) => {
      if (tool !== "raw_action" || input.operation !== "place") return null;
      places += 1;
      return row.refusesFirst && places === 1 ? failed(STILL_AIR) : null;
    });
    let hole: ShelterHole | null = null;
    const flow = digShelterFlow({ ...r.context, onHole: (made) => { hole = made; } });
    await clock.advance(SLICE_MS - 1);
    assert.equal(places, row.placesBeforeSlice, "no roof try before the slice ends");
    await clock.advance(1);
    assert.equal(places, row.placesBeforeSlice + 1, "the roof is tried at the slice's end");
    const result = await clock.settle(flow, DAY_AT_MS + 60_000, 1_000);
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(places, row.placesBeforeSlice + 1, "one retry, then the night ends");
    if (row.floorWalk) assert.deepEqual(r.walks()[0], FLOOR_WALK, "the walk to the floor comes with the retry");
    else assert.deepEqual(r.walks(), [CLIMB_WALK], "from the floor: only the climb");
    assert.match(detailOf(result), /in a hole roofed with dirt at 0 61 0 for 3 min/u, "the minutes are the slice and the rest of the wait");
    assert.deepEqual(hole, { x: 0, y: 64, z: 0, depth: 3, roofed: true });
  });
}

/** What comes during the wait slice after a refused roof: the day, a stop or a push out of the hole. */
const exitRows = [
  { name: "the day comes during the wait slice: no second roof try, climbs out open", dayAt: 10_000, during: "none" },
  { name: "a stop during the wait slice ends the shelter, and the next order walks on", dayAt: DAY_AT_MS, during: "stop" },
  { name: "a push out of the hole during the wait slice is one resume, not a roof try where she was pushed", dayAt: DAY_AT_MS, during: "push" },
] as const;

for (const exit of exitRows) {
  test(exit.name, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const r = rig({ timings: { landingMs: 0, waitSliceMs: SLICE_MS }, dayCame: async () => clock.now() >= exit.dayAt });
    let places = 0;
    intercept(r, (tool, input) => {
      if (tool !== "raw_action" || input.operation !== "place") return null;
      places += 1;
      return failed(STILL_AIR);
    });
    const flow = digShelterFlow(r.context);
    if (exit.during !== "none") await clock.advance(5_000);
    if (exit.during === "stop") r.controller.abort();
    if (exit.during === "push") r.moveTo(1.5, 61, 0.5);
    const result = await clock.settle(flow, DAY_AT_MS + 60_000, 1_000);
    if (exit.during === "stop") {
      assert.equal(result.status, "stopped");
      assert.equal(places, 1, "no roof try after the stop");
      const next = await r.context.body.act("navigate", { x: 0, y: 64, z: 0, range: 1 }, "the next order leaves the hole");
      assert.equal(next.status, "succeeded");
      return;
    }
    assert.equal(result.status, "done", detailOf(result));
    if (exit.during === "none") {
      assert.equal(places, 1, "no second roof try after the day");
      assert.deepEqual(r.walks(), [CLIMB_WALK], "only the climb");
      assert.match(detailOf(result), /in an open hole \(the roof was not placed\)/u);
      return;
    }
    assert.match(detailOf(result), /resumes: 1 \(left the hole at 1 61 0\)/u, "the push is counted as one resume");
  });
}

/** A region of another owner over the bot's own column, so every spot is a walk away. */
const OWN_COLUMN_PROTECTED: ProtectedArea = { regionId: 1, label: "house", owner: "Ayla", min: { x: 0, y: 55, z: 0 }, max: { x: 0, y: 70, z: 0 } };

test("the first spot unreachable: the second is walked to and dug", async () => {
  const { runtime, context, dayIn, calls, walks, onPlace } = rig();
  onPlace(() => dayIn(20));
  runtime.failNext.navigate = { error: "[NO_PATH] no route to the first spot" };
  const result = await digShelterFlow({ ...context, areas: [OWN_COLUMN_PROTECTED] });
  assert.equal(result.status, "done", detailOf(result));
  const [first, second] = walks();
  assert.equal(first?.range, 0);
  assert.equal(second?.range, 0);
  assert.notDeepEqual([second?.x, second?.z], [first?.x, first?.z]);
  assert.deepEqual([calls("dig")[0]?.x, calls("dig")[0]?.z], [second?.x, second?.z]);
});

test("three unreachable spots: failed could not reach any of 3 spots, nothing dug", async () => {
  const { runtime, context, calls } = rig();
  runtime.failures.navigate = "[NO_PATH] no route";
  const result = await digShelterFlow({ ...context, areas: [OWN_COLUMN_PROTECTED] });
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /^could not reach any of 3 spots to dig in: \[NO_PATH\] no route/u);
  assert.equal(calls("dig").length, 0);
});

test("only sand carried: done in an open hole (no carried block that stays put), nothing placed", async () => {
  const { runtime, context, dayIn, calls } = rig({ inventory: [{ name: "sand", count: 20 }] });
  const dug = runtime.succeedEffects.raw_action!;
  runtime.succeedEffects.raw_action = (input) => { dug(input); if (input.operation === "dig" && Number(input.y) === 61) dayIn(20); };
  let hole: ShelterHole | null = null;
  const result = await digShelterFlow({ ...context, onHole: (made) => { hole = made; } });
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /in an open hole \(no carried block that stays put\)/u);
  assert.deepEqual(calls("place"), []);
  assert.deepEqual(hole, { x: 0, y: 64, z: 0, depth: 3, roofed: false });
});

test("a needed dirt is not the roof: cobblestone is", async () => {
  const { context, dayIn, calls, onPlace } = rig({ inventory: [{ name: "dirt", count: 9 }, { name: "cobblestone", count: 5 }], needed: new Set(["dirt"]) });
  onPlace(() => dayIn(20));
  await digShelterFlow(context);
  assert.deepEqual(calls("place").map((place) => place.block_name), ["cobblestone"]);
});

test("a night roofs the hole with the next kind when the first is all owed, and with the first when only part of it is", async () => {
  const roofed = async (owedDirt: number) => {
    const { context, dayIn, calls, onPlace } = rig({ inventory: [{ name: "dirt", count: 6 }, { name: "cobblestone", count: 4 }] });
    onPlace(() => dayIn(20));
    const owed = () => [{ item: "dirt", count: owedDirt, partner: "Ayla", tradeId: "t1" }];
    assert.equal((await digShelterFlow({ ...context, owed })).status, "done");
    return calls("place").map((place) => place.block_name);
  };
  assert.deepEqual(await roofed(6), ["cobblestone"], "6 carried, 6 owed: no dirt spare");
  assert.deepEqual(await roofed(1), ["dirt"], "6 carried, 1 owed: dirt has a spare (and the most free blocks)");
});

test("a reflex interrupts the second dig two blocks away: return to the floor and dig it again", async () => {
  const r = rig(); let once = true;
  intercept(r, (tool, input) => {
    if (tool === "raw_action" && input.operation === "dig" && input.y === 62 && once) {
      once = false; r.moveTo(2.5, 64, 0.5); return failed("[HOSTILE_CONTACT] a zombie hit me");
    }
    return null;
  });
  r.onPlace(() => r.dayIn(20));
  const result = await digShelterFlow(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(r.walks()[0], { x: 0, y: 63, z: 0, range: 0 });
  assert.deepEqual(r.calls("dig").slice(0, 3).map((x) => x.y), [63, 62, 61]);
  assert.match(detailOf(result), /resumes: 1 \(\[HOSTILE_CONTACT\]/u);
});

for (const reason of ["a broken tool", "[HOSTILE_CONTACT] evade response outmatched"]) {
  test(`five dig failures (${reason}) give up after four resumes, naming position and cause`, async () => {
    const r = rig();
    intercept(r, (tool, input) => tool === "raw_action" && input.operation === "dig" ? failed(reason) : null);
    const result = await digShelterFlow(r.context);
    assert.equal(result.status, "failed");
    assert.match(detailOf(result), /gave up after 4 resumes; now at 0 64 0/u);
    assert.ok(detailOf(result).includes(`resumes: 4 (${reason}`));
  });
}

test("a failed walk back counts another resume and retries", async () => {
  const r = rig(); let interrupted = false; let failedWalk = false;
  intercept(r, (tool, input) => {
    if (tool === "raw_action" && input.operation === "dig" && !interrupted) { interrupted = true; r.moveTo(2.5, 64, 0.5); return failed("hit"); }
    if (tool === "navigate" && !failedWalk) { failedWalk = true; return failed("no path yet"); }
    return null;
  });
  r.onPlace(() => r.dayIn(20));
  const result = await digShelterFlow(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /resumes: 2 \(hit; no path yet\)/u);
});

test("a busy dig until the minutes expire is not a resume", async () => {
  const r = rig({ dayCame: async () => true, timings: { minuteMs: 5 } });
  intercept(r, (tool) => tool === "raw_action" ? failed("ACTION_BUSY: reflex", "refused") : null);
  const result = await digShelterFlow(r.context, { minutes: 2 });
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /resumes: 0/u);
});

test("a busy dig displaced outside at the deadline ends without a climb", async () => {
  let now = 0;
  const r = rig({ dayCame: async () => true, timings: { minuteMs: 10 } });
  intercept(r, (tool, input) => {
    if (tool === "raw_action" && input.operation === "dig" && input.y === 62) {
      r.moveTo(2.5, 64, 0.5); now = 20; return failed("ACTION_BUSY: reflex", "refused");
    }
    return null;
  });
  const result = await digShelterFlow({ ...r.context, now: () => now }, { minutes: 2 });
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(r.walks().length, 0);
  assert.match(detailOf(result), /resumes: 0/u);
});

test("a busy walk to the first spot until the deadline ends without another candidate", async () => {
  const r = rig({ dayCame: async () => true, timings: { minuteMs: 10 } }); let calls = 0;
  intercept(r, (tool) => { if (tool === "navigate") { calls++; return failed("ACTION_BUSY: reflex", "refused"); } return null; });
  const result = await digShelterFlow({ ...r.context, areas: [OWN_COLUMN_PROTECTED] }, { minutes: 2 });
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(calls >= 1);
  assert.equal(r.calls("dig").length, 0);
});

test("night shelter ignores nine scaled minutes and stays inside until dawn", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
  const r = rig({ timings: { minuteMs: 10 } });
  let finished = false;
  const running = digShelterFlow(r.context, { minutes: 9 }).then((result) => { finished = true; return result; });
  await clock.advance(90);
  assert.equal(finished, false, "nine minutes cannot end a night shelter");
  assert.equal(r.runtime.snapshot.position.y, 61);
  r.dayIn(0);
  const result = await clock.settle(running, 10);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /minutes ignored.*waits for day/u);
  assert.equal(r.runtime.snapshot.position.y, 64);
});

test("structured refusal codes decide which interruptions count as resumes", async () => {
  for (const row of [
    { code: "ACTION_BUSY", error: "a reflex holds the body", refusals: 3, resumes: 0 },
    { code: "NOT_CONNECTED", error: "ACTION_BUSY is unrelated", refusals: 1, resumes: 1 },
  ]) {
    const r = rig(); let remaining = row.refusals;
    intercept(r, (tool, input) => tool === "raw_action" && input.operation === "dig" && remaining-- > 0 ? failed(row.error, "refused", row.code) : null);
    r.onPlace(() => r.dayIn(0));
    const result = await digShelterFlow(r.context);
    assert.equal(result.status, "done", detailOf(result));
    assert.ok(detailOf(result).includes(`resumes: ${row.resumes}`), detailOf(result));
  }
});

test("a reflex moving twenty blocks away causes a new search there", async () => {
  const r = rig(); let once = true;
  intercept(r, (tool, input) => {
    if (tool === "raw_action" && input.operation === "dig" && once) { once = false; r.moveTo(20.5, 64, 0.5); return failed("[HOSTILE_CONTACT] evade"); }
    return null;
  });
  r.onPlace(() => r.dayIn(20));
  const result = await digShelterFlow(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(r.calls("dig")[0]?.x, 20);
});

test("an order after a failed dig prevents the walk back", async () => {
  const r = rig(); let handedBack = false;
  const status = r.runtime.status.bind(r.runtime);
  r.runtime.status = async () => {
    const snapshot = await status();
    if (handedBack) r.controller.abort();
    return snapshot;
  };
  intercept(r, (tool, input) => {
    if (tool === "raw_action" && input.operation === "dig") { r.moveTo(2.5, 64, 0.5); handedBack = true; return failed("[HOSTILE_CONTACT] evade"); }
    return null;
  });
  assert.equal((await digShelterFlow(r.context)).status, "stopped");
  assert.equal(r.walks().length, 0);
});

test("minutes at night end at dawn before the deadline", async () => {
  let now = 0;
  const r = rig({ dayCame: async () => now >= 10, timings: { minuteMs: 10, waitSliceMs: 1 } });
  const result = await digShelterFlow({ ...r.context, now: () => now, alive: () => { now += 5; } }, { minutes: 2 });
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(r.runtime.snapshot.position.y, 64);
  assert.equal(now, 10);
});

test("each shelter wait slice reports alive", async () => {
  const r = rig(); let alive = 0; r.onPlace(() => r.dayIn(30));
  const result = await digShelterFlow({ ...r.context, alive: () => { alive++; } });
  assert.equal(result.status, "done"); assert.ok(alive >= 2);
});

test("a waterlogged stair in a wall cell of the best spot: the second spot is dug", async () => {
  const { runtime, context, dayIn, calls, walks, onPlace } = rig();
  runtime.waterCells.add("1,62,0");
  onPlace(() => dayIn(20));
  const result = await digShelterFlow(context);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(walks()[0], { x: -1, y: 64, z: 0, range: 0 });
  assert.equal(calls("dig")[0]?.x, -1);
  assert.equal(runtime.cellsRead.length, 2, "one cell read per spot looked at");
});

test("every spot has an unloaded cell around its hole: failed, counted as unknown cells, nothing dug", async () => {
  const { runtime, context, calls } = rig();
  runtime.unloadedCells.add("0,62,0");
  const result = await digShelterFlow(context);
  assert.equal(result.status, "failed");
  // The 3 best spots are neighbours and share the cell: the text must not claim the other 166 columns were looked at.
  assert.match(detailOf(result), /^the 3 best spots each had water or an unloaded cell around their hole \(0 with water, 3 unloaded\); the other columns were not read: go_to another place and dig in there/u);
  assert.equal(calls("dig").length, 0);
  assert.ok(runtime.cellsRead.length <= 3);
});

test("a cell read that fails does not stop the dig: the dig result tells the truth about the hole", async () => {
  const { runtime, context, dayIn, calls, onPlace } = rig();
  runtime.cellsAt = async () => { throw new Error("[MCP_CALL_FAILED] view_blocks: no answer"); };
  onPlace(() => dayIn(20));
  const result = await digShelterFlow(context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(calls("dig")[0]?.y, 63);
});

test("no ground: failed with how many columns failed and why, nothing submitted", async () => {
  const { runtime, context } = rig();
  runtime.groundTop = 0;
  const result = await digShelterFlow(context);
  assert.equal(result.status, "failed");
  // Open air all around: the walls of the cells she would stand in are the first rule every column fails.
  assert.match(detailOf(result), /^no ground near here to dig a closed hole in \(of 169 columns up to 6 blocks along each axis: 169 water or open walls\)/u);
  assert.deepEqual(runtime.submitted, []);
});

test("a player standing in the best column: it is not dug, the next one is", async () => {
  const { runtime, context, dayIn, calls, onPlace } = rig();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Ayla", position: { x: 0.5, y: 64, z: 0.5 } }] };
  onPlace(() => dayIn(20));
  const result = await digShelterFlow(context);
  assert.equal(result.status, "done", detailOf(result));
  assert.notDeepEqual([calls("dig")[0]?.x, calls("dig")[0]?.z], [0, 0]);
});

test("day already when the bot reaches the spot: nothing dug, done", async () => {
  let checks = 0;
  const { runtime, context } = rig({ dayCame: async () => ++checks > 1 });
  const result = await digShelterFlow(context);
  assert.equal(result.status, "done");
  assert.deepEqual(runtime.submitted, []);
});

test("the day coming after the second dig stops the digging and climbs out from depth 2, no roof placed", async () => {
  let day = false;
  const { runtime, context, calls } = rig({ dayCame: async () => day });
  const dug = runtime.succeedEffects.raw_action!;
  runtime.succeedEffects.raw_action = (input) => { dug(input); if (input.operation === "dig" && input.y === 62) day = true; };
  const result = await digShelterFlow(context);
  assert.deepEqual(calls("dig").map((dig) => dig.y), [63, 62]);
  assert.deepEqual(calls("place"), []);
  assert.equal(result.status, "done");
  assert.match(detailOf(result), /at 0 62 0/u);
  assert.equal(runtime.snapshot.position.y, 64);
});

/** A night whose roof dig and climb out both fail (the roof placed, then the day comes). */
function failedClimb() {
  const made = rig();
  made.onPlace(() => {
    made.dayIn(20);
    made.runtime.failures.raw_action = "[OUT_OF_REACH] the roof is too far";
    made.runtime.failures.navigate = "[NO_PATH] no route out of the hole";
  });
  return made;
}

test("a failed climb out is failed with the hole's floor and the roof still on when its dig failed (SKL-01)", async () => {
  const { runtime, context, walks } = failedClimb();
  const result = await digShelterFlow(context);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /still in my hole: feet at 0 61 0; its roof is still on: \[NO_PATH\]/u);
  assert.match(detailOf(result), /go_to a spot on the surface nearby \(0 64 0\)/u);
  assert.match(detailOf(result), /; resumes: \d+ \(.+\); health 20 of 20$/u);
  assert.equal(walks().filter((walk) => walk.range === 1).length, 2);
  assert.equal(runtime.snapshot.position.y, 61);
  delete runtime.failures.navigate;
  const [, x, y, z] = /nearby \((-?\d+) (-?\d+) (-?\d+)\)/u.exec(detailOf(result)) ?? [];
  assert.ok(x !== undefined);
  const next = await context.body.act("navigate", { x: Number(x), y: Number(y), z: Number(z), range: 1 }, "the order after the shelter");
  assert.equal(next.status, "succeeded");
  assert.equal(runtime.snapshot.position.y, 64);
});

test("a transient failed climb succeeds on the single retry", async () => {
  const r = rig();
  r.onPlace(() => { r.dayIn(20); r.runtime.failNext.navigate = { error: "[NO_PATH] temporary" }; });
  const result = await digShelterFlow(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /resumes: 1 \(\[NO_PATH\] temporary\)/u);
  assert.equal(r.runtime.snapshot.position.y, 64);
});

test("a busy climb after the shelter ends is not counted as a resume", async () => {
  const r = rig(); r.onPlace(() => r.dayIn(20));
  intercept(r, (tool, input) => tool === "navigate" && input.range === 1 ? failed("ACTION_BUSY: reflex", "refused") : null);
  const result = await digShelterFlow(r.context);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /ACTION_BUSY/u);
  assert.match(detailOf(result), /resumes: 0/u);
});

test("a reflex displaces the bot during the climb: it reports its actual position", async () => {
  const r = rig(); r.onPlace(() => r.dayIn(20));
  intercept(r, (tool, input) => {
    if (tool === "navigate" && input.range === 1) { r.moveTo(20.5, 64, 0.5); return failed("[HOSTILE_CONTACT] evade"); }
    return null;
  });
  const result = await digShelterFlow(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /now at 20 64 0/u);
  assert.match(detailOf(result), /resumes: 1/u);
});

test("a failed climb retry does not dig a roof already removed by the first attempt", async () => {
  const r = rig();
  r.onPlace(() => { r.dayIn(20); r.runtime.failures.navigate = "[NO_PATH] blocked"; });
  const result = await digShelterFlow(r.context);
  assert.equal(result.status, "failed");
  assert.deepEqual(r.calls("dig").map((dig) => dig.y), [63, 62, 61, 63]);
  assert.doesNotMatch(detailOf(result), /roof is still on/u);
});

test("giving up on a dig in the hole leaves a usable next go_to", async () => {
  const r = rig();
  intercept(r, (tool, input) => tool === "raw_action" && input.operation === "dig" && input.y === 62 ? failed("tool broke") : null);
  const result = await digShelterFlow(r.context);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /go_to a spot on the surface/u);
  const next = await r.context.body.act("navigate", { x: 0, y: 64, z: 0, range: 1 }, "leave the partial hole");
  assert.equal(next.status, "succeeded");
});

test("displaced after a minute: returns, replaces the roof with current materials and counts both waits", async () => {
  const r = rig(); let now = 0; let displaced = false;
  const result = await digShelterFlow({ ...r.context, now: () => now, alive: () => {
    now += 60_000;
    if (displaced) return;
    displaced = true;
    r.runtime.world.set("0,63,0", "air"); r.moveTo(2.5, 64, 0.5);
    r.runtime.snapshot = { ...r.runtime.snapshot, inventory: [{ name: "cobblestone", count: 1 }] };
  }, dayCame: async () => now >= 120_000 });
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(r.walks()[0], { x: 0, y: 61, z: 0, range: 0 });
  assert.deepEqual(r.calls("place").map((call) => call.block_name), ["dirt", "cobblestone"]);
  assert.match(detailOf(result), /for 2 min; climbed out/u);
  assert.equal(r.runtime.snapshot.position.y, 64);
});

test("death during the wait: search and dig at the distant respawn", async () => {
  const r = rig(); let places = 0;
  r.onPlace(() => { if (++places === 1) r.moveTo(300.5, 64, 0.5); else r.dayIn(20); });
  const result = await digShelterFlow(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(r.calls("dig").some((dig) => dig.x === 300));
  assert.match(detailOf(result), /resumes: 1/u);
});

test("a roof the server refuses leaves the hole open and says so", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const r = rig({ timings: { waitSliceMs: SLICE_MS }, dayCame: async () => clock.now() >= DAY_AT_MS });
  // Every place is refused: the retry a slice later (`waitThenRoof`) is refused too, so the hole stays open and says so.
  let places = 0;
  intercept(r, (tool, input) => {
    if (tool !== "raw_action" || input.operation !== "place") return null;
    places += 1;
    return failed(STILL_AIR);
  });
  const result = await clock.settle(digShelterFlow(r.context), DAY_AT_MS + 60_000, 1_000);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(places, 2, "one try, one retry a slice later, then no more");
  assert.match(detailOf(result), /open hole \(the roof was not placed\) at 0 61 0 for 3 min/u);
});

test("a day that comes before the roof: the open hole says the shelter ended before the roof was on", async () => {
  let now = 0;
  const r = rig({ dayCame: async () => true, timings: { minuteMs: 10 } });
  // The first dig makes the hole; the deadline passes on the second, refused as busy, so the shelter ends with no roof tried.
  intercept(r, (tool, input) => {
    if (tool !== "raw_action" || input.operation !== "dig" || input.y !== 62) return null;
    now = 20;
    return failed("ACTION_BUSY: reflex", "refused");
  });
  const result = await digShelterFlow({ ...r.context, now: () => now }, { minutes: 2 });
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /in an open hole \(the shelter ended before the roof was on\)/u);
});

test("a stop ends the long shelter wait and permits the next order", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const { runtime, context, controller, onPlace } = rig({ timings: { waitSliceMs: 60_000 } });
  onPlace(() => setTimeout(() => controller.abort(), 20));
  const result = await clock.settle(digShelterFlow(context), 100, 20);
  assert.equal(result.status, "stopped");
  const next = await context.body.act("navigate", { x: 0, y: 64, z: 0, range: 1 }, "the next order leaves the roofed hole");
  assert.equal(next.status, "succeeded");
  assert.equal(runtime.snapshot.position.y, 64);
});

test("a stop during the climb out is stopped, not a failed climb", async () => {
  const { runtime, context, controller, dayIn, onPlace } = rig();
  onPlace(() => {
    dayIn(20);
    runtime.failNext.navigate = { error: "cancelled by caller", effect: () => controller.abort() };
  });
  const result = await digShelterFlow(context);
  assert.equal(result.status, "stopped");
});

/** Another bot's area over the same column: the same box, read through `view_protected_regions` (a peer's row has no id of hers). */
const BRUNO_COLUMN: ProtectedArea = { ...OWN_COLUMN_PROTECTED, regionId: -1, holder: "Bruno", owner: "Bruno" };

test("another bot's area over the bot's column: the hole is dug beside it", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const { runtime, context, dayIn, calls, onPlace } = rig();
  runtime.peers = [BRUNO_COLUMN];
  onPlace(() => dayIn(20));
  const result = await clock.settle(digShelterFlow(context), 100, 20);
  assert.equal(result.status, "done", detailOf(result));
  const [first] = calls("dig");
  assert.ok(first, "the first dig is made");
  assert.notDeepEqual([Number(first.x), Number(first.z)], [0, 0]);
  assert.deepEqual(runtime.peerReads, [{ center: SURFACE, radius: 96 }]);
});

test("no peer area, or a failed peer read: the first hole is dug at the bot's own column", async () => {
  for (const failing of [false, true]) {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const { runtime, context, dayIn, calls, onPlace } = rig();
    if (failing) runtime.peerRegions = async () => { throw new Error("[MCP_CALL_FAILED] view_protected_regions: unknown tool"); };
    onPlace(() => dayIn(20));
    const result = await clock.settle(digShelterFlow(context), 100, 20);
    assert.equal(result.status, "done", detailOf(result));
    const [first] = calls("dig");
    assert.ok(first, `the first dig is made (failing read: ${failing})`);
    assert.deepEqual([Number(first.x), Number(first.z)], [0, 0], `failing read: ${failing}`);
  }
});

/**
 * A cell at x 0 z 0 walled at feet and head height (solid dirt on its four sides). Its top is closed (dirt) or open (air);
 * `support` adds a solid block beside the top, the face a roof is placed against.
 */
function closeCell(r: ReturnType<typeof rig>, x: number, capped: boolean, support = false) {
  for (const y of [64, 65]) for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) r.runtime.world.set(`${x + dx},${y},${dz}`, "dirt");
  r.runtime.world.set(`${x},66,0`, capped ? "dirt" : "air");
  if (support) r.runtime.world.set(`${x + 1},66,0`, "dirt");
}

test("a closed cell with its top open takes one carried block placed against its support, then waits for the day", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); closeCell(r, 0, false, true);
  let checks = 0;
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame: async () => ++checks >= 4 }), 100, 20);
  assert.deepEqual(r.walks(), []);
  assert.deepEqual(r.calls("dig"), []);
  assert.deepEqual(r.calls("place"), [{ operation: "place", block_name: "dirt", x: 1, y: 66, z: 0, face: "west" }]);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /waited in the closed cell I already stood in, roofed with dirt at 0 64 0/u);
});

test("a refused roof place is tried once more a wait slice later, and the second one roofs the cell", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); closeCell(r, 0, false, true);
  let places = 0;
  intercept(r, (tool, input) => (tool === "raw_action" && input.operation === "place" && ++places === 1 ? failed("[ACTION_REFUSED] the place is refused") : null));
  let checks = 0;
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame: async () => ++checks >= 6 }), 100, 20);
  assert.equal(places, 2);
  assert.equal(r.calls("place").length, 1);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /roofed with dirt/u);
});

test("the bot moved out of its closed cell during the wait: the cause is listed and the flow goes on", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); closeCell(r, 0, true);
  let checks = 0;
  const dayCame = async () => { checks += 1; if (checks === 2) r.moveTo(3.5, 64, 0.5); return checks >= 8; };
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame }), 200, 20);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /resumes: 1 \(left the cell at 0 64 0\)/u);
  assert.ok(r.walks().length > 0 || r.calls("dig").length > 0, "after the cause the flow searches again");
});

for (const [what, cell] of [["its top", "0,66,0"], ["a side wall", "1,65,0"]] as const) {
  test(`${what} removed during the wait in a closed cell: the cause is listed and the flow goes on`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = rig(); closeCell(r, 0, true);
    let checks = 0;
    const dayCame = async () => { checks += 1; if (checks === 2) r.runtime.world.set(cell, "air"); return checks >= 8; };
    const result = await clock.settle(digShelterFlow({ ...r.context, dayCame }), 200, 20);
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), /resumes: 1 \(the cell was opened\)/u);
  });
}

test("no spot at all and a closed cell with its top open, nothing carried to roof it: she waits in the walled cell, and so does the next flow", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig({ inventory: [{ name: "wooden_pickaxe", count: 1 }] });
  r.runtime.groundTop = 0;
  closeCell(r, 0, false, true);
  let checks = 0;
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame: async () => ++checks >= 4 }), 100, 20);
  assert.deepEqual(r.walks(), []);
  assert.deepEqual(r.calls("dig"), []);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /waited in the walled cell at 0 64 0, its top open \(no carried block that stays put\)/u);
  let later = 0;
  const second = await clock.settle(digShelterFlow({ ...r.context, dayCame: async () => ++later >= 3 }), 100, 20);
  assert.equal(second.status, "done", detailOf(second));
  assert.match(detailOf(second), /waited in the walled cell at 0 64 0/u);
  assert.deepEqual(r.walks(), []);
  assert.deepEqual(r.calls("dig"), []);
});

test("a night in a closed cell with its top closed stays there, and the next flow waits there again: no walk, no dig", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); closeCell(r, 0, true);
  let checks = 0;
  const first = await clock.settle(digShelterFlow({ ...r.context, dayCame: async () => ++checks >= 4 }), 100, 20);
  assert.equal(first.status, "done", detailOf(first));
  assert.match(detailOf(first), /waited in the closed cell I already stood in.*I did not dig out: any walk digs out/u);
  let later = 0;
  const second = await clock.settle(digShelterFlow({ ...r.context, dayCame: async () => ++later >= 3 }), 100, 20);
  assert.equal(second.status, "done", detailOf(second));
  assert.match(detailOf(second), /waited in the closed cell I already stood in/u);
  assert.deepEqual(r.walks(), []);
  assert.deepEqual(r.calls("dig"), []);
});

test("a closed cell opened again at every second check: the fifth cause fails the flow after four resumes", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  // The support lets each re-open be roofed again from the carried dirt, so the wait goes on until the causes run out.
  const r = rig(); closeCell(r, 0, true, true);
  let checks = 0;
  const dayCame = async () => { checks += 1; if (checks % 2 === 0) r.runtime.world.set("0,66,0", "air"); return checks >= 60; };
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame }), 500, 20);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /could not stay in the closed cell at 0 64 0: the cell was opened; gave up after 4 resumes; now at 0 64 0; call dig_shelter again where you are/u);
  assert.equal(r.calls("place").length, 4, "one roof per re-open the flow saw, no more after the fifth cause");
  assert.deepEqual(r.walks(), []);
});

test("the fifth interruption ends in a closed cell: the failure says to stay, never to go elsewhere", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig();
  let hits = 0;
  intercept(r, (tool, input) => {
    if (tool !== "raw_action" || input.operation !== "dig") return null;
    if (++hits === 5) { r.moveTo(2.5, 64, 0.5); closeCell(r, 2, true); }
    return failed("[HOSTILE_CONTACT] a zombie hit me");
  });
  const result = await clock.settle(digShelterFlow(r.context), 100, 20);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /gave up after 4 resumes; now at 2 64 0; you are in a walled cell here: call dig_shelter again, do not walk out/u);
  assert.doesNotMatch(detailOf(result), /go_to/u);
});

test("moved far while the body is held during a walk back: the old walk is not sent, a new search digs there", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig();
  let pushed = false, hidden = false, looks = 0;
  const walkedOut: Readonly<Record<string, unknown>>[] = [];
  intercept(r, (tool, input) => {
    if (!pushed && tool === "raw_action" && input.operation === "dig") { pushed = true; r.moveTo(2.5, 64, 0.5); return failed("[HOSTILE_CONTACT] a zombie hit me"); }
    if (tool !== "navigate") return null;
    if (hidden) { walkedOut.push(input); return null; }
    hidden = true; closeCell(r, 2, true);
    return failed("ACTION_BUSY: reflex", "refused");
  });
  const dayCame = async () => {
    if (hidden && ++looks === 4) r.moveTo(40.5, 64, 0.5);
    return looks >= 20;
  };
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame }), 500, 20);
  assert.deepEqual(walkedOut.filter((walk) => Number(walk.x) < 20), []);
  assert.ok(r.calls("dig").some((dig) => Number(dig.x) >= 34), "the search runs where the bot is now");
  assert.equal(result.status, "done", detailOf(result));
});

test("stopped in the slice before the second roof try: stopped, one place, no timer left", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig({ timings: { waitSliceMs: 60_000 } }); closeCell(r, 0, false, true);
  let places = 0;
  intercept(r, (tool, input) => {
    if (tool !== "raw_action" || input.operation !== "place") return null;
    places += 1; setTimeout(() => r.controller.abort(), 10);
    return failed("[ACTION_REFUSED] the place is refused");
  });
  const result = await clock.settle(digShelterFlow(r.context), 1_000, 20);
  assert.equal(result.status, "stopped");
  assert.equal(places, 1);
  assert.deepEqual(r.walks(), []);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("stopped during a hold entered from a busy walk: stopped, no walk sent again, no timer left", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig({ timings: { waitSliceMs: 1_000 } });
  const walkedOut = hideDuring(r, "busy", 0, (tool) => tool === "navigate");
  setTimeout(() => r.controller.abort(), 2_500);
  const result = await clock.settle(digShelterFlow({ ...r.context, areas: [OWN_COLUMN_PROTECTED] }), 10_000, 100);
  assert.equal(result.status, "stopped");
  assert.deepEqual(walkedOut, []);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

/** Fails every closed-cell read (3 by 3 by 3) while `failing` answers true; the search's wide box read is untouched. */
function failCellReads(r: ReturnType<typeof rig>, failing: () => boolean) {
  const read = r.runtime.blocksIn.bind(r.runtime);
  r.runtime.blocksIn = async (min, max) => {
    if (max.x - min.x === 2 && failing()) throw new Error("[MCP_CALL_FAILED] view_blocks: no answer");
    return read(min, max);
  };
}

test("a closed-cell read that fails: today's flow, she walks to a spot or digs", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); closeCell(r, 0, true);
  failCellReads(r, () => true);
  r.onPlace(() => r.dayIn(20));
  const result = await clock.settle(digShelterFlow(r.context), 200, 20);
  assert.ok(r.walks().length > 0 || r.calls("dig").length > 0, "not held: the flow walks and digs");
  assert.doesNotMatch(detailOf(result), /closed cell/u);
});

test("a closed-cell read that fails during the wait is not an opened cell: she keeps waiting", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); closeCell(r, 0, true);
  let checks = 0;
  // The first look at the sky is the flow's start, the second the hold's first: only the reads of the wait fail.
  failCellReads(r, () => checks >= 2);
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame: async () => ++checks >= 4 }), 100, 20);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /resumes: 0; health 20 of 20$/u);
  assert.deepEqual(r.walks(), []);
});

test("stopped during the wait in a closed cell: stopped, nothing sent and no timer left", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig({ timings: { waitSliceMs: 60_000 } }); closeCell(r, 0, true);
  setTimeout(() => r.controller.abort(), 20);
  const result = await clock.settle(digShelterFlow(r.context), 100, 20);
  assert.equal(result.status, "stopped");
  assert.deepEqual(r.runtime.submitted, []);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("by day with minutes, a closed cell is held until the minutes end: no walk, no dig", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig({ dayCame: async () => true, timings: { minuteMs: 10, waitSliceMs: 1 } }); closeCell(r, 0, true);
  let now = 0;
  const result = await clock.settle(digShelterFlow({ ...r.context, now: () => now, alive: () => { now += 5; } }, { minutes: 2 }), 100, 5);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /waited in the closed cell I already stood in at 0 64 0/u);
  assert.equal(now, 20);
  assert.deepEqual(r.runtime.submitted, []);
});

test("open top and nothing to roof it: the bot's own column is dug before a cheaper spot", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig({ inventory: [{ name: "wooden_pickaxe", count: 1 }] });
  openColumn(r, 2); closeCell(r, 0, false);
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame: dayAtCheck(12) }), 200, 20);
  assert.deepEqual([r.calls("dig")[0]?.x, r.calls("dig")[0]?.z], [0, 0]);
  assert.deepEqual(r.walks().filter((walk) => walk.range === 0), []);
  assert.doesNotMatch(detailOf(result), /walled cell|closed cell/u);
});

test("open top, nothing to roof it, and no hole fits its own column: another spot is walked to, the cell is not kept", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig({ inventory: [{ name: "wooden_pickaxe", count: 1 }] });
  openColumn(r, 2); closeCell(r, 0, false);
  r.runtime.world.set("0,60,0", "air");
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame: dayAtCheck(12) }), 200, 20);
  assert.equal(r.walks()[0]?.range, 0);
  assert.notDeepEqual([r.walks()[0]?.x, r.walks()[0]?.z], [0, 0]);
  assert.doesNotMatch(detailOf(result), /walled cell|closed cell/u);
});

/** A night that ends at the `checks`-th look at the sky. */
function dayAtCheck(checks: number) {
  let seen = 0;
  return async () => ++seen >= checks;
}

/**
 * The hostile reflex's hide: a shell closes around the bot at cell `x` while the flow's action is out. The action it
 * cut fails (`hit`), or is refused as busy while the reflex still holds the body (`busy`). `when` picks the action, once.
 * The returned list holds the navigates the flow sends after the hide.
 */
function hideDuring(r: ReturnType<typeof rig>, outcome: "hit" | "busy", x: number, when: (tool: string, input: Readonly<Record<string, unknown>>) => boolean) {
  const walkedOut: Readonly<Record<string, unknown>>[] = [];
  let hidden = false;
  intercept(r, (tool, input) => {
    if (!hidden && when(tool, input)) {
      hidden = true; r.moveTo(x + 0.5, 64, 0.5); closeCell(r, x, true);
      return outcome === "busy" ? failed("ACTION_BUSY: reflex", "refused") : failed("[HOSTILE_CONTACT] a zombie hit me");
    }
    if (hidden && tool === "navigate") walkedOut.push(input);
    return null;
  });
  return walkedOut;
}

for (const outcome of ["hit", "busy"] as const) {
  test(`a hide during the walk to a spot (${outcome}): no walk out of the closed cell`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = rig();
    const walkedOut = hideDuring(r, outcome, 0, (tool) => tool === "navigate");
    const result = await clock.settle(digShelterFlow({ ...r.context, areas: [OWN_COLUMN_PROTECTED], dayCame: dayAtCheck(12) }), 500, 20);
    assert.deepEqual(walkedOut, []);
    assert.deepEqual(r.calls("dig"), []);
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), /waited in the closed cell I already stood in/u);
  });
}

test("a hide during the last walk to a spot: the closed cell is held, not a failure that sends her elsewhere", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig();
  let walks = 0;
  const walkedOut = hideDuring(r, "hit", 0, (tool) => tool === "navigate" && ++walks === 3);
  r.runtime.failures.navigate = "[NO_PATH] no route";
  const result = await clock.settle(digShelterFlow({ ...r.context, areas: [OWN_COLUMN_PROTECTED], dayCame: dayAtCheck(12) }), 500, 20);
  assert.deepEqual(walkedOut, []);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /waited in the closed cell I already stood in/u);
});

test("a hide during a dig: no walk out of the closed cell, and the interruption is listed", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig();
  const walkedOut = hideDuring(r, "hit", 2, (tool, input) => tool === "raw_action" && input.operation === "dig");
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame: dayAtCheck(12) }), 500, 20);
  assert.deepEqual(walkedOut, []);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /waited in the closed cell I already stood in.*resumes: 1 \(\[HOSTILE_CONTACT\]/u);
});

test("a hide during the dug wait: no walk out of the closed cell", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig();
  r.onPlace(() => setTimeout(() => { r.moveTo(3.5, 64, 0.5); closeCell(r, 3, true); }, 1));
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame: dayAtCheck(20) }), 500, 20);
  assert.deepEqual(r.walks(), []);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /waited in the closed cell I already stood in at 3 64 0.*resumes: 1 \(left the hole at 3 64 0\)/u);
});

test("a hide that holds the body during a walk back to the hole: the walk back is not sent again", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig();
  let pushed = false, hidden = false;
  const walkedOut: unknown[] = [];
  intercept(r, (tool, input) => {
    if (!pushed && tool === "raw_action" && input.operation === "dig") { pushed = true; r.moveTo(2.5, 64, 0.5); return failed("[HOSTILE_CONTACT] a zombie hit me"); }
    if (tool !== "navigate") return null;
    if (hidden) { walkedOut.push(input); return null; }
    hidden = true; closeCell(r, 2, true);
    return failed("ACTION_BUSY: reflex", "refused");
  });
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame: dayAtCheck(12) }), 500, 20);
  assert.deepEqual(walkedOut, []);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /waited in the closed cell I already stood in at 2 64 0/u);
});

/** A death in the cell: she is at the respawn, 300 blocks off. */
const respawnFar = (r: ReturnType<typeof rig>) => r.moveTo(300.5, 64, 0.5);
const isNearOldCell = (input: Readonly<Record<string, unknown>>) => Number(input.x) < 290;

test("a death in the wait: nothing is placed or walked back at the old cell, the search runs at the respawn", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); closeCell(r, 0, false, true);
  let checks = 0;
  const dayCame = async () => { checks += 1; if (checks === 2) respawnFar(r); return checks >= 20; };
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame }), 500, 20);
  assert.equal(r.calls("place").filter(isNearOldCell).length, 1, "only the roof placed before the death");
  assert.deepEqual([...r.walks(), ...r.calls("dig")].filter(isNearOldCell), []);
  assert.ok(r.calls("dig").some((dig) => !isNearOldCell(dig)), "the search runs at the respawn");
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /resumes: 1 \(left the cell at 0 64 0\)/u);
});

/** Sets the health the fake reports; the shelter's health line reads it before the stay and after it. */
function setHealth(r: ReturnType<typeof rig>, health: number, food = 20) {
  r.runtime.snapshot = { ...r.runtime.snapshot, health, food };
}

test("a dug hole ends with the health line: health rose 12 -> 14 during the wait, at food 20", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); setHealth(r, 12);
  r.onPlace(() => { setHealth(r, 14); r.dayIn(20); });
  const result = await clock.settle(digShelterFlow(r.context), 200, 20);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /; resumes: 0; health 12 -> 14 of 20$/u);
});

test("a stay that did not heal names the normal food it carries in the eat step, not an avoided one with more points", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig({ inventory: [{ name: "dirt", count: 4 }, stackOf("rotten_flesh", 3), stackOf("mutton", 2)] });
  setHealth(r, 12, 17);
  r.runtime.snapshot = { ...r.runtime.snapshot, foods: [{ name: "rotten_flesh", count: 3, points: 4, saturation: 0.8 }, { name: "mutton", count: 2, points: 2, saturation: 1.2 }] };
  r.onPlace(() => r.dayIn(20));
  const result = await clock.settle(digShelterFlow(r.context), 200, 20);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /; health 12 of 20 before and after: nothing healed; food is 17\/20 and health comes back only at 18 or more; you carry mutton: \{"skill":"eat","food":"mutton"\}$/u);
});

test("a stay with no food that did not heal ends with the get_items step, then the night and the hostile", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); setHealth(r, 8, 12);
  const zombie = { name: "zombie", position: { x: SURFACE.x + 6, y: SURFACE.y, z: SURFACE.z } };
  r.onPlace(() => {
    r.runtime.snapshot = { ...r.runtime.snapshot, foods: [], clock: { phase: "night", minutesUntilChange: 5 }, hostiles: [zombie] };
    r.dayIn(20);
  });
  const result = await clock.settle(digShelterFlow(r.context), 200, 20);
  assert.equal(result.status, "done", detailOf(result));
  const blocks = Math.round(distanceBetween(zombie.position, r.runtime.snapshot.position));
  assert.match(detailOf(result), new RegExp(`; you carry no food: get_items food; it is still night outside; hostile mobs near: zombie ${blocks} blocks$`, "u"));
});

test("a closed cell held to day ends with the health line too, the cell and the hole named as before", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); openColumn(r, 2); setHealth(r, 12);
  const cellsAt = r.runtime.cellsAt.bind(r.runtime);
  r.runtime.cellsAt = async (...args) => { const cells = await cellsAt(...args); r.moveTo(2.5, 61, 0.5); return cells; };
  r.onPlace(() => r.dayIn(20));
  const result = await clock.settle(digShelterFlow(r.context), 100, 20);
  assert.match(detailOf(result), /roofed with dirt at 2 61 0.*; health 12 of 20 before and after: nothing healed$/u);
});

test("a hole reached, then a search at a new spot where nothing is dug: the result still ends with the health line", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); setHealth(r, 12);
  let moved = false;
  intercept(r, (tool) => (moved && tool === "raw_action" ? failed("dig refused") : null));
  r.onPlace(() => setTimeout(() => { moved = true; setHealth(r, 8); r.moveTo(20.5, 64, 0.5); }, 5));
  const result = await clock.settle(digShelterFlow(r.context), 500, 20);
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /; health 12 -> 8 of 20: you lost health$/u);
});

test("a status read that fails after the climb leaves the result as it is: no health line", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig(); setHealth(r, 12);
  let broken = false;
  const status = r.runtime.status.bind(r.runtime);
  r.runtime.status = async () => { if (broken) throw new Error("status unreadable"); return status(); };
  const navigate = r.runtime.succeedEffects.navigate!;
  r.runtime.succeedEffects.navigate = (input) => { navigate(input); if (input.range === 1) broken = true; };
  r.onPlace(() => r.dayIn(20));
  const result = await clock.settle(digShelterFlow(r.context), 200, 20);
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /climbed out; resumes: 0$/u);
});

test("three unreachable spots, no hole and no closed cell: failed with no health line", async () => {
  const r = rig(); setHealth(r, 12);
  r.runtime.failures.navigate = "[NO_PATH] no route";
  const result = await digShelterFlow({ ...r.context, areas: [OWN_COLUMN_PROTECTED] });
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /^could not reach any of 3 spots to dig in/u);
  assert.doesNotMatch(detailOf(result), /health/u);
});

test("a death in the slice before the second roof try: no second place, the search runs at the respawn", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig({ timings: { waitSliceMs: 1_000 } }); closeCell(r, 0, false, true);
  let oldPlaces = 0;
  intercept(r, (tool, input) => {
    if (tool !== "raw_action" || input.operation !== "place" || !isNearOldCell(input)) return null;
    oldPlaces += 1;
    setTimeout(() => respawnFar(r), 10);
    return failed("[ACTION_REFUSED] the place is refused");
  });
  const result = await clock.settle(digShelterFlow({ ...r.context, dayCame: dayAtCheck(20) }), 60_000, 100);
  assert.equal(oldPlaces, 1);
  assert.deepEqual([...r.walks(), ...r.calls("dig")].filter(isNearOldCell), []);
  assert.ok(r.calls("dig").some((dig) => !isNearOldCell(dig)), "the search runs at the respawn");
  assert.equal(result.status, "done", detailOf(result));
});

/**
 * Run set 64, Dara r64b 14.0: a reflex's hide dug down from her hole and capped itself in. She is four cells under the
 * surface cell 0 64 0, in a closed cell whose roof (62) is a cell the shelter has dug or has still to dig.
 */
function hideUnderTheHole(r: ReturnType<typeof rig>) {
  for (const y of [60, 61]) r.runtime.world.set(`0,${y},0`, "air");
  r.runtime.world.set("0,62,0", "dirt");
  r.moveTo(0.5, 60, 0.5);
}

/**
 * The hide comes at the second dig: it cuts the dig (`hit`), holds the body as the dig is sent (`busy`), or comes just
 * after the cell was dug (`dug`). Returns the height of every dig asked of the body.
 */
function hideAtSecondDig(r: ReturnType<typeof rig>, fate: "hit" | "busy" | "dug"): number[] {
  const asked: number[] = [];
  let hidden = false;
  intercept(r, (tool, input) => {
    if (tool !== "raw_action" || input.operation !== "dig") return null;
    asked.push(Number(input.y));
    if (hidden || input.y !== 62 || fate === "dug") return null;
    hidden = true; hideUnderTheHole(r);
    return fate === "busy" ? failed("ACTION_BUSY: reflex", "refused") : failed("[HOSTILE_CONTACT] a zombie hit me");
  });
  if (fate === "dug") {
    const dug = r.runtime.succeedEffects.raw_action!;
    r.runtime.succeedEffects.raw_action = (input) => { dug(input); if (input.operation === "dig" && input.y === 62) hideUnderTheHole(r); };
  }
  return asked;
}

for (const [fate, cause] of [["hit", "[HOSTILE_CONTACT] a zombie hit me"], ["busy", "left the hole"], ["dug", "left the hole"]] as const) {
  test(`hidden under her hole at the second dig (${fate}): no further dig and no walk, she waits there, and so does the next shelter`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = rig();
    const asked = hideAtSecondDig(r, fate);
    const result = await clock.settle(digShelterFlow({ ...r.context, dayCame: dayAtCheck(12) }), 500, 20);
    assert.deepEqual(asked, [63, 62]);
    assert.deepEqual(r.walks(), []);
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), /waited in the closed cell I already stood in at 0 60 0/u);
    assert.ok(detailOf(result).includes(`resumes: 1 (${cause})`), detailOf(result));
    // Next action from that cell.
    const next = await clock.settle(digShelterFlow({ ...r.context, dayCame: dayAtCheck(6) }), 500, 20);
    assert.match(detailOf(next), /waited in the closed cell I already stood in at 0 60 0/u);
    assert.deepEqual([asked, r.walks()], [[63, 62], []]);
  });
}

test("a roof refused on the full-depth hole, then hidden under it: no walk back up to its floor", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig({ timings: { landingMs: 0, waitSliceMs: SLICE_MS }, dayCame: async () => clock.now() >= DAY_AT_MS });
  let places = 0;
  intercept(r, (tool, input) => {
    if (tool !== "raw_action" || input.operation !== "place") return null;
    places += 1;
    return failed(STILL_AIR);
  });
  const flow = digShelterFlow(r.context);
  await clock.advance(5_000);
  hideUnderTheHole(r);
  const result = await clock.settle(flow, DAY_AT_MS + 60_000, 1_000);
  assert.equal(places, 1, "no roof try from under the hole");
  assert.deepEqual(r.walks(), [CLIMB_WALK], "only the climb out at day");
  assert.equal(result.status, "done", detailOf(result));
});

test("outside words name the night and the three nearest hostiles, and nothing else", () => {
  const position = { x: 0, y: 64, z: 0 };
  const at = (name: string, x: number, y: number, z: number) => ({ name, position: { x, y, z } });
  const night = { phase: "night" as const, minutesUntilChange: 5 };
  const mobs = [at("skeleton", 9, 64, 0), at("creeper", 2, 67, 6), at("spider", 0, 64, 2.6), at("zombie", 1.4, 64, 0)];
  assert.equal(outsideWords({ position, clock: night, hostiles: mobs }), "it is still night outside; hostile mobs near: zombie 1 blocks, spider 3 blocks, creeper 7 blocks");
  assert.equal(outsideWords({ position, clock: night, hostiles: [] }), "it is still night outside");
  assert.equal(outsideWords({ position, clock: { phase: "day", minutesUntilChange: 5 }, hostiles: [at("zombie", 6, 64, 0)] }), "hostile mobs near: zombie 6 blocks");
  assert.equal(outsideWords({ position, clock: { phase: "day", minutesUntilChange: 5 }, hostiles: [] }), "");
});

// The hole stays shut (plan 2027-01-01-p5-nights Task 5a, spec D4). The fake answers `exitThreats` from `exitAnswer`.
const CREEPER = [{ name: "creeper", distance: 3 }] as const;
/** The result's detail ends with the resume and health words `withResumes` and `withHealthLine` add (unchanged by this task). */
const RESULT_TAIL = "; resumes: 0; health \\d+ of \\d+$";
const EXACT_KEPT = new RegExp(`^sheltered in a hole roofed with dirt at 0 61 0 for \\d+ min; I did not open it: creeper 3 blocks from the way out \\(0 64 0\\)\\. To stay: \\{"skill":"dig_shelter","minutes":<1-15>\\}\\. To leave: go_to a spot away from it\\. Or fight it\\.${RESULT_TAIL}`);
const EXACT_CLIMBED = new RegExp(`^sheltered in a hole roofed with dirt at 0 61 0 for \\d+ min; climbed out${RESULT_TAIL}`);
/** A minutes-by-day shelter on the installed fake clock: a minute is 10 ms of it, and the flow's waits move it. */
function minutesRig(clock: ReturnType<typeof createFakeClock>, extra: Parameters<typeof rig>[0] = {}) {
  const r = rig({ dayCame: async () => true, timings: { minuteMs: 10, waitSliceMs: 1 }, ...extra });
  const told: ShelterHole[] = [];
  const run = (options: { readonly minutes: number }, remembered?: ShelterHole | null) => clock.settle(digShelterFlow({ ...r.context, ...(remembered !== undefined && { remembered }), onHole: (hole) => told.push(hole) }, options), 10_000, 1);
  return { ...r, run, told };
}

test("threat at the exit: no dig, no walk, done, the exact string of spec D4", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = minutesRig(clock);
  r.runtime.exitAnswer = () => CREEPER;
  const result = await r.run({ minutes: 2 });
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(result.keptShut, true);
  assert.match(detailOf(result), EXACT_KEPT);
  assert.deepEqual(r.calls("dig").map((dig) => dig.y), [63, 62, 61]);
  assert.deepEqual(r.walks().filter((walk) => walk.range === 1), []);
  assert.deepEqual(r.runtime.exitReads, [{ x: 0, y: 64, z: 0 }]);
});

test("no threat: climbs out as before, no keptShut", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = minutesRig(clock);
  r.runtime.exitAnswer = () => [];
  const result = await r.run({ minutes: 2 });
  assert.equal(result.status, "done", detailOf(result));
  assert.equal("keptShut" in result, false);
  assert.match(detailOf(result), EXACT_CLIMBED);
  assert.deepEqual(r.calls("dig").map((dig) => dig.y), [63, 62, 61, 63]);
});

test("out of the hole: no look at the exit, the walk-back failure stays as today", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = minutesRig(clock);
  // Once the roof is placed the flow walks back into the hole; that walk is refused every time, so the bot stands out of it.
  r.onPlace(() => { r.moveTo(0.5, 64, 0.5); r.runtime.failures.navigate = "[NO_PATH] the walk back in is blocked"; });
  r.runtime.exitAnswer = () => CREEPER;
  const result = await r.run({ minutes: 2 });
  assert.equal(result.status, "failed", detailOf(result));
  assert.match(detailOf(result), /^could not return to the hole: \[NO_PATH\] the walk back in is blocked; gave up after 4 resumes; now at 0 64 0;/);
  assert.equal("keptShut" in result, false);
  assert.deepEqual(r.runtime.exitReads, []);
});

test("first climb dug the roof and failed, threat on the second look: open-hole words, memory told roofed false", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = minutesRig(clock);
  // The first look is clear; the climb digs the roof and its walk fails; the second look sees the creeper.
  r.runtime.exitAnswer = () => (r.runtime.exitReads.length === 1 ? [] : CREEPER);
  r.runtime.failNext.navigate = { error: "the way out is blocked" };
  const result = await r.run({ minutes: 2 });
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(result.keptShut, true);
  assert.match(detailOf(result), new RegExp(`^my hole is open above me: creeper 3 blocks from the way out \\(0 64 0\\)\\. To stay: \\{"skill":"dig_shelter","minutes":<1-15>\\}\\. To leave: go_to a spot away from it\\. Or fight it\\.; resumes: 1 \\([^)]*\\); health \\d+ of \\d+$`));
  assert.deepEqual(r.told.at(-1), { x: 0, y: 64, z: 0, depth: 3, roofed: false });
});

test("stop during the read: stopped", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = minutesRig(clock);
  r.runtime.exitAnswer = () => { r.controller.abort(); return []; };
  const result = await r.run({ minutes: 2 });
  assert.equal(result.status, "stopped", detailOf(result));
  assert.deepEqual(r.calls("dig").map((dig) => dig.y), [63, 62, 61]);
  assert.deepEqual(r.walks().filter((walk) => walk.range === 1), []);
});

// Next action from a remembered hole (plan Task 5a step 2): `dig_shelter minutes 1` walks into its own hole and digs nothing.
// The pocket's cell: none (a plain roofed hole), air (the bed taken back), a white bed (left standing, as `sleep` leaves it).
const REMEMBERED_NEXT_ROWS = [
  { name: "a plain roofed hole", pocket: null },
  { name: "a bed shelter's hole, pocket side open and the bed taken back", pocket: "air" },
  { name: "a bed shelter's hole, bed left standing in its pocket", pocket: "white_bed" },
] as const;
for (const row of REMEMBERED_NEXT_ROWS) {
  test(`${row.name}: dig_shelter minutes 1 digs nothing, then climbs out`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = minutesRig(clock);
    openColumn(r, 0);
    r.runtime.world.set("0,63,0", "dirt");
    if (row.pocket !== null) r.runtime.world.set("1,61,0", row.pocket);
    if (row.pocket === "white_bed") r.runtime.blockTags = { ...r.runtime.blockTags, white_bed: ["beds"] };
    r.moveTo(0.5, 61, 0.5);
    const result = await r.run({ minutes: 1 }, { x: 0, y: 64, z: 0, depth: 3, roofed: true });
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), EXACT_CLIMBED);
    assert.deepEqual(r.calls("dig").map((dig) => dig.y), [63]);
  });
}

/** The remembered hole of the rig's column at full depth (`dig_shelter`'s own record). */
const FULL_HOLE: ShelterHole = { x: 0, y: 64, z: 0, depth: 3, roofed: true };

// A roof that is gone from the world, whatever the record says, is placed again; nothing below the floor is dug.
const OPEN_ROOF_ROWS = [
  { name: "the record says open, no mob", roofed: false, threat: false, digs: [63] },
  { name: "somebody took the roof, a mob at the exit", roofed: true, threat: true, digs: [] },
] as const;
for (const row of OPEN_ROOF_ROWS) {
  test(`an open roof on the remembered hole (${row.name}) is closed first`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = minutesRig(clock);
    openColumn(r, 0);
    r.moveTo(0.5, 61, 0.5);
    if (row.threat) r.runtime.exitAnswer = () => CREEPER;
    const result = await r.run({ minutes: 1 }, { ...FULL_HOLE, roofed: row.roofed });
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(keptShutOf(result), row.threat, detailOf(result));
    assert.equal(r.calls("place").length, 1);
    assert.deepEqual(r.calls("dig").map((dig) => dig.y), row.digs);
  });
}

// An unfinished hole (a stop after one or two digs) is dug on to the full depth and roofed (review 2027-01-02 B1).
for (const depth of [1, 2]) for (const time of ["night", "day"] as const) {
  test(`${time}, unfinished open hole ${depth} deep: dig_shelter again digs it on and closes it`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = time === "day" ? minutesRig(clock) : rig();
    for (let d = 1; d <= depth; d++) r.runtime.world.set(`0,${64 - d},0`, "air");
    refuseMidAir(r);
    r.moveTo(0.5, 64 - depth, 0.5);
    if (time === "night") r.dayIn(3000);
    else r.runtime.exitAnswer = () => CREEPER;
    const remembered = { ...FULL_HOLE, depth, roofed: false };
    const result = await clock.settle(digShelterFlow({ ...r.context, remembered }, time === "day" ? { minutes: 1 } : {}), 60_000, 1);
    assert.equal(keptShutOf(result), time === "day", detailOf(result));
    assert.match(detailOf(result), /roofed with dirt at 0 61 0/u);
    // By night the climb then digs the roof.
    assert.deepEqual(r.calls("dig").map((dig) => dig.y).slice(0, 3 - depth), [63, 62, 61].slice(depth));
    if (time === "day") assert.equal(r.calls("dig").length, 3 - depth);
  });
}

// A bed pocket is beside a hole of full depth only, and never diagonal to it.
const NOT_IN_IT_ROWS = [
  { name: "beside an unfinished hole", depth: 2, position: { x: 1.5, y: 62, z: 0.5 }, open: ["0,63,0", "0,62,0", "1,62,0"] },
  { name: "diagonal to a full hole", depth: 3, position: { x: 1.5, y: 61, z: 1.5 }, open: ["0,63,0", "0,62,0", "0,61,0", "1,61,1", "1,62,1"] },
] as const;
for (const row of NOT_IN_IT_ROWS) {
  test(`a bot ${row.name}, on its floor row, is not in it`, async () => {
    const r = rig();
    for (const cell of row.open) r.runtime.world.set(cell, "air");
    const status = { position: row.position, dimension: "minecraft:overworld" };
    assert.equal(await readMyHole(r.runtime, status, { ...FULL_HOLE, depth: row.depth }), null);
  });
}

test("night, a side of the hole broken open at its floor: another hole is dug", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig();
  openColumn(r, 0);
  r.runtime.world.set("0,63,0", "dirt");
  for (const x of [1, 2, 3]) for (const y of [61, 62, 63]) r.runtime.world.set(`${x},${y},0`, "air");
  r.moveTo(0.5, 61, 0.5);
  r.dayIn(3000);
  const result = await clock.settle(digShelterFlow({ ...r.context, remembered: FULL_HOLE }), 60_000, 1);
  assert.doesNotMatch(detailOf(result), /at 0 61 0/u);
  assert.notEqual(r.calls("dig").length, 0);
});

test("night, after a climb out: dig_shelter again never waits with the head out, on the dirt it climbed on", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = rig();
  r.runtime.world.set("0,63,0", "air"); // 61 and 62 hold the dirt of the climb
  r.moveTo(0.5, 63, 0.5);
  r.runtime.exitAnswer = () => CREEPER;
  let waitedOpen = 0;
  // Both refusals are assumed of the game (unverified); only the code before the fix reaches them.
  intercept(r, (tool, input) => {
    const feet = Math.floor(r.runtime.snapshot.position.y);
    if (tool === "raw_action" && input.operation === "place" && Number(input.y) >= feet && Number(input.y) <= feet + 1) return failed("the bot stands there");
    return tool === "navigate" && input.range === 0 ? failed("[NAVIGATION_TARGET_UNSUPPORTED] solid cell") : null;
  });
  r.dayIn(3000);
  const alive = () => { if (r.runtime.snapshot.position.y >= 63) waitedOpen += 1; };
  await clock.settle(digShelterFlow({ ...r.context, alive, remembered: FULL_HOLE }), 60_000, 1);
  assert.equal(waitedOpen, 0);
});

// A remembered hole that is no longer whole, or is of another world, is searched again.
const NOT_MY_HOLE_ROWS: readonly { readonly name: string; readonly hole: ShelterHole; readonly prepare: (r: ReturnType<typeof rig>) => void }[] = [
  { name: "a cell beside it is unloaded", hole: FULL_HOLE, prepare: (r) => { r.runtime.unloadedCells.add("1,62,0"); } },
  { name: "it is in the Nether", hole: { ...FULL_HOLE, dimension: "minecraft:the_nether" }, prepare: () => undefined },
  { name: "its record has no dimension and the bot is in the Nether", hole: FULL_HOLE, prepare: (r) => { r.runtime.snapshot = { ...r.runtime.snapshot, dimension: "minecraft:the_nether" }; } },
  { name: "a pocket beside it is open at its end", hole: FULL_HOLE, prepare: (r) => { for (const x of [1, 2, 3]) r.runtime.world.set(`${x},61,0`, "air"); } },
  { name: "a pocket beside it holds water", hole: FULL_HOLE, prepare: (r) => { r.runtime.world.set("1,61,0", "air"); r.runtime.world.set("2,61,0", "water"); } },
];
for (const row of NOT_MY_HOLE_ROWS) {
  test(`a remembered hole is not taken when ${row.name}: the search runs`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = minutesRig(clock);
    openColumn(r, 0);
    r.runtime.world.set("0,63,0", "dirt");
    r.moveTo(0.5, 61, 0.5);
    row.prepare(r);
    r.runtime.exitAnswer = () => CREEPER;
    const result = await r.run({ minutes: 1 }, row.hole);
    assert.ok(r.runtime.viewReads.box > 0, `no ground was searched: ${detailOf(result)}`);
    // The remembered hole answers "sheltered in ... at 0 61 0"; the search holds the closed cell or digs another hole.
    assert.doesNotMatch(detailOf(result), /^sheltered in a hole roofed with dirt at 0 61 0/u);
  });
}

// From the bed pocket's floor the bot walks to the shaft floor and digs nothing (review 2027-01-02 S1), also when that
// walk is refused or cut by a stop.
const POCKET_ROWS = [
  { name: "the near cell", x: 1.5, walk: "arrives" },
  { name: "the far cell", x: 2.5, walk: "arrives" },
  { name: "the walk fails", x: 1.5, walk: "fails" },
  { name: "a stop comes during the walk", x: 1.5, walk: "stopped" },
] as const;
for (const row of POCKET_ROWS) {
  test(`in the kept hole's bed pocket with a mob at the exit, ${row.name}: nothing is dug`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
    const r = minutesRig(clock);
    openColumn(r, 0);
    r.runtime.world.set("0,63,0", "dirt");
    for (const pocket of [1, 2]) for (const y of [61, 62]) r.runtime.world.set(`${pocket},${y},0`, "air");
    r.moveTo(row.x, 61, 0.5);
    r.runtime.exitAnswer = () => CREEPER;
    const asked: Readonly<Record<string, unknown>>[] = [];
    if (row.walk === "fails") r.runtime.failNext.navigate = { error: "no path" };
    intercept(r, (tool, input) => {
      if (tool === "navigate") asked.push(input);
      if (tool === "navigate" && row.walk === "stopped") r.controller.abort();
      return null;
    });
    const result = await r.run({ minutes: 1 }, FULL_HOLE);
    assert.equal(result.status, row.walk === "stopped" ? "stopped" : "done", detailOf(result));
    assert.equal(keptShutOf(result), row.walk !== "stopped", detailOf(result));
    assert.deepEqual(asked, [{ x: 0, y: 61, z: 0, range: 0, open_own_plots: true }]);
    assert.deepEqual(r.calls("dig"), []);
  });
}

test("kept again on the next stay, and a walk out once the mob is gone: the hole is never dug deeper", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _installed = clock.install();
  const r = minutesRig(clock);
  openColumn(r, 0);
  r.runtime.world.set("0,63,0", "dirt");
  r.moveTo(0.5, 61, 0.5);
  const hole = { x: 0, y: 64, z: 0, depth: 3, roofed: true };
  r.runtime.exitAnswer = () => CREEPER;
  const first = await r.run({ minutes: 1 }, hole);
  assert.equal(keptShutOf(first), true, detailOf(first));
  assert.equal(sendAgainOf(first), true);
  const second = await r.run({ minutes: 1 }, hole);
  assert.equal(keptShutOf(second), true, detailOf(second));
  assert.match(detailOf(second), EXACT_KEPT);
  assert.deepEqual(r.calls("dig"), []);
  r.runtime.exitAnswer = () => [];
  const third = await r.run({ minutes: 1 }, hole);
  assert.equal(third.status, "done", detailOf(third));
  assert.match(detailOf(third), EXACT_CLIMBED);
  assert.deepEqual(r.calls("dig").map((dig) => dig.y), [63]);
  assert.equal(r.walks().filter((walk) => walk.range === 1).length, 1);
});
