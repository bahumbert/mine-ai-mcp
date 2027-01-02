// The open sides of a completed pit are closed from their own cells once the lid stands (plan 2026-12-28-fix-hide-danger-recover-a1
// Task 2, D2). A side refused by the server is placed again while the hide has time and a block; the refusals are the measured
// Adventure answer (`fake-bot-placement.ts`: a placement answered with unchanged air, the stack kept), set only for the
// placements of the cell under test and back to Survival at its acknowledgement.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { DEFAULT_COMBAT_POLICY } from "../../survival/policy/combat/contract.js";
import { combatTestContext } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { CombatItemUse } from "../weapons/item-use.js";
import { enclosedInPlace } from "./hide.js";
import { FACES, knockedHide, knockedReflexes, knockWhen, leave, refusePlacements, type KnockedHide } from "./hide-knock-fixture.test.js";
import type { ShelterBuild } from "./shelter-build.js";
import { constructShelterPass } from "./shelter-construction.js";

/** Three cells dug from feet y 64 with one cobblestone spent on the lid: the bot stands at the bottom and the lid is above it. */
const SHAFT = { carried: { cobblestone: 5, iron_pickaxe: 1 } };
/** The lid: the top shaft cell, two above the bot's bottom cell. */
const CAP = new Vec3(0, 63, 0);
/** The shaft's bottom cell: where the body stands while the sides are placed. */
const SHAFT_BOTTOM = new Vec3(0, 61, 0);
/** The west pit side: the lower cell beside the bottom cell, and the upper cell above it. Both open: the sides are air. */
const WEST = [new Vec3(-1, 61, 0), new Vec3(-1, 62, 0)] as const;
const OPEN_WEST = { "-1,61,0": "air", "-1,62,0": "air" } as const;
/** The construction deadline of the refusal tests: long enough for the lid, one side refused, and its retry. */
const SHORT_HIDE_MS = 20_000;

const isWest = (cell: Vec3) => WEST.some((west) => west.equals(cell));

/** The cell each block_place names: the packet's reference block plus its face, in the order the server receives them. */
function recordPlacements(f: KnockedHide): Vec3[] {
  const placed: Vec3[] = [];
  f.server.onPacket("block_place", (data) => {
    const { location, direction } = data as { location: Vec3; direction: number };
    placed.push(location.plus(FACES[direction]!));
  });
  return placed;
}

/** Run `action` once, on the first physics tick at which the lid stands. */
function atLid(f: KnockedHide, action: () => void): void {
  let done = false;
  f.bot.on("physicsTick", function watch() {
    if (done || f.bot.blockAt(CAP)?.name !== "cobblestone") return;
    done = true;
    f.bot.off("physicsTick", watch);
    action();
  });
}

for (const rate of [20, 10]) {
  test(`the open side is closed from its own cell, after the lid, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    const clean = f.leavesNothing();
    const placed = recordPlacements(f);
    const result = await f.run();
    assert.equal(result.kind, "recovered", result.error ?? "");
    const firstSide = placed.findIndex(isWest);
    assert.ok(firstSide > 0, `a side was placed: ${placed.map(String)}`);
    assert.ok(placed.slice(0, firstSide).every((cell) => cell.equals(CAP)), "only the lid is placed before the first side");
    for (const cell of WEST) assert.notEqual(f.bot.blockAt(cell)?.name, "air", `${cell} is closed`);
    assert.equal(result.capped, true);
    assert.equal(enclosedInPlace(f.bot), true);
    await clean();
  });

  test(`a lid refused once is placed again before any side, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    const clean = f.leavesNothing();
    const seen = refusePlacements(f, CAP, 1);
    const placed = recordPlacements(f);
    const result = await f.run();
    assert.equal(seen.refused, 1);
    assert.equal(result.kind, "recovered", result.error ?? "");
    const firstSide = placed.findIndex(isWest);
    assert.ok(firstSide > 0, "a side was placed");
    assert.deepEqual(placed.slice(0, firstSide).map(String), [CAP, CAP].map(String), "the refused lid, then the standing one, then the sides");
    assert.equal(enclosedInPlace(f.bot), true);
    await clean();
  });

  test(`a side refused once is placed on the retry at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    const clean = f.leavesNothing();
    const seen = refusePlacements(f, WEST[0], 1);
    const placed = recordPlacements(f);
    const result = await f.run();
    assert.equal(seen.refused, 1, "the side was refused once");
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(placed.filter((cell) => cell.equals(WEST[0])).length, 2, "the refused placement and its retry");
    for (const cell of WEST) assert.notEqual(f.bot.blockAt(cell)?.name, "air", `${cell} is closed`);
    assert.equal(enclosedInPlace(f.bot), true);
    await clean();
  });

  test(`a side refused while a hit lifts the body is placed once the body lands, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: { "-1,61,0": "air" }, rate });
    const clean = f.leavesNothing();
    const seen = refusePlacements(f, WEST[0], 1);
    let hit = false;
    // The refusal's own listener runs first (registered first), so the body is lifted only after the refused placement.
    f.bot._client.on("acknowledge_player_digging", () => {
      if (seen.refused !== 1 || hit) return;
      hit = true;
      f.bot.entity.velocity.y = 0.42;
      f.bot.entity.onGround = false;
    });
    const placed = recordPlacements(f);
    const result = await f.run({ maximumMs: SHORT_HIDE_MS });
    assert.equal(hit, true, "the body was lifted after the refusal");
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(placed.filter((cell) => cell.equals(WEST[0])).length, 2, "the refused placement and its retry after the landing");
    await clean();
  });

  test(`a side refused at every retry ends at the deadline, its refusal on the receipt, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    const clean = f.leavesNothing();
    const seen = refusePlacements(f, WEST[0], Infinity);
    const result = await f.run({ maximumMs: SHORT_HIDE_MS });
    assert.ok(seen.refused >= 2, `the side was retried: ${seen.refused} refusals`);
    assert.equal(result.kind, "failed");
    assert.equal(result.kind === "failed" && result.refusal?.cause, "deadline");
    // The receipt keeps the first refused placement (as the cap retry's test does): here the side itself.
    assert.deepEqual(result.firstPlacementRefusal?.cell, { x: -1, y: 61, z: 0 });
    assert.notEqual(f.bot.blockAt(CAP)?.name, "air", "the lid stands");
    assert.equal(f.bot.blockAt(WEST[0])?.name, "air");
    await clean();
  });

  test(`a chest side the hide cannot clear is not retried to the deadline, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: { "-1,61,0": "chest", "-1,62,0": "air" }, rate });
    const clean = f.leavesNothing();
    const result = await f.run({ maximumMs: 60_000 });
    assert.equal(result.kind, "failed");
    assert.notEqual(result.kind === "failed" && result.refusal?.cause, "deadline", "the retry stops at once, not at the deadline");
    assert.equal(f.bot.blockAt(new Vec3(-1, 61, 0))?.name, "chest", "the chest stands");
    await clean();
  });

  test(`a side in another owner's region is not retried to the deadline and stays open, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    setProtectedRegionsProvider(f.bot, () => [{
      regionId: 6, dimension: "overworld", owner: "Tom", label: "Tom's cellar", heldBy: "TestBot", peer: false,
      min: { x: -1, y: 61, z: 0 }, max: { x: -1, y: 62, z: 0 },
    }]);
    const clean = f.leavesNothing();
    const result = await f.run({ maximumMs: 60_000 });
    assert.equal(result.kind, "failed");
    assert.notEqual(result.kind === "failed" && result.refusal?.cause, "deadline", "the retry stops at once, not at the deadline");
    // The one attempt on the owner's cell gives the answer its cell, its owner and a next step.
    assert.deepEqual(result.firstPlacementRefusal?.cell, { x: -1, y: 61, z: 0 });
    assert.match(result.error ?? "", /^The shelter is still open: -1,61,0: .*Tom.*build elsewhere or ask its owner\./);
    assert.notEqual(f.bot.blockAt(CAP)?.name, "air", "the lid stands");
    for (const cell of WEST) assert.equal(f.bot.blockAt(cell)?.name, "air", `${cell} is left`);
    await clean();
  });

  test(`an abort between the lid and the side places no side at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    const clean = f.leavesNothing();
    const placed = recordPlacements(f);
    const ended = new AbortController();
    let beforeSides = -1;
    // The abort waits for the physics tick that saw the lid to return: its listeners must not run inside that tick.
    atLid(f, () => { beforeSides = placed.length; queueMicrotask(() => ended.abort()); });
    // An abort ends the hide by rejecting it (its own signal), so the rejection is the expected end here.
    await f.run({ signal: ended.signal }).catch((error: unknown) => assert.equal((error as Error).name, "AbortError"));
    assert.equal(ended.signal.aborted, true, "the abort was delivered");
    assert.ok(beforeSides >= 0, "the lid stood before the abort");
    assert.equal(placed.slice(beforeSides).some(isWest), false, "no side is placed after the abort");
    await clean();
  });

  test(`a death between the lid and the side places no side at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    const clean = f.leavesNothing();
    const placed = recordPlacements(f);
    let beforeSides = -1;
    atLid(f, () => { beforeSides = placed.length; f.bot.health = 0; f.bot.emit("death"); });
    await f.run();
    assert.ok(beforeSides >= 0, "the lid stood before the death");
    assert.equal(placed.slice(beforeSides).some(isWest), false, "no side is placed after the death");
    await clean();
  });

  test(`the placement prohibited after the lid places no side, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    const clean = f.leavesNothing();
    // The policy's terrain is read at each placement: a per-test object, turned off once the lid stands.
    const terrain = { ...DEFAULT_COMBAT_POLICY.terrain, place: true };
    const threatContext = { ...f.context, policy: { ...f.context.policy, terrain } };
    const placed = recordPlacements(f);
    let beforeSides = -1;
    atLid(f, () => { beforeSides = placed.length; terrain.place = false; });
    await f.run({ threatContext });
    assert.ok(beforeSides >= 0, "the lid stood before the prohibition");
    assert.equal(placed.slice(beforeSides).some(isWest), false, "no side is placed after the prohibition");
    await clean();
  });

  test(`a hazard that appears once the lid stands places no side, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    const clean = f.leavesNothing();
    const placed = recordPlacements(f);
    let lidStands = false;
    let beforeSides = -1;
    atLid(f, () => { lidStands = true; beforeSides = placed.length; });
    const result = await f.run({ unsafe: () => (lidStands ? "a creeper is hissing" : null) });
    assert.ok(beforeSides >= 0, "the lid stood before the hazard");
    assert.equal(placed.slice(beforeSides).some(isWest), false, "no side is placed after the hazard");
    assert.equal(result.kind, "failed");
    assert.equal(result.kind === "failed" && result.refusal?.cause, "hazard");
    await clean();
  });

  test(`a knock between the lid and the side: the sides placed after it are placed from the shaft's bottom, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    await using _reflexes = await knockedReflexes(f);
    const clean = f.leavesNothing();
    const placed: { cell: Vec3; body: Vec3 }[] = [];
    f.server.onPacket("block_place", (data) => {
      const { location, direction } = data as { location: Vec3; direction: number };
      placed.push({ cell: location.plus(FACES[direction]!), body: f.bot.entity.position.floored() });
    });
    let knockedAt = -1;
    knockWhen(f, () => {
      if (knockedAt < 0 && f.bot.blockAt(CAP)?.name === "cobblestone") knockedAt = placed.length;
      return knockedAt >= 0;
    });
    await f.run();
    assert.ok(knockedAt >= 0, "the lid stood before the knock");
    const sides = placed.slice(knockedAt).filter((p) => isWest(p.cell));
    for (const side of sides) assert.ok(side.body.equals(SHAFT_BOTTOM), `a side is placed with the body at ${side.body}`);
    assert.equal(sides.length, WEST.length, "the pit closes after the knock");
    await clean();
  });

  test(`water beside the second shaft cell: that cell is not dug, the shaft keeps one cell, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: { "-1,62,0": "water" }, rate });
    const clean = f.leavesNothing();
    const result = await f.run({ maximumMs: SHORT_HIDE_MS });
    assert.equal(result.dug, 1, "one cell dug: the second has water beside it");
    assert.equal(f.bot.blockAt(new Vec3(0, 62, 0))?.name, "stone", "the second cell stands");
    await clean();
  });

  test(`a server that stops at the first side placement ends bounded at the deadline, the world age still, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    const clean = f.leavesNothing();
    let ageAtStop = -1;
    f.server.onPacket("block_place", (data) => {
      const { location, direction } = data as { location: Vec3; direction: number };
      if (ageAtStop < 0 && isWest(location.plus(FACES[direction]!))) { ageAtStop = f.server.gameTime; f.server.stop(); }
    });
    const started = f.clock.now();
    const result = await f.run({ maximumMs: SHORT_HIDE_MS });
    assert.ok(ageAtStop >= 0, "the server stopped at a side placement");
    assert.equal(f.server.gameTime, ageAtStop, "the world age stood still from the stop to the end");
    assert.equal(result.kind, "failed");
    assert.ok(f.clock.now() - started <= SHORT_HIDE_MS + SERVER_CLOCK_STOPPED_MS + 1_000, `took ${f.clock.now() - started} ms`);
    await clean();
  });

  test(`a closed pit with its sides shut lets the bot leave by the public navigation runtime, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, cells: OPEN_WEST, rate });
    const result = await f.run();
    assert.equal(result.kind, "recovered", result.error ?? "");
    const { route, ticks } = await leave(f);
    assert.equal(route.status, "completed", JSON.stringify(route));
    assert.ok(ticks > 0);
    assert.equal(f.clock.pendingGlobalTimers(), 0, "no timer is left after the leave");
  });
}

/**
 * One construction pass from a completed pit's bottom with nothing carried, its lid standing and both west sides open: no
 * side is placed and nothing is dug. (A hazard or a placement ban between the lid and the side is in the real hide above,
 * where each one starts after the lid stands.)
 */
for (const rate of [20, 10]) test(`a pass on a capped pit with open sides and nothing carried places no side, at ${rate} tps`, async () => {
  const { clock, bot, harness, build } = finishedPitPass(rate, { "-1,61,0": "air", "-1,62,0": "air" }, {}, 5_000);
  using _installed = clock.install();
  await clock.settle(constructShelterPass(build), 6_000);
  const sidesOpen = WEST.every((cell) => bot.blockAt(cell)?.name === "air");
  const placed = harness.server.packets.filter((packet) => packet.name === "block_place").length;
  assert.equal(sidesOpen, true, "no side is placed");
  assert.equal(placed, 0, "nothing is placed at all");
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left after the pass");
});

/**
 * A completed pit's bottom with its lid standing, one construction pass, and its deadline `deadlineMs` away: the pass places
 * the sides it can from the bottom, and the time they take can pass the deadline (2027-01-02: a side landing after it).
 */
function finishedPitPass(rate: number, cells: Record<string, string>, carried: Record<string, number>, deadlineMs: number) {
  const clock = createFakeClock({ mode: "mocked" });
  // The lid and the pit's other three sides are standing; `cells` opens the sides under test.
  const standing = { "0,63,0": "cobblestone", "1,61,0": "stone", "1,62,0": "stone", "0,61,1": "stone", "0,62,1": "stone", "0,61,-1": "stone", "0,62,-1": "stone", "-1,62,0": "stone" };
  const harness = createFakeBot({ clock, health: 7, position: { x: 0.5, y: 61, z: 0.5 }, server: { ticksPerSecond: rate },
    carried, cells: { ...standing, ...cells } });
  const { bot } = harness;
  const build: ShelterBuild = {
    bot,
    options: { signal: new AbortController().signal, threatContext: combatTestContext(bot), maximumMs: deadlineMs, recoverTo: 7 },
    itemUse: new CombatItemUse(bot, (ticks) => clock.sleep(ticks * 50)),
    constructionDeadline: clock.now() + deadlineMs,
    enclosed: false, dug: 0, walled: 0, capped: true, ate: null, swings: 0, recovery: null, refusal: null,
    pass: 0, blockedCells: new Map(),
    shaft: { origin: new Vec3(0, 64, 0), bottom: SHAFT_BOTTOM, descended: 3, complete: true },
  };
  bot.entity.onGround = true;
  return { clock, bot, harness, build };
}

/** The passes the hide runs: each one "again" until it ends (`hideInPlace`'s loop), at most 40 of them. */
async function runPasses(build: ShelterBuild): Promise<Awaited<ReturnType<typeof constructShelterPass>>> {
  for (let pass = 0; pass < 40; pass += 1) {
    const result = await constructShelterPass(build);
    if (result !== "again") return result;
  }
  throw new Error("the passes did not end in 40 tries");
}

for (const rate of [20, 10]) {
  test(`a pit whose last open side is placed after the deadline is built, not failed, at ${rate} tps`, async () => {
    const { clock, bot, build } = finishedPitPass(rate, { "-1,61,0": "air", "-1,62,0": "stone" }, { cobblestone: 1 }, 50);
    using _installed = clock.install();
    const result = await clock.settle(runPasses(build), 6_000);
    assert.equal(result, "built", JSON.stringify(result));
    assert.equal(bot.blockAt(WEST[0])?.name, "cobblestone", "the last side stands");
    assert.equal(enclosedInPlace(bot), true, "the pit is closed");
    assert.ok(clock.now() >= build.constructionDeadline, "the last side lands after the deadline");
    assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left after the pit is built");
  });

  test(`a pit closed at the deadline is still failed by a hazard that comes after it, at ${rate} tps`, async () => {
    const { clock, bot, build } = finishedPitPass(rate, { "-1,61,0": "air", "-1,62,0": "stone" }, { cobblestone: 1 }, 50);
    const options = { ...build.options, unsafe: () => (bot.blockAt(WEST[0])?.name === "cobblestone" ? "a creeper is hissing" : null) };
    using _installed = clock.install();
    const result = await clock.settle(runPasses({ ...build, options }), 6_000);
    assert.equal(typeof result === "object" && result.kind, "failed", JSON.stringify(result));
    assert.equal(typeof result === "object" && result.refusal?.cause, "hazard");
    assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left after the hazard");
  });

  test(`a pit still open at the deadline fails at the deadline, at ${rate} tps`, async () => {
    const { clock, bot, build } = finishedPitPass(rate, { "-1,61,0": "air", "-1,62,0": "air" }, { cobblestone: 1 }, 50);
    using _installed = clock.install();
    const result = await clock.settle(runPasses(build), 6_000);
    assert.equal(typeof result === "object" && result.kind, "failed", JSON.stringify(result));
    assert.equal(typeof result === "object" && result.refusal?.cause, "deadline");
    assert.equal(enclosedInPlace(bot), false, "the pit stays open");
    assert.equal(clock.pendingGlobalTimers(), 0, "no timer is left after the failure");
  });
}
