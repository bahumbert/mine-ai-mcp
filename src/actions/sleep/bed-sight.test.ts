// At home a carried bed goes only where the bot sees its foot's support (plan 2026-12-22-level6-d-fixes-runtime R10).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { createFakeBot, createFakeClock, type FakeCell } from "../../test-support/fake-bot/index.js";
import { closedHouse, fill, fullHouse, homePlot, insideHouse, setDoor } from "../../test-support/home-house.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { seenFromHere } from "../block-in-sight.js";
import { placeCarriedBed } from "./bed-placement.js";
import { executeSleep } from "./sleep.js";

/** `closedHouse` with its door's two cells empty. */
const openHouse = () => setDoor(closedHouse(), "open");
const OUTSIDE = new Vec3(3, 62, 2);
const INSIDE = new Vec3(0, 62, 1);

/** Ayla at `feet` with a bed, her home plot's centre at `door` (null: no plot). */
function bedBot(cells: Record<string, FakeCell>, feet: Vec3, door: Vec3 | null = new Vec3(0, 62, 0)) {
  const harness = createFakeBot({
    cells, groundY: null, position: feet.offset(0.5, 0, 0.5), carried: { white_bed: 1 }, username: "Ayla",
    clock: createFakeClock({ mode: "mocked" }),
  });
  setProtectedRegionsProvider(harness.bot, () => (door ? [homePlot(door)] : []));
  const walks: Vec3[] = [];
  const walk = async (spot: Vec3) => {
    walks.push(spot);
    harness.bot.entity.position = spot.offset(0.5, 0, 0.5);
  };
  const placements = () => harness.server.packets.filter((packet) => packet.name === "block_place").length;
  return { ...harness, walk, walks, placements };
}

async function placeBed(scene: ReturnType<typeof bedBot>) {
  using _timers = scene.clock.install();
  return await scene.clock.settle(placeCarriedBed(scene.bot, undefined, undefined, undefined, scene.walk), 20_000);
}

test("from outside its house the bed goes to ground the bot sees, never through the wall", async () => {
  const scene = bedBot(closedHouse(), OUTSIDE);
  // No walk is given: the choice is from where the bot stands.
  using _timers = scene.clock.install();
  const result = await scene.clock.settle(placeCarriedBed(scene.bot), 20_000);
  assert.equal(result.kind, "placed", JSON.stringify(result));
  if (result.kind !== "placed") return;
  assert.equal(insideHouse(result.foot), false, JSON.stringify(result.foot));
  assert.equal(seenFromHere(scene.bot, result.foot), true, JSON.stringify(result.foot));
});

test("inside its full house, with no walk, the refusal says the free ground is out of sight", async () => {
  const scene = bedBot(fullHouse(), INSIDE);
  using _timers = scene.clock.install();
  const result = await scene.clock.settle(placeCarriedBed(scene.bot), 20_000);
  assert.equal(result.kind, "failed", JSON.stringify(result));
  if (result.kind !== "failed" || result.reason !== "no_safe_zone") return assert.fail(JSON.stringify(result));
  assert.ok(result.misses.out_of_sight > 0, JSON.stringify(result.misses));
  assert.match(result.error, /\d+ out of sight/);
  assert.match(result.error, /walk to where you can see free ground \(through a door\) and call sleep again\.$/);
  assert.equal(scene.placements(), 0);
});

test("with no ground in sight it walks once to a standing spot that sees some, and places the bed there", async () => {
  const scene = bedBot(fullHouse(), INSIDE);
  const result = await placeBed(scene);
  assert.equal(scene.walks.length, 1, JSON.stringify(scene.walks));
  assert.equal(result.kind, "placed", JSON.stringify(result));
  if (result.kind === "placed") assert.equal(seenFromHere(scene.bot, result.foot), true, JSON.stringify(result.foot));
});

test("with ground no standing spot sees, it does not walk: the refusal says out of sight", async () => {
  // The bot's own shaft, and a crawl space one cell high that no body fits in.
  const cells: Record<string, FakeCell> = {};
  fill(cells, "stone", [-6, 50, -6], [8, 70, 6]);
  fill(cells, "air", [0, 62, 0], [0, 63, 0]);
  fill(cells, "air", [3, 62, 0], [4, 62, 0]);
  const scene = bedBot(cells, new Vec3(0, 62, 0), new Vec3(-5, 62, 0));
  const result = await placeBed(scene);
  assert.deepEqual(scene.walks, []);
  assert.equal(result.kind, "failed", JSON.stringify(result));
  if (result.kind === "failed") assert.match(result.error, /out of sight/);
  assert.equal(scene.placements(), 0);
});

test("with the only roofed ground out of sight it walks to see it and puts the bed under the roof, not in the yard", async () => {
  const scene = bedBot(openHouse(), OUTSIDE);
  const result = await placeBed(scene);
  assert.equal(scene.walks.length, 1, JSON.stringify(scene.walks));
  assert.equal(result.kind, "placed", JSON.stringify(result));
  if (result.kind !== "placed") return;
  assert.equal(insideHouse(result.foot), true, JSON.stringify(result.foot));
  assert.equal(seenFromHere(scene.bot, result.foot), true, JSON.stringify(result.foot));
});

test("a roofed spot no route reaches does not hide ground the bot can walk to for its bed", async () => {
  // The full house, and beside it a walled room with no way in whose floor is roofed.
  const cells = fullHouse();
  fill(cells, "stone", [4, 62, -1], [8, 65, 4]);
  fill(cells, "air", [5, 62, 0], [7, 63, 3]);
  const scene = bedBot(cells, INSIDE);
  const walks: Vec3[] = [];
  const walk = async (spot: Vec3) => {
    walks.push(spot);
    if (spot.x >= 5) throw new Error("no path");
    scene.bot.entity.position = spot.offset(0.5, 0, 0.5);
  };
  using _timers = scene.clock.install();
  const result = await scene.clock.settle(placeCarriedBed(scene.bot, undefined, undefined, undefined, walk), 20_000);
  assert.equal(result.kind, "placed", `${JSON.stringify(result)} after ${walks}`);
  assert.equal(walks.length, 2, String(walks));
});

test("sleep with ground only out of sight at home says the placement failed, not that there is no safe zone", async () => {
  const cells: Record<string, FakeCell> = {};
  fill(cells, "stone", [-6, 50, -6], [8, 70, 6]);
  fill(cells, "air", [0, 62, 0], [0, 63, 0]);
  fill(cells, "air", [3, 62, 0], [4, 62, 0]);
  const scene = bedBot(cells, new Vec3(0, 62, 0), new Vec3(-5, 62, 0));
  const navigation = { cancel: () => undefined, navigate: async () => ({ status: "stopped", reason: "no path", elapsedMs: 0 }) } as unknown as NavigationRuntime;
  using _timers = scene.clock.install();
  const result = await scene.clock.settle(executeSleep(scene.bot, navigation, {}), 60_000);
  assert.match("error" in result ? result.error : "", /^\[BED_PLACEMENT_FAILED\].*out of sight/);
});

test("behind a shut door the only roofed ground is walked to and takes the bed", async () => {
  const scene = bedBot(setDoor(closedHouse(), "shut"), OUTSIDE);
  const result = await placeBed(scene);
  assert.equal(scene.walks.length, 1, JSON.stringify(scene.walks));
  assert.equal(result.kind, "placed", JSON.stringify(result));
  if (result.kind === "placed") assert.equal(insideHouse(result.foot), true, JSON.stringify(result.foot));
});

test("inside its full house away from home the bed still goes where it went before", async () => {
  const scene = bedBot(fullHouse(), INSIDE, null);
  const result = await placeBed(scene);
  assert.deepEqual(scene.walks, []);
  assert.equal(result.kind, "placed", JSON.stringify(result));
});

test("away from home the bed goes where it went before, with no walk", async () => {
  const scene = bedBot(closedHouse(), OUTSIDE, null);
  const result = await placeBed(scene);
  assert.deepEqual(scene.walks, []);
  assert.equal(result.kind, "placed", JSON.stringify(result));
  if (result.kind === "placed") assert.deepEqual(result.foot, new Vec3(4, 62, 2));
});

test("sleep walks to the spot that sees its house's floor and places the bed inside", async () => {
  const scene = bedBot(openHouse(), OUTSIDE);
  const goals: unknown[] = [];
  const navigation = {
    cancel: () => undefined,
    navigate: async ({ goal }: { goal: unknown }) => {
      goals.push(goal);
      scene.bot.entity.position = new Vec3(0.5, 62, 1.5);
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  using _timers = scene.clock.install();
  // Day: the server's answer to the bed's use is not this case's subject.
  const result = await scene.clock.settle(executeSleep(scene.bot, navigation, {}), 60_000);
  assert.equal(goals.length, 1, JSON.stringify(result));
  assert.equal(result.sleep?.placedBed, true, JSON.stringify(result));
  const { x, y, z } = result.sleep!.bedPosition!;
  assert.equal(insideHouse(new Vec3(x, y, z)), true, JSON.stringify(result.sleep!.bedPosition));
});

test("an abort in sleep's walk to see the ground ends it with no bed placed", async () => {
  const scene = bedBot(openHouse(), OUTSIDE);
  const controller = new AbortController();
  const navigation = {
    cancel: () => undefined,
    navigate: async () => {
      controller.abort(new Error("reflex took the body"));
      throw controller.signal.reason;
    },
  } as unknown as NavigationRuntime;
  using _timers = scene.clock.install();
  await assert.rejects(scene.clock.settle(executeSleep(scene.bot, navigation, {}, controller.signal), 60_000), /reflex took the body/);
  assert.equal(scene.placements(), 0);
});
