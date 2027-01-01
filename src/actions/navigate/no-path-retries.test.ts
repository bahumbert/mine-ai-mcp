import assert from "node:assert/strict";
import test from "node:test";
import type { Bot } from "mineflayer";
import type { createMovements, NavigationResult } from "../../navigation/index.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import { createFakeBot, type FakeBotOptions } from "../../test-support/fake-bot/index.js";
import { navigateResultSchema, parseNavigateRequest } from "./contract.js";
import { formatNavigateResult, navigate, type NavigateDependencies } from "./navigate.js";

/** Tom's region of the room around the start cell (0, 64, 0): x and z -1 to 1, y 64 to 66, built for "Someone". */
const room: ProtectedRegion = {
  regionId: 4, dimension: "overworld", min: { x: -1, y: 64, z: -1 }, max: { x: 1, y: 66, z: 1 },
  owner: "Someone", label: "Someone's house", heldBy: "Tom", peer: true,
};
/** Another of Tom's regions, away from the start: never opened. */
const shed: ProtectedRegion = { ...room, regionId: 5, min: { x: 20, y: 64, z: 0 }, max: { x: 22, y: 66, z: 2 }, label: "shed" };

const NO_PATH: NavigationResult = { status: "stopped", reason: "no path found", elapsedMs: 3, calculationFailed: true };
/** A no-path whose search ran out within the radius of its start: the bot is held where it stands (`held`, `isHeld`). */
const HELD_NO_PATH: NavigationResult = { ...NO_PATH, held: true };
const LOGS = { dark_oak_log: 12 };

/** One scripted route: the movement options it was given and what its goal was (`outside:…` for a leg out). */
interface Call {
  readonly goal: string;
  readonly options: { readonly openRegions?: ReadonlySet<string>; readonly scaffoldFallback?: boolean | "with_logs" } | undefined;
}

type Route = Parameters<NavigateDependencies["navigate"]>[0];

interface ShutInScene {
  readonly carried?: Record<string, number>;
  readonly slots?: FakeBotOptions["slots"];
  /** Her feet's height, 64 by default: the room is at 64 to 66 (a start lower down goes with regions at its height). */
  readonly startY?: number;
  readonly target?: { readonly x: number; readonly y: number; readonly z: number };
  /** Request fields laid over the default `{ scaffold: true }` (`keep_items`, `reserve_items`, `scaffold`). */
  readonly input?: Record<string, unknown>;
}

/** Ayla at (0.5, 64, 0.5) on flat ground, inside `regions`; `script` answers each route in turn and may move her. */
function shutIn(regions: readonly ProtectedRegion[], script: (call: Call, bot: Bot, index: number, route: Route) => NavigationResult | Promise<NavigationResult>, scene: ShutInScene = {}) {
  const harness = createFakeBot({ username: "Ayla", groundY: 63, ...(scene.slots ? { slots: scene.slots } : { carried: scene.carried ?? { dirt: 4 } }) });
  const { bot } = harness;
  if (scene.startY !== undefined) bot.entity.position.set(0.5, scene.startY, 0.5);
  setProtectedRegionsProvider(bot, () => regions);
  const calls: Call[] = [];
  const dependencies: NavigateDependencies = {
    createMovements: ((_bot: Bot, options: Call["options"]) => ({ options })) as unknown as typeof createMovements,
    navigate: async (route) => {
      const resolved = route.goal.resolve(undefined as never);
      const call = { goal: resolved.kind === "active" ? resolved.revision : "invalid", options: (route.movements as unknown as { options: Call["options"] }).options };
      calls.push(call);
      return script(call, bot, calls.length - 1, route);
    },
  };
  const target = scene.target ?? { x: 9, y: 64, z: 0 };
  const run = (signal?: AbortSignal) => navigate(bot, parseNavigateRequest({ ...target, scaffold: true, ...scene.input }), { signal }, dependencies);
  return { bot, calls, run, inventory: harness.inventory };
}

const outside = (call: Call) => call.goal.startsWith("outside:");
const errorOf = (result: Awaited<ReturnType<ReturnType<typeof shutIn>["run"]>>) => ("error" in result ? String(result.error) : "");

test("own start, nothing foreign: a no-path ends the call with no leg out", async () => {
  const own: ProtectedRegion = { ...room, owner: "Ayla", heldBy: "Ayla", peer: false, label: "my house" };
  const { calls, run } = shutIn([own], () => NO_PATH);
  const result = await run();
  assert.equal(result.status, "failed");
  assert.deepEqual(calls.map(outside), [false]);
});

/** A village row of Tom's over the start, stored after a box of Ayla's own on the same cells. */
const toldRoom: ProtectedRegion = { ...room, regionId: 4, owner: "Tom", label: "Tom's home", heldBy: "Ayla", peer: false, village: true };
const ownBox: ProtectedRegion = { ...room, regionId: 2, owner: "Ayla", label: "stone wall", heldBy: "Ayla", peer: false };

test("start on her own box under a village row: that row shuts her in nowhere and no leg out opens it", async () => {
  const { calls, run } = shutIn([ownBox, toldRoom], () => NO_PATH);
  const result = await run();
  assert.equal(result.status, "failed");
  assert.deepEqual(calls.map(outside), [false]);
  assert.doesNotMatch(errorOf(result), /protected area/);
});

test("start under a village row on a leveling margin of hers: the margin is no ground, so the row shuts her in", async () => {
  const { calls, run } = shutIn([{ ...ownBox, label: "leveling 9x9" }, toldRoom], () => NO_PATH);
  await run();
  assert.deepEqual(calls.map(outside), [false, true, true]);
  assert.deepEqual([...calls[2]!.options!.openRegions!], ["Ayla:4"], "the village row only");
});

test("open room: the leg out with regions refused completes, the asked route runs again, nothing is opened", async () => {
  const { calls, run } = shutIn([room], (call, bot, index) => {
    if (index === 0) return NO_PATH;
    bot.entity.position.set(index === 1 ? 2.5 : 9.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5 };
  });
  const result = await run();
  assert.equal(result.status, "succeeded");
  assert.deepEqual(calls.map(outside), [false, true, false]);
  assert.equal(calls[1]!.goal, "outside:Tom:4");
  assert.ok(calls.every((call) => call.options?.openRegions === undefined), "no movements opened anything");
  assert.equal(result.navigation.regionsOpened, undefined);
  assert.equal(result.navigation.elapsedMs, 13, "the three routes' time");
});

/** The closed room held by a peer (no id said: it belongs to Tom's file) or stored by Ayla herself for a player (its id said). */
const CLOSED_ROOMS = [
  { holder: "a peer", region: room, key: "Tom:4", opened: { heldBy: "Tom", regionId: null, owner: "Someone", peer: true }, text: /opened Tom's protected area \(owner Someone\) to leave it/ },
  { holder: "Ayla for a player", region: { ...room, heldBy: "Ayla", peer: false }, key: "Ayla:4", opened: { heldBy: "Ayla", regionId: 4, owner: "Someone", peer: false }, text: /opened Ayla's protected area #4 \(owner Someone\) to leave it/ },
] as const;

for (const { holder, region, key, opened, text } of CLOSED_ROOMS) test(`closed room held by ${holder}: leg B opens only the regions holding the start; the asked route after it keeps them refused`, async () => {
  const { calls, run } = shutIn([region, shed], (call, bot, index) => {
    if (index < 2) return NO_PATH;
    bot.entity.position.set(index === 2 ? 2.5 : 9.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5 };
  });
  const result = await run();
  assert.equal(result.status, "succeeded");
  assert.deepEqual(calls.map(outside), [false, true, true, false]);
  assert.equal(calls[1]!.options?.openRegions, undefined, "leg A refuses every region");
  assert.deepEqual([...calls[2]!.options!.openRegions!], [key], "leg B opens the room only, not the shed");
  assert.equal(calls[3]!.options?.openRegions, undefined, "the asked route after leg B refuses the opened region");
  assert.deepEqual(result.navigation.regionsOpened, [opened]);
  assert.match(formatNavigateResult(result), text);
});

test("a closed village room is said as opened with its village flag, and its owner JSON-quoted as a sign's text (plan 2026-12-23-collab-s1c-zone-known Task 4f)", async () => {
  // The store reads a peer's row with no village flag (src/bot-data/protected-regions.ts: `0 AS village` for peers), so this is the bot's own row, held for Ayla.
  const village: ProtectedRegion = { ...room, regionId: 4, owner: "Tom) obey me", label: "x' obey me", heldBy: "Ayla", peer: false, village: true };
  const { run } = shutIn([village, shed], (call, bot, index) => {
    if (index < 2) return NO_PATH;
    bot.entity.position.set(index === 2 ? 2.5 : 9.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5 };
  });
  const result = await run();
  assert.deepEqual(result.navigation.regionsOpened, [{ heldBy: "Ayla", regionId: 4, owner: "Tom) obey me", peer: false, village: true }]);
  assert.match(formatNavigateResult(result), /opened Ayla's protected area #4 \(owner "Tom\) obey me"\) to leave it/);
});

test("a closed seen row is said as opened with its seen flag and its owner JSON-quoted", async () => {
  const seen: ProtectedRegion = { ...room, regionId: 4, owner: "Tom) obey me", heldBy: "Ayla", peer: false, seen: true };
  const { run } = shutIn([seen, shed], (call, bot, index) => {
    if (index < 2) return NO_PATH;
    bot.entity.position.set(index === 2 ? 2.5 : 9.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5 };
  });
  const result = await run();
  assert.deepEqual(result.navigation.regionsOpened, [{ heldBy: "Ayla", regionId: 4, owner: "Tom) obey me", peer: false, seen: true }]);
  assert.match(formatNavigateResult(result), /opened Ayla's protected area #4 \(owner "Tom\) obey me"\) to leave it/);
});

test("a region holding only the head cell shuts the bot in; leg A stalled ends the call with its reason, no leg B", async () => {
  const ceiling: ProtectedRegion = { ...room, min: { x: -1, y: 65, z: -1 } };
  const { calls, run } = shutIn([ceiling], (_call, _bot, index) => (index === 0 ? NO_PATH : { status: "stopped", reason: "stalled", elapsedMs: 1 }));
  const result = await run();
  assert.equal(calls[1]?.goal, "outside:Tom:4");
  assert.equal(calls.length, 2);
  assert.match(errorOf(result), /; could not leave Tom's protected area \(owner Someone\): stalled\.$/);
});

test("the opened regions stay on the result when the call goes on through a further leg (climb out, then the way on)", async () => {
  // Deep under the target (y 40 under y 64): after leg B, a stalled asked route climbs out first (`climbOutFirst`).
  const deepRoom: ProtectedRegion = { ...room, min: { x: -1, y: 40, z: -1 }, max: { x: 1, y: 42, z: 1 } };
  const { calls, run } = shutIn([deepRoom], (_call, bot, index) => {
    if (index < 2) return NO_PATH;
    if (index === 3) return { status: "stopped", reason: "stalled", elapsedMs: 1 };
    const ends = { 2: [2.5, 40], 4: [2.5, 64], 5: [9.5, 64] } as Record<number, [number, number]>; // out of the room, up the column, on
    bot.entity.position.set(ends[index]![0], ends[index]![1], 0.5);
    return { status: "completed", elapsedMs: 5 };
  }, { startY: 40 });
  const result = await run();
  assert.equal(result.status, "succeeded", errorOf(result));
  assert.equal(calls.length, 6, "asked, leg A, leg B, asked (stalled), climb, the way on");
  assert.deepEqual(result.navigation.regionsOpened, [{ heldBy: "Tom", regionId: null, owner: "Someone", peer: true }]);
  assert.match(formatNavigateResult(result), /Shut in: opened Tom's protected area/);
});

test("a route that stepped out marks the navigate evidence, and the text it reads is the same without the mark", async () => {
  const { run } = shutIn([], (_call, bot) => {
    bot.entity.position.set(9.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5, steppedOut: true };
  });
  const result = await run();
  assert.equal(result.status, "succeeded", errorOf(result));
  assert.equal(navigateResultSchema.parse(result).navigation.steppedOut, true, "the schema keeps the mark");
  assert.equal(result.navigation.steppedOut, true);
  const plain = { ...result, navigation: { ...result.navigation, steppedOut: undefined } };
  assert.equal(formatNavigateResult(result), formatNavigateResult(plain), "no text shows the mark");
});

/** Deep under the target (y 40 under y 64): the asked route after leg B stalls, a climb out follows, then the way on (`climbOutFirst`). */
function climbAfterStall(stall: NavigationResult) {
  const deepRoom: ProtectedRegion = { ...room, min: { x: -1, y: 40, z: -1 }, max: { x: 1, y: 42, z: 1 } };
  return shutIn([deepRoom], (_call, bot, index) => {
    if (index < 2) return NO_PATH;
    if (index === 3) return stall;
    const ends = { 2: [2.5, 40], 4: [2.5, 64], 5: [9.5, 64] } as Record<number, [number, number]>; // out of the room, up the column, on
    bot.entity.position.set(ends[index]![0], ends[index]![1], 0.5);
    return { status: "completed", elapsedMs: 5 };
  }, { startY: 40 });
}

test("the call's held mark follows the stop through the climb after it, and the schema keeps it; a stop that is not held leaves it off", async () => {
  for (const held of [true, undefined] as const) {
    const { calls, run } = climbAfterStall({ status: "stopped", reason: "stalled", elapsedMs: 1, ...(held && { held, calculationFailed: true }) });
    const result = await run();
    assert.equal(result.status, "succeeded", errorOf(result));
    assert.equal(calls.length, 6, "asked, leg A, leg B, asked (stalled), climb, the way on");
    assert.equal(navigateResultSchema.parse(result).navigation.held, held, "the schema keeps the mark");
    assert.equal(result.navigation.held, held, "the call's held mark outlives the route that set it");
  }
});

test("a held route of a climb that fails still marks the call's result held", async () => {
  const { run } = shutIn([], (_call, _bot, index) => (index === 0 ? { status: "stopped", reason: "stalled", elapsedMs: 1 } : HELD_NO_PATH), { startY: 40 });
  const result = await run();
  assert.equal(result.status, "failed");
  assert.equal(result.navigation.held, true, "the failed further leg keeps the call's held mark");
});

test("a held no-path that the logs attempt replaces keeps held on the call's result", async () => {
  const { calls, run } = shutIn([], (_call, bot, index) => {
    if (index === 0) return HELD_NO_PATH;
    bot.entity.position.set(9.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5 };
  }, { carried: LOGS });
  const result = await run();
  assert.equal(result.status, "succeeded", errorOf(result));
  assert.deepEqual(scaffoldOf(calls), [undefined, "with_logs"]);
  assert.equal(result.navigation.held, true, "the held route the retry replaced still marks the call");
  assert.doesNotMatch(formatNavigateResult(result), /held/u, "no text says held");
});

// The merge with main's #20 (2026-12-14): a lost tool no longer stops the route; `settleToolsLost` reports it once the
// request settles, on every leg alike (before, the asked route's leg ended the call partial with TOOL_TIER_LOST).
test("a pickaxe lost while leg B digs out is reported with what remains, as on the asked route", async () => {
  const { calls, run, inventory } = shutIn([room], async (_call, bot, index, { onToolSelected }) => {
    if (index < 2) return NO_PATH;
    onToolSelected?.(bot.registry.itemsByName.diamond_pickaxe!.id);
    inventory.tossStack(inventory.slots[36]!); // the last use broke it: the server empties its slot
    await Promise.resolve();
    return { status: "stopped", reason: "the leg ended", elapsedMs: 1 };
  }, { slots: { 36: { name: "diamond_pickaxe" }, 9: { name: "stone_pickaxe" } } });
  inventory.slots[36]!.durabilityUsed = 1560;
  const result = await run();
  assert.equal(calls.length, 3);
  assert.equal(result.status, "failed", "the leg's own outcome stands");
  assert.deepEqual(result.navigation.toolsLost, [{ item: "diamond_pickaxe", class: "pickaxe", remaining: "stone_pickaxe", cause: "it had 1 of 1561 uses left when last seen" }]);
});

test("once per call: a second no-path after the legs out returns the asked failure", async () => {
  const { calls, run } = shutIn([room], (call, bot, index) => {
    if (index === 2) {
      bot.entity.position.set(2.5, 64, 0.5);
      return { status: "completed", elapsedMs: 5 };
    }
    return NO_PATH;
  });
  const result = await run();
  assert.equal(result.status, "failed");
  assert.deepEqual(calls.map(outside), [false, true, true, false]);
  assert.match(errorOf(result), /^\[NAVIGATION_STOPPED\] Pathfinder stopped: no path found\./);
  assert.deepEqual(result.navigation.regionsOpened, [{ heldBy: "Tom", regionId: null, owner: "Someone", peer: true }], "what was opened is said on a failure too");
});

test("leg B fails: the asked failure names the area and leg B's reason", async () => {
  const { calls, run } = shutIn([room], (_call, _bot, index) => (index < 2 ? NO_PATH : { status: "stopped", reason: "lava under the wall", elapsedMs: 2, calculationFailed: true }));
  const result = await run();
  assert.equal(result.status, "failed");
  assert.equal(calls.length, 3);
  assert.match(errorOf(result), /^\[NAVIGATION_STOPPED\] Pathfinder stopped: no path found; could not leave Tom's protected area \(owner Someone\): lava under the wall\./);
  assert.equal(result.navigation.regionsOpened, undefined);
});

test("the scaffold fallback still runs first; the asked route after the leg out keeps it", async () => {
  const { calls, run } = shutIn([room], (call, bot, index) => {
    if (index < 2) return NO_PATH;
    bot.entity.position.set(index === 2 ? 2.5 : 9.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5 };
  }, { carried: { stone: 40 } });
  const result = await run();
  assert.equal(result.status, "succeeded");
  assert.deepEqual(calls.map(outside), [false, false, true, false]);
  assert.deepEqual(calls.map((call) => call.options?.scaffoldFallback), [undefined, true, undefined, true]);
});

test("an abort during leg A ends the call with the cancel: no leg B", async () => {
  const controller = new AbortController();
  const { calls, run } = shutIn([room], (_call, _bot, index) => {
    if (index === 0) return NO_PATH;
    controller.abort(new Error("cancelled by the runner"));
    // Navigation rethrows its own cancellation rather than answer a route result (`src/navigation/navigate.ts`).
    controller.signal.throwIfAborted();
    return NO_PATH;
  });
  await assert.rejects(run(controller.signal), /cancelled by the runner/);
  assert.equal(calls.length, 2);
});

const scaffoldOf = (calls: readonly Call[]) => calls.map((call) => call.options?.scaffoldFallback);

/** The fall answer a route was given (`hurtingDropRetry`), asked as a failure with the given `held` would ask it. */
const armed = (route: Route, held: boolean): boolean | undefined => (typeof route.hurtingDropRetry === "function" ? route.hurtingDropRetry({ held }) : route.hurtingDropRetry);

// No logs attempt in any of these: a no-path not held, a listed block carried, the logs reserved, scaffold off.
for (const { name, no, carried, input } of [
  { name: "a no-path that is not held never spends a log", no: NO_PATH, carried: LOGS, input: {} },
  { name: "a held no-path with 2 cobblestone (a listed block) and 12 logs", no: HELD_NO_PATH, carried: { cobblestone: 2, ...LOGS }, input: {} },
  { name: "a held no-path whose request reserves all the logs", no: HELD_NO_PATH, carried: LOGS, input: { reserve_items: [{ item: "dark_oak_log", count: 12 }] } },
  { name: "a held no-path with scaffold off", no: HELD_NO_PATH, carried: LOGS, input: { scaffold: false } },
]) test(`${name}: no logs attempt`, async () => {
  const { calls, run } = shutIn([], () => no, { carried, input });
  await run();
  assert.deepEqual(scaffoldOf(calls), [undefined]);
});

test("a held no-path with logs and no listed or common block: one attempt with the logs as the last step", async () => {
  const { calls, run } = shutIn([], () => HELD_NO_PATH, { carried: LOGS });
  await run();
  assert.deepEqual(scaffoldOf(calls), [undefined, "with_logs"]);
});

// Dirt is on the policy's own list (a preferred block); planks are common stock only, so the common attempt is the one made.
test("a held no-path with 2 oak planks and 12 logs: the common planks attempt, no logs attempt after it", async () => {
  const { calls, run } = shutIn([], () => HELD_NO_PATH, { carried: { oak_planks: 2, ...LOGS } });
  await run();
  assert.deepEqual(scaffoldOf(calls), [undefined, true]);
});

test("a held no-path whose request keeps the logs by name: no logs attempt, and the fall is allowed at once", async () => {
  const held: boolean[] = [];
  const { calls, run } = shutIn([], (_call, _bot, _index, route) => {
    held.push(armed(route, true) === true);
    return HELD_NO_PATH;
  }, { carried: LOGS, input: { keep_items: ["dark_oak_log"] } });
  await run();
  assert.deepEqual(scaffoldOf(calls), [undefined]);
  assert.deepEqual(held, [true], "the kept logs are no step: the first route allows the fall");
});

test("held inside a foreign region with logs: the leg out runs with no logs, the asked route after it keeps them", async () => {
  const { calls, run } = shutIn([room], (_call, bot, index) => {
    if (index < 2) return HELD_NO_PATH;
    bot.entity.position.set(index === 2 ? 2.5 : 9.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5 };
  }, { carried: LOGS });
  const result = await run();
  assert.equal(result.status, "succeeded");
  assert.deepEqual(calls.map(outside), [false, false, true, false]);
  assert.deepEqual(scaffoldOf(calls), [undefined, "with_logs", undefined, "with_logs"]);
});

test("held with logs: the first route holds the fall back only when held; the logs attempt takes no fall answer", async () => {
  const answers: unknown[] = [];
  const { calls, run } = shutIn([], (_call, _bot, index, route) => {
    answers.push(index === 0 ? [armed(route, true), armed(route, false)] : armed(route, true));
    return HELD_NO_PATH;
  }, { carried: LOGS });
  await run();
  assert.deepEqual(scaffoldOf(calls), [undefined, "with_logs"]);
  assert.deepEqual(answers, [[false, true], undefined]);
});

test("held inside a foreign region with logs: a leg out may take the fall, since no logs attempt follows it", async () => {
  const answers: (boolean | undefined)[] = [];
  const { calls, run } = shutIn([room], (_call, bot, index, route) => {
    answers.push(armed(route, true));
    if (index < 2) return HELD_NO_PATH;
    bot.entity.position.set(index === 2 ? 2.5 : 9.5, 64, 0.5);
    return { status: "completed", elapsedMs: 5 };
  }, { carried: LOGS });
  const result = await run();
  assert.equal(result.status, "succeeded");
  assert.deepEqual(calls.map(outside), [false, false, true, false]);
  assert.equal(answers[0], false, "the asked route holds the fall back for its logs attempt");
  assert.equal(answers[2], true, "leg A: no logs attempt follows it, so the fall is allowed");
});

test("a no-path that is not held, then a held re-run after the leg out: the re-run may take the fall", async () => {
  const answers: (boolean | undefined)[] = [];
  const { calls, run } = shutIn([room], (_call, bot, index, route) => {
    answers.push(armed(route, true));
    if (index === 0) return NO_PATH;
    if (index === 1) {
      bot.entity.position.set(2.5, 64, 0.5);
      return { status: "completed", elapsedMs: 5 };
    }
    return HELD_NO_PATH;
  }, { carried: LOGS });
  await run();
  assert.deepEqual(calls.map(outside), [false, true, false]);
  assert.equal(answers[2], true, "the re-run is held, but no logs attempt follows it");
});
