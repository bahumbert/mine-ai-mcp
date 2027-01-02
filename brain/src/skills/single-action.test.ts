// Tests of the one-action skills: the collect_block step (what it asks of the tool, and the next step after the tool passed
// claimed blocks over), what the go_to, go_to_player walks say of the protected areas they dug out of (plan
// 2026-11-29-destructive-orders-rest-a1 T6), walkKeeping's `observe` of every walk it sends, and the walk's tool losses.
import assert from "node:assert/strict";
import test from "node:test";
import { navigateOutcomes } from "#src/actions/navigate/contract.js";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { stepKey, stepSchema, type Step } from "../actions.ts";
import type { KnownHerd } from "../memory.ts";
import { runStep } from "../skills.ts";
import type { Position } from "../runtime-client.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, TEMPLATES_WITH_HIGH_ROOF } from "../testing.ts";
import { walkKeeping } from "../walks.ts";
import { DOOR, INNER, RECORD } from "../shelter/home-shelter-fixtures.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";
import { wearGained } from "./single-action.ts";

/** The runtime's failure when every oak_log in reach lay inside another's claim (src/actions/collect-block/contract.ts `claimsPassedOver`). */
const CLAIMS_PASSED_OVER = "[NO_REACHABLE_MATCHING_TARGETS] Every loaded oak_log block was found but none could be reached. Last routing stop: inside a place claimed by a sign (\"Tom\"); set ignore_claims: true to take them anyway, or look elsewhere";

const collectInputs = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "collect_block").map((call) => call.input);

test("after the tool passed claimed blocks over, the collect_block step with ignore_claims reaches the tool with ignore_claims: true", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.collect_block = { error: CLAIMS_PASSED_OVER };
  const refused = await runStep(stepSchema.parse({ skill: "collect_block", block: "oak_log", count: 2 }), contextFor(runtime));
  assert.equal(refused.status, "failed");
  assert.deepEqual(collectInputs(runtime)[0], { block_name: "oak_log", count: 2, max_distance: 64 }, "absent unless asked");
  assert.match(refused.status === "failed" ? refused.detail : "", /set ignore_claims: true to take them anyway/u);
  const taken = await runStep(stepSchema.parse({ skill: "collect_block", block: "oak_log", count: 2, ignore_claims: true }), contextFor(runtime));
  assert.equal(taken.status, "done");
  assert.deepEqual(collectInputs(runtime).at(-1), { block_name: "oak_log", count: 2, max_distance: 64, ignore_claims: true });
});

// The areas a walk dug out of (plan 2026-11-29-destructive-orders-rest-a1 T6): a peer's area names its holder only, a stored one its id.
const peerArea = { heldBy: "Tom", regionId: null, owner: "Someone", peer: true };
const ownStored = { heldBy: "Ayla", regionId: 4, owner: "Someone", peer: false };
const at = { x: 0, y: 64, z: 0 };
const navigation = (...regionsOpened: readonly unknown[]) => ({ navigation: { regionsOpened } });
const NO_PATH = "[NAVIGATION_STOPPED] Pathfinder stopped: no path.";
const navigates = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "navigate");

/** An unfinished small medieval house: its keep holds the blocks its cells out of reach stand on, so a no-path walk relaxes it. */
const UNFINISHED_HOUSE = { unfinished: { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" as const }, part: 2, prepared: true, materials: { roof: "oak_planks" } } };

interface WalkAnswer {
  readonly status: "succeeded" | "failed";
  readonly error: string | null;
  readonly result?: Record<string, unknown>;
}

/** Each navigate settles with the next of `answers`, then as succeeded with no evidence (`failNext` gives only one failure). */
function answerWalksInOrder(runtime: FakeRuntime, answers: readonly WalkAnswer[]): void {
  const submit = runtime.submit.bind(runtime);
  const queue = [...answers];
  runtime.submit = async (tool, input) => {
    if (tool !== "navigate") return submit(tool, input);
    runtime.submitted.push({ tool, input });
    const next: WalkAnswer = queue.shift() ?? { status: "succeeded", error: null };
    return { state: "settled", actionId: "walk", ...next };
  };
}

const withTom = (runtime: FakeRuntime) => {
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Tom", position: { x: 5, y: 64, z: 5 } }] };
  return runtime;
};

const AREA_ROWS: readonly { readonly name: string; readonly step: Record<string, unknown>; readonly walk: WalkAnswer; readonly status: "done" | "failed"; readonly detail: string }[] = [
  { name: "go_to succeeded", step: { skill: "go_to", ...at }, walk: { status: "succeeded", error: null, result: navigation(ownStored) }, status: "done", detail: "reached x=0 y=64 z=0; opened Ayla's protected area #4 (owner Someone) to leave it" },
  { name: "go_to failed", step: { skill: "go_to", ...at }, walk: { status: "failed", error: "[NAVIGATION_FAILED] x", result: navigation(peerArea) }, status: "failed", detail: "[NAVIGATION_FAILED] x; opened Tom's protected area (owner Someone) to leave it" },
  { name: "go_to_player succeeded", step: { skill: "go_to_player", player: "Tom" }, walk: { status: "succeeded", error: null, result: navigation(peerArea) }, status: "done", detail: "reached Tom; opened Tom's protected area (owner Someone) to leave it" },
  { name: "go_to_player failed", step: { skill: "go_to_player", player: "Tom" }, walk: { status: "failed", error: "[NAVIGATION_FAILED] x", result: navigation(peerArea) }, status: "failed", detail: "[NAVIGATION_FAILED] x; opened Tom's protected area (owner Someone) to leave it" },
  { name: "two areas in one result, in the result's order", step: { skill: "go_to", ...at }, walk: { status: "succeeded", error: null, result: navigation(ownStored, peerArea) }, status: "done", detail: "reached x=0 y=64 z=0; opened Ayla's protected area #4 (owner Someone) to leave it; opened Tom's protected area (owner Someone) to leave it" },
  { name: "go_to with no opened area keeps its plain words", step: { skill: "go_to", ...at }, walk: { status: "succeeded", error: null, result: {} }, status: "done", detail: "reached x=0 y=64 z=0" },
  { name: "go_to_player with no opened area keeps its plain words", step: { skill: "go_to_player", player: "Tom" }, walk: { status: "succeeded", error: null, result: {} }, status: "done", detail: "reached Tom" },
];

for (const row of AREA_ROWS) {
  test(`${row.name}: the step says the areas its walk opened to leave`, async () => {
    const runtime = withTom(new FakeRuntime());
    answerWalksInOrder(runtime, [row.walk]);
    assert.deepEqual(await runStep(stepSchema.parse(row.step), contextFor(runtime)), { status: row.status, detail: row.detail });
  });
}

test("go_to whose relaxed second walk opened nothing still says the area its first walk opened to leave", async () => {
  const runtime = new FakeRuntime();
  // The house's stand blocks (dirt, carried) are scaffold: the keep's scaffold is what the relaxed walk gives up.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_planks", count: 49 }, { name: "dirt", count: 5 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "cobblestone"] } };
  answerWalksInOrder(runtime, [{ status: "failed", error: NO_PATH, result: navigation(ownStored) }, { status: "succeeded", error: null }]);
  const outcome = await runStep(stepSchema.parse({ skill: "go_to", ...at }), contextFor(runtime, { style: "medieval", building: UNFINISHED_HOUSE, templates: TEMPLATES_WITH_HIGH_ROOF }));
  assert.equal(navigates(runtime).length, 2, "the relaxed walk ran");
  assert.deepEqual(outcome, { status: "done", detail: "reached x=0 y=64 z=0; opened Ayla's protected area #4 (owner Someone) to leave it" });
});

test("go_to names each area once when its two walks opened overlapping sets", async () => {
  const runtime = new FakeRuntime();
  // The house's stand blocks (dirt, carried) are scaffold: the keep's scaffold is what the relaxed walk gives up.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_planks", count: 49 }, { name: "dirt", count: 5 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "cobblestone"] } };
  answerWalksInOrder(runtime, [{ status: "failed", error: NO_PATH, result: navigation(ownStored) }, { status: "succeeded", error: null, result: navigation(ownStored, peerArea) }]);
  const outcome = await runStep(stepSchema.parse({ skill: "go_to", ...at }), contextFor(runtime, { style: "medieval", building: UNFINISHED_HOUSE, templates: TEMPLATES_WITH_HIGH_ROOF }));
  assert.equal(navigates(runtime).length, 2, "the relaxed walk ran");
  assert.deepEqual(outcome, {
    status: "done",
    detail: "reached x=0 y=64 z=0; opened Ayla's protected area #4 (owner Someone) to leave it; opened Tom's protected area (owner Someone) to leave it",
  });
});

test("walkKeeping's observe gets the outcome of each navigate it sends, the failed first and the relaxed one after", async () => {
  const runtime = new FakeRuntime();
  // A bot carrying 5 cobblestone, kept by name: the first walk finds no path, the relaxed keep frees the stone for the second.
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 5 }] };
  runtime.failNext.navigate = { error: NO_PATH, result: navigation(ownStored) };
  const observed: { status: string; error: string | null }[] = [];
  const outcome = await walkKeeping(contextFor(runtime), at, "Walk to the site.", { items: ["cobblestone"], reserve: [], scaffold: [] }, [], 1, (seen) => observed.push(seen));
  assert.equal(outcome.status, "succeeded");
  assert.deepEqual(observed.map((seen) => [seen.status, seen.error]), [["failed", NO_PATH], ["succeeded", null]]);
  assert.equal(navigates(runtime).length, 2);
});

// One-action skills keep the walk's tool losses in both successful and failed model details.
test("equip best sends best to the runtime", async () => {
  const runtime = new FakeRuntime();
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "equip")?.input, { best: true });
  assert.deepEqual(result, { status: "done", detail: "wore the best carried gear" });
});

// The equip evidence as the runtime answers `equip best` (`src/actions/equip/contract.ts:82-97`, `equip.ts:246-259`).
const incomplete = "[EQUIP_INCOMPLETE] 1 of 2 items could not be equipped.";
const sourceMismatch = "[EQUIP_SOURCE_MISMATCH] Slot 9 contains nothing, not iron_boots.";
const helmet = { item: "iron_helmet", destination: "head", equipped: true };
const boots = { item: "iron_boots", destination: "feet", equipped: false, error: sourceMismatch };
const bestAnswer = (status: "succeeded" | "partial" | "failed", equipped: readonly unknown[], head: string | null = null, hand: string | null = null) => ({
  status,
  ...(status !== "succeeded" && { error: incomplete }),
  equip: { equipped, equipment: { hand, offHand: null, head, torso: null, legs: null, feet: null } },
});

const bestCases: readonly { readonly name: string; readonly answer: unknown; readonly failed: boolean; readonly detail: string; readonly partly?: true }[] = [
  { name: "nothing better says so", answer: bestAnswer("succeeded", []), failed: false, detail: "nothing better is carried" },
  { name: "names every item it wore", answer: bestAnswer("succeeded", [helmet, { item: "iron_sword", destination: "hand", equipped: true }], "iron_helmet", "iron_sword"), failed: false, detail: "wore iron_helmet, iron_sword" },
  // Plan 2026-12-20-goal-met-reads-done Task 5: a partial is a counted part of the goal, so the step is done part way (it read failed before).
  { name: "partial is part done and names both halves", answer: bestAnswer("partial", [helmet, boots], "iron_helmet"), failed: false, partly: true, detail: `part done: ${incomplete}; wore iron_helmet; could not wear iron_boots: ${sourceMismatch}` },
  { name: "failed with every item refused names each", answer: bestAnswer("failed", [boots]), failed: true, detail: `${incomplete}; could not wear iron_boots: ${sourceMismatch}` },
  { name: "a result it cannot read keeps the old text", answer: { status: "succeeded", nonsense: true }, failed: false, detail: "wore the best carried gear" },
];

for (const { name, answer, failed, detail, partly } of bestCases) test(`equip best ${name}`, async () => {
  const runtime = new FakeRuntime();
  const status = (answer as { status: string }).status;
  if (failed || partly === true) runtime.failNext.equip = { error: incomplete, status: status as "failed" | "partial", result: answer as Record<string, unknown> };
  else runtime.succeedNext.equip = { result: answer as Record<string, unknown> };
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime));
  assert.deepEqual(result, { status: failed ? "failed" : "done", ...(partly === true && { partly }), detail });
});

test("equip best failed without evidence keeps the runtime error", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.equip = { error: "[EQUIP_NOT_CARRIED] No iron_sword is carried." };
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "[EQUIP_NOT_CARRIED] No iron_sword is carried." });
});

// Plan 2026-12-20-goal-met-reads-done Task 5: an equip that answered before the stop is done (it read stopped); one stopped before it ran stays stopped.
test("equip best that answered while the signal aborted is done; aborted before it ran is stopped", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  runtime.succeedNext.equip = { result: bestAnswer("succeeded", []), effect: () => controller.abort() };
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime, { signal: controller.signal }));
  assert.deepEqual(result, { status: "done", detail: "nothing better is carried" });
  const before = new AbortController();
  before.abort();
  assert.deepEqual(await runStep({ skill: "equip", best: true }, contextFor(new FakeRuntime(), { signal: before.signal })), { status: "stopped" });
});

for (const failed of [false, true]) test(`go_to ${failed ? "failed" : "done"} detail ends with every loss on the way`, async () => {
  const runtime = new FakeRuntime();
  const result = { status: failed ? "failed" : "succeeded", navigation: { toolsLost: [
    { item: "iron_pickaxe", class: "pickaxe", remaining: "wooden_pickaxe" },
    { item: "wooden_shovel", class: "shovel", remaining: null },
  ] } };
  if (failed) runtime.failNext.navigate = { error: "[NAVIGATION_NO_PATH] blocked", result };
  else runtime.succeedNext.navigate = { result, effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 12, y: 60, z: 2 } }; } };
  const outcome = await runStep({ skill: "go_to", x: 12, y: 60, z: 2 }, contextFor(runtime));
  assert.equal(outcome.status, failed ? "failed" : "done");
  assert.match("detail" in outcome ? outcome.detail : "", /; iron_pickaxe was lost on the way; wooden_pickaxe remains; wooden_shovel was lost on the way; no shovel remains$/u);
  if (failed) assert.match("detail" in outcome ? outcome.detail : "", /^\[NAVIGATION_NO_PATH\]/u);
});

// A go_to with x z alone walks to the open floor there (spec D1, Task 1 of plan 2026-12-11-l5-death-trips-a2): the status read gives the height `near_y` picks by.
const endAt = (x: number, y: number, z: number) => ({ navigation: { end: { x, y, z }, toolsLost: [] } });

// Rows: the feet height, the near_y sent (its floor, truncation would give -40 for -40.3), the floor walked to, the detail.
test("go_to x z sends the feet height's floor as near_y, above ground and underground", async () => {
  const rows = [[71.9, 71, 66, "reached x=40 y=66 z=12"], [-40.3, -41, -41, "reached x=40 y=-41 z=12"]] as const;
  for (const [feetY, nearY, endY, detail] of rows) {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 3.7, y: feetY, z: -2.2 } };
    runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, endY, 12.5) } };
    const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime));
    // `open_floor` (plan 2026-12-11-l5-death-trips-a2 Task 1): the walk ends on the open floor of the column, never a cave floor of it.
    assert.deepEqual(runtime.submitted.find((call) => call.tool === "navigate")?.input, { x: 40, z: 12, near_y: nearY, open_floor: true, range: 1 });
    assert.deepEqual(result, { status: "done", detail });
  }
});

// Spec s9 SF2: a walk that starts in the remembered hole sends `open_own_plots` (its own plot's digs are opened for it).
const shelterHole = { x: 40, y: 66, z: 12, depth: 3, roofed: true, at: "2026-12-22 06:00" };

// The walk asks the remembered hole (surface cell y 66) with its remembered depth; the hole's bounds are `isInShaft`'s
// table (`shelter/spot.test.ts`).
const HOLE_CASES = [
  ["on the floor of the hole", 3, { x: 40.5, y: 63, z: 12.5 }, true],
  ["one block under the floor", 3, { x: 40.5, y: 62, z: 12.5 }, false],
  ["under the floor of a hole one cell deep", 1, { x: 40.5, y: 64, z: 12.5 }, false],
] as const;

for (const [what, depth, position, inside] of HOLE_CASES) {
  test(`go_to x z from ${what} sends open_own_plots only when it starts inside the remembered hole`, async () => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { ...position } };
    runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, 64, 12.5) } };
    await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime, { shelter: () => ({ ...shelterHole, depth }) }));
    const field = inside ? { open_own_plots: true } : {};
    assert.deepEqual(runtime.submitted.find((call) => call.tool === "navigate")?.input, { x: 40, z: 12, near_y: Math.floor(position.y), open_floor: true, range: 1, ...field });
  });
}

test("go_to with y from inside the remembered hole sends open_own_plots", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 40.5, y: 64, z: 12.5 } };
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, 64, 12.5) } };
  await runStep({ skill: "go_to", x: 40, y: 64, z: 12 }, contextFor(runtime, { shelter: () => shelterHole }));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "navigate")?.input, { x: 40, y: 64, z: 12, range: 1, open_own_plots: true });
});

test("go_to with no remembered hole sends no open_own_plots", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 40.5, y: 64, z: 12.5 } };
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, 64, 12.5) } };
  await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime, { shelter: () => null }));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "navigate")?.input, { x: 40, z: 12, near_y: 64, open_floor: true, range: 1 });
});

test("go_to with y from the remembered hole whose status read throws still walks, without the field", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, 64, 12.5) } };
  runtime.status = async () => { throw new Error("transport closed"); };
  await runStep({ skill: "go_to", x: 40, y: 64, z: 12 }, contextFor(runtime, { shelter: () => shelterHole }));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "navigate")?.input, { x: 40, y: 64, z: 12, range: 1 });
});

// RF4b #1 (review r4 #2): the walk to the door is worked out from a status read taken after the inner walk, never from the
// start read: a bot that left her hole on the inner walk sends the walk to the door without `open_own_plots`.
const DOOR_WALK_CASES: readonly { readonly name: string; readonly after: Position; readonly statusFails?: true; readonly field: { readonly open_own_plots?: true } }[] = [
  { name: "the inner walk leaves the hole", after: { x: 4.5, y: 64, z: 4.5 }, field: {} },
  { name: "the inner walk leaves the bot in the hole", after: { x: 40.5, y: 63, z: 12.5 }, field: { open_own_plots: true } },
  { name: "the status read after the inner walk rejects", after: { x: 40.5, y: 63, z: 12.5 }, statusFails: true, field: {} },
];

for (const c of DOOR_WALK_CASES) {
  test(`the walk to the door after a refused inner walk takes its field from the status read after the walk: ${c.name}`, async () => {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { x: 40.5, y: 63, z: 12.5 } };
    failsAfterMoving(runtime, "navigate", c.after, "[NAVIGATION_FAILED] inner");
    if (c.statusFails === true) {
      const status = runtime.status.bind(runtime);
      runtime.status = async () => {
        if (runtime.submitted.some(({ tool }) => tool === "navigate")) throw new Error("transport closed");
        return status();
      };
    }
    await runStep({ skill: "go_to", ...INNER }, contextFor(runtime, { home: () => RECORD, shelter: () => ({ ...shelterHole, depth: 3 }) }));
    assert.deepEqual(navigates(runtime).map(({ input }) => input), [{ ...INNER, range: 0, open_own_plots: true }, { ...DOOR, range: 1, ...c.field }]);
  });
}

// RF4b #2 (review r4 #3): a go_to that began in water and failed on dry land names no walk back into that water.
test("a go_to begun in water and failed on dry land says where it started is in water, and sends no walk back there", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } };
  runtime.waterCells.add("0,64,0");
  failsAfterMoving(runtime, "navigate", { x: 60.5, y: 64, z: 0.5 }, "[NAVIGATION_DEEP_WATER] The walk ran into deep water.");
  const result = await runStep({ skill: "go_to", x: 300, y: 64, z: 0 }, contextFor(runtime));
  assert.equal(navigates(runtime).length, 1);
  assert.deepEqual(result, { status: "failed", detail: "[NAVIGATION_DEEP_WATER] The walk ran into deep water.; stayed on dry land: where the walk started is in water" });
});

test("go_to with y sends the block it names and no open_floor", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, -41, 12.5) } };
  await runStep({ skill: "go_to", x: 40, y: -41, z: 12 }, contextFor(runtime));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "navigate")?.input, { x: 40, y: -41, z: 12, range: 1 });
});

// T2 of plan 2026-12-25-vg1-homes: the walk into the room of the bot's own small home (its record's inner cell) stands at range 0;
// any other cell keeps range 1. A refused inner walk is followed by the walk to the door cell (range 1), which says so.
const HOME = { home: () => RECORD };
test("a go_to to the inner cell of my small home is sent with range 0", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.navigate = { result: { status: "succeeded" } };
  const result = await runStep({ skill: "go_to", ...INNER }, contextFor(runtime, HOME));
  assert.deepEqual(navigates(runtime).map(({ input }) => input), [{ ...INNER, range: 0 }]);
  assert.deepEqual(result, { status: "done", detail: "reached x=0 y=64 z=1" });
});

// A second own small home (plan 2026-12-25-vg1-review-fixes RF1b, review r2 #4): the record's home is a house far off,
// and the small home is a note among her own houses. Its inner cell is walked to as the record's one is.
const FAR_DOOR = { x: 300, y: 64, z: 0 };
const FAR_RECORD = { ...RECORD, name: "my new house", door: FAR_DOOR, house: { ...RECORD.house, door: FAR_DOOR } };
const secondHome = (house: Partial<typeof RECORD.house> & { readonly dimension?: string } = {}) =>
  ({ home: () => FAR_RECORD, ownHouses: () => [{ name: "the old small home", detail: "", own: true, house: { ...RECORD.house, ...house } }] });

test("a go_to to the inner cell of a second small home of mine is sent with range 0, and refused it walks to that home's door", async () => {
  for (const house of [{}, { dimension: RECORD.dimension }]) {
    const runtime = new FakeRuntime();
    answerWalksInOrder(runtime, [{ status: "failed", error: "[NAVIGATION_FAILED] inner" }, { status: "succeeded", error: null }]);
    const result = await runStep({ skill: "go_to", ...INNER }, contextFor(runtime, secondHome(house)));
    assert.deepEqual(navigates(runtime).map(({ input }) => input), [{ ...INNER, range: 0 }, { ...DOOR, range: 1 }], JSON.stringify(house));
    assert.deepEqual(result, { status: "done", detail: `reached x=0 y=64 z=0; the walk to the cell inside failed first, this result is the walk to the door` });
  }
});

type WalkContext = Parameters<typeof contextFor>[1];
/** Each case sends its walk at range 1: every cell but the inner one of my own starter small home, and that inner cell where the home does not count. */
const RANGE_ONE_CASES: readonly { readonly name: string; readonly at: Position; readonly context?: WalkContext; readonly nether?: boolean; readonly unread?: boolean }[] = [
  { name: "the door", at: DOOR, context: HOME },
  { name: "another cell", at: { x: 5, y: 64, z: 5 }, context: HOME },
  { name: "above the inner cell", at: { ...INNER, y: INNER.y + 1 }, context: HOME },
  { name: "beside the inner cell", at: { ...INNER, x: INNER.x + 1 }, context: HOME },
  { name: "the inner cell of a house that is not a starter", at: INNER, context: { home: () => ({ ...RECORD, house: { ...RECORD.house, starter: false } }) } },
  { name: "the inner cell with no home", at: INNER },
  { name: "the inner cell in another dimension", at: INNER, context: HOME, nether: true },
  { name: "the inner cell when the status read throws", at: INNER, context: HOME, unread: true },
  { name: "the inner cell of a second house that is not a starter", at: INNER, context: secondHome({ starter: false }) },
  { name: "the inner cell of a second small home in another dimension", at: INNER, context: secondHome({ dimension: "the_nether" }) },
];

test("a go_to keeps range 1 except at the inner cell of my own starter small home", async () => {
  for (const c of RANGE_ONE_CASES) {
    const runtime = new FakeRuntime();
    if (c.nether === true) runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
    if (c.unread === true) runtime.status = async () => { throw new Error("transport closed"); };
    await runStep({ skill: "go_to", ...c.at }, contextFor(runtime, c.context));
    assert.deepEqual(navigates(runtime).map(({ input }) => input), [{ ...c.at, range: 1 }], c.name);
  }
});

// RF4b #3 (review r4, label trial): a go_to with the x and z of my small home's door and no y is the walk to that home.
const HUNG = { home: () => ({ ...RECORD, house: { ...RECORD.house, hung: true } }) };
for (const { name, context, walk, reached } of [
  { name: "my hung small home's door walks to the inner cell at range 0, with no open_floor", context: HUNG, walk: { ...INNER, range: 0 }, reached: "reached x=0 y=64 z=1" },
  { name: "my unhung small home's door walks to the door cell at range 1, as with its y", context: HOME, walk: { ...DOOR, range: 1 }, reached: "reached x=0 y=64 z=0" },
]) test(`a go_to with only the x and z of ${name}`, async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.navigate = { result: { status: "succeeded" } };
  const result = await runStep({ skill: "go_to", x: DOOR.x, z: DOOR.z }, contextFor(runtime, context));
  assert.deepEqual(navigates(runtime).map(({ input }) => input), [walk]);
  assert.deepEqual(result, { status: "done", detail: reached });
});

for (const { name, step } of [
  { name: "x and z", step: { skill: "go_to", x: DOOR.x, z: DOOR.z } },
  { name: "x, y and z", step: { skill: "go_to", ...DOOR } },
] as const) test(`a go_to with the ${name} of my small home's door, and refused the inner walk, walks to the door cell and says so`, async () => {
  const runtime = new FakeRuntime();
  answerWalksInOrder(runtime, [{ status: "failed", error: "[NAVIGATION_FAILED] inner" }, { status: "succeeded", error: null }]);
  const result = await runStep(step, contextFor(runtime, HUNG));
  assert.deepEqual(navigates(runtime).map(({ input }) => input), [{ ...INNER, range: 0 }, { ...DOOR, range: 1 }]);
  assert.deepEqual(result, { status: "done", detail: `reached x=0 y=64 z=0; ${WALKED_FIRST}` });
});

// T2 of plan 2026-12-26-l7-homes (H4): a go_to to the door's column at the door's height or one block above, in my hung small home, walks inside.
for (const { name, y, context, walk, reached } of [
  { name: "the door's feet height in my hung small home walks to the inner cell at range 0", y: DOOR.y, context: HUNG, walk: { ...INNER, range: 0 }, reached: "reached x=0 y=64 z=1" },
  { name: "the block above the door in my hung small home walks to the inner cell at range 0", y: DOOR.y + 1, context: HUNG, walk: { ...INNER, range: 0 }, reached: "reached x=0 y=64 z=1" },
  { name: "the door's height in my unhung small home walks to the door cell at range 1", y: DOOR.y, context: HOME, walk: { ...DOOR, range: 1 }, reached: "reached x=0 y=64 z=0" },
  { name: "one block below the door's height in my hung small home walks to that cell at range 1", y: DOOR.y - 1, context: HUNG, walk: { x: DOOR.x, y: DOOR.y - 1, z: DOOR.z, range: 1 }, reached: "reached x=0 y=63 z=0" },
  { name: "two blocks above the door in my hung small home walks to that cell at range 1", y: DOOR.y + 2, context: HUNG, walk: { x: DOOR.x, y: DOOR.y + 2, z: DOOR.z, range: 1 }, reached: "reached x=0 y=66 z=0" },
] as const) test(`a go_to with the door's x y z: ${name}`, async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.navigate = { result: { status: "succeeded" } };
  const result = await runStep({ skill: "go_to", x: DOOR.x, y, z: DOOR.z }, contextFor(runtime, context));
  assert.deepEqual(navigates(runtime).map(({ input }) => input), [walk]);
  assert.deepEqual(result, { status: "done", detail: reached });
});

test("a go_to with the x and z beside my small home's door, or the door's x and z in another dimension, keeps the walk to the open floor", async () => {
  const cases: readonly { readonly name: string; readonly at: { readonly x: number; readonly z: number }; readonly nether?: boolean }[] = [
    { name: "beside the door", at: { x: DOOR.x + 1, z: DOOR.z } },
    { name: "beside the door on z", at: { x: DOOR.x, z: DOOR.z - 1 } },
    { name: "the door's x and z in the nether", at: { x: DOOR.x, z: DOOR.z }, nether: true },
  ];
  for (const c of cases) {
    const runtime = new FakeRuntime();
    if (c.nether === true) runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
    runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(c.at.x + 0.5, 64, c.at.z + 0.5) } };
    await runStep({ skill: "go_to", ...c.at }, contextFor(runtime, HUNG));
    assert.deepEqual(navigates(runtime).map(({ input }) => input), [{ x: c.at.x, z: c.at.z, near_y: 64, open_floor: true, range: 1 }], c.name);
  }
});

// Review r4 of RF4b: the door's x z walks to the home, so a refused walk there offers no walk to the open floor (it would loop).
test("a refused go_to with the x and z of my hung small home's door offers no walk to the open floor there", async () => {
  const runtime = new FakeRuntime();
  const refused = navigateOutcomes.unsupportedTarget({ x: DOOR.x, y: DOOR.y, z: DOOR.z }, 1, 64);
  answerWalksInOrder(runtime, [{ status: "failed", error: refused }, { status: "failed", error: refused }]);
  const result = await runStep({ skill: "go_to", x: DOOR.x, z: DOOR.z }, contextFor(runtime, HUNG));
  assert.equal(result.status, "failed");
  assert.doesNotMatch(result.status === "failed" ? result.detail : "", /\(no "y"\)/u);
});

const WALKED_FIRST = "the walk to the cell inside failed first, this result is the walk to the door";

test("a go_to to the inner cell that is refused walks to the door cell, which says the inner walk failed first; the next go_to runs", async () => {
  const runtime = new FakeRuntime();
  answerWalksInOrder(runtime, [{ status: "failed", error: "[NAVIGATION_FAILED] inner" }, { status: "succeeded", error: null }]);
  const result = await runStep({ skill: "go_to", ...INNER }, contextFor(runtime, HOME));
  assert.deepEqual(navigates(runtime).map(({ input }) => input), [{ ...INNER, range: 0 }, { ...DOOR, range: 1 }]);
  assert.deepEqual(result, { status: "done", detail: `reached x=0 y=64 z=0; ${WALKED_FIRST}` });
  // A next action from the state the refusal leaves (the bot stands at the door, the inner cell taken) runs and ends done.
  assert.deepEqual(await runStep({ skill: "go_to", ...INNER }, contextFor(runtime, HOME)), { status: "done", detail: "reached x=0 y=64 z=1" });
  const both = new FakeRuntime();
  answerWalksInOrder(both, [{ status: "failed", error: "[NAVIGATION_FAILED] inner" }, { status: "failed", error: "[NAVIGATION_FAILED] door" }]);
  assert.deepEqual(await runStep({ skill: "go_to", ...INNER }, contextFor(both, HOME)), { status: "failed", detail: `[NAVIGATION_FAILED] door; ${WALKED_FIRST}` });
});

test("a go_to to the inner cell whose walk a cover refusal stops sends no walk to the door and adds no words", async () => {
  const runtime = new FakeRuntime();
  const cover = "[NAVIGATION_STOPPED] Pathfinder stopped: [COVER_ROUTE_REFUSED] a mob in sight.";
  answerWalksInOrder(runtime, [{ status: "failed", error: cover }]);
  const result = await runStep({ skill: "go_to", ...INNER }, contextFor(runtime, HOME));
  assert.deepEqual(navigates(runtime).map(({ input }) => input), [{ ...INNER, range: 0 }]);
  assert.equal(result.status, "failed");
  assert.ok(result.status === "failed" && !result.detail.includes("cell inside") && !result.detail.includes(WALKED_FIRST), JSON.stringify(result));
});

test("a go_to to the inner cell cancelled during its walk to the door is stopped, and sends no walk after the stop", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  const submit = runtime.submit.bind(runtime);
  let walks = 0;
  runtime.submit = async (tool, input) => {
    if (tool !== "navigate") return submit(tool, input);
    runtime.submitted.push({ tool, input });
    walks += 1;
    if (walks === 1) return { state: "settled", actionId: "walk", status: "failed", error: "[NAVIGATION_FAILED] inner" };
    controller.abort();
    return { state: "settled", actionId: "walk", status: "cancelled", error: null };
  };
  assert.deepEqual(await runStep({ skill: "go_to", ...INNER }, contextFor(runtime, { ...HOME, signal: controller.signal })), { status: "stopped" });
  assert.deepEqual(navigates(runtime).map(({ input }) => input), [{ ...INNER, range: 0 }, { ...DOOR, range: 1 }]);
});

test("a refused inner walk then a door walk that fails far away: the start note is said once, after the door walk's words", async () => {
  const runtime = new FakeRuntime();
  const submit = runtime.submit.bind(runtime);
  let walks = 0;
  runtime.submit = async (tool, input) => {
    if (tool !== "navigate") return submit(tool, input);
    runtime.submitted.push({ tool, input });
    walks += 1;
    if (walks === 1) return { state: "settled", actionId: "walk", status: "failed", error: "[NAVIGATION_FAILED] inner" };
    runtime.snapshot = { ...runtime.snapshot, position: { x: -120, y: 64, z: 0 } };
    return { state: "settled", actionId: "walk", status: "failed", error: "[NAVIGATION_DEEP_WATER] The walk ran into deep water." };
  };
  const result = await runStep({ skill: "go_to", ...INNER }, contextFor(runtime, HOME));
  assert.deepEqual(navigates(runtime).map(({ input }) => input), [{ ...INNER, range: 0 }, { ...DOOR, range: 1 }]);
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  assert.equal(detail.split("from where this walk started").length - 1, 1, detail);
  assert.ok(detail.endsWith(`; ${WALKED_FIRST}; you are 120 blocks west from where this walk started: {"skill":"go_to","x":0,"y":64,"z":0} walks back`), detail);
});

test("a go_to to the inner cell cancelled while its walk is refused sends no walk to the door", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  runtime.failNext.navigate = { error: "[NAVIGATION_FAILED] inner", effect: aborts(controller) };
  assert.deepEqual(await runStep({ skill: "go_to", ...INNER }, contextFor(runtime, { ...HOME, signal: controller.signal })), { status: "stopped" });
  assert.deepEqual(navigates(runtime).map(({ input }) => input), [{ ...INNER, range: 0 }]);
});

test("go_to x z whose walk answers no end says the ground it reached", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.navigate = { result: { status: "succeeded" } };
  const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "reached the ground at 40 12" });
});

// Task 3 of plan 2026-12-26-l7-find-words: a go_to that ends on the cell it began on says nothing was walked.
const STOOD = "; you already stood there: nothing was walked";
for (const { name, step } of [
  { name: "x z", step: { skill: "go_to", x: 0, z: 0 } },
  { name: "x y z", step: { skill: "go_to", x: 0, y: 64, z: 0 } },
] as const) test(`go_to ${name} that is done on the cell the bot stands on says so`, async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(0, 64, 0) } };
  assert.deepEqual(await runStep(step, contextFor(runtime)), { status: "done", detail: `reached x=0 y=64 z=0${STOOD}` });
});

test("go_to x z that is done on another cell, or in the same column at another height, says nothing of standing", async () => {
  for (const [start, end, reached] of [[{ x: 20, y: 64, z: 0 }, { x: 0, y: 64, z: 0 }, "x=0 y=64 z=0"], [{ x: 0, y: 40, z: 0 }, { x: 0, y: 69, z: 0 }, "x=0 y=69 z=0"]] as const) {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, position: { ...start } };
    runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(end.x, end.y, end.z) } };
    const result = await runStep({ skill: "go_to", x: 0, z: 0 }, contextFor(runtime));
    assert.deepEqual(result, { status: "done", detail: `reached ${reached}` });
  }
});

test("go_to x z is done with standing words when the status read and the walk's end share a floored cell", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.7, y: 64, z: 0.3 } };
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(0.3, 64, 0.7) } };
  assert.deepEqual(await runStep({ skill: "go_to", x: 0, z: 0 }, contextFor(runtime)), { status: "done", detail: `reached x=0 y=64 z=0${STOOD}` });
});

test("go_to x z is done with no standing words when the walk's end is across a cell edge from the status read", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: -0.3, y: 64, z: 0 } };
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(0.3, 64, 0) } };
  assert.deepEqual(await runStep({ skill: "go_to", x: 0, z: 0 }, contextFor(runtime)), { status: "done", detail: "reached x=0 y=64 z=0" });
});

test("go_to with y that is done on the cell the bot stands on adds no words when the status read fails", async () => {
  const unread = new FakeRuntime();
  unread.status = async () => { throw new Error("transport closed"); };
  unread.succeedNext.navigate = { result: { status: "succeeded", ...endAt(0, 64, 0) } };
  assert.deepEqual(await runStep({ skill: "go_to", x: 0, y: 64, z: 0 }, contextFor(unread)), { status: "done", detail: "reached x=0 y=64 z=0" });
});

test("go_to x z whose status read throws fails and sends no walk", async () => {
  const runtime = new FakeRuntime();
  runtime.status = async () => { throw new Error("transport closed"); };
  const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "could not read where you stand: transport closed" });
  assert.equal(runtime.submitted.some((call) => call.tool === "navigate"), false);
});

test("go_to x z stopped during the status read is stopped and sends no walk", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  const held = runtime.holdNextStatus();
  const pending = runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime, { signal: controller.signal }));
  // The status read must start before any walk: a run that ends first (the old code walks with no read) fails this named assert, not a hang.
  const first = await Promise.race([held.started.then(() => "status read began"), pending.then(() => "run ended first")]);
  assert.equal(first, "status read began");
  controller.abort();
  held.release();
  assert.deepEqual(await pending, { status: "stopped" });
  assert.equal(runtime.submitted.some((call) => call.tool === "navigate"), false);
});

test("go_to x z whose status read throws after a stop is stopped and sends no walk", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  runtime.status = async () => { controller.abort(); throw new Error("transport closed"); };
  const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime, { signal: controller.signal }));
  assert.deepEqual(result, { status: "stopped" });
  assert.equal(runtime.submitted.some((call) => call.tool === "navigate"), false);
});

test("go_to x z that ends underground is followed by a go_to with y from there", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 3.7, y: -40.3, z: -2.2 } };
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, -41, 12.5) } };
  assert.deepEqual(await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime)), { status: "done", detail: "reached x=40 y=-41 z=12" });
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, 66, 12.5) } };
  assert.deepEqual(await runStep({ skill: "go_to", x: 40, y: 66, z: 12 }, contextFor(runtime)), { status: "done", detail: "reached x=40 y=66 z=12" });
});

// Plan 2026-12-20-goal-met-reads-done Task 5: a walk that answered before the stop is done (it read stopped); the stops before it ran are covered above.
test("go_to x z whose walk answered while the signal aborted is done", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  runtime.succeedNext.navigate = { result: { status: "succeeded", ...endAt(40.5, 66, 12.5) }, effect: () => controller.abort() };
  const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime, { signal: controller.signal }));
  assert.deepEqual(result, { status: "done", detail: "reached x=40 y=66 z=12" });
});

test("go_to x z refused for water keeps the refusal code", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.navigate = { error: "[NAVIGATION_TARGET_WATER] (40, 12) is water with no shore within reach" };
  const result = await runStep({ skill: "go_to", x: 40, z: 12 }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.match("detail" in result ? result.detail : "", /^\[NAVIGATION_TARGET_WATER\]/u);
});

test("go_to with y refused for no footing offers the same x z without y", async () => {
  const runtime = new FakeRuntime();
  const error = navigateOutcomes.unsupportedTarget({ x: -584, y: 70, z: 168 }, 1, 64);
  runtime.failNext.navigate = { error };
  const step: Step = { skill: "go_to", x: -584, y: 70, z: 168 };
  const result = await runStep(step, contextFor(runtime));
  const offer = `{"skill":"go_to","x":-584,"z":168} (no "y") walks to the open floor there`;
  assert.deepEqual(result, { status: "failed", detail: `${error}; ${offer}` });
  // The next action taken from that detail parses, has no y, and is a different step from the refused one.
  const offered = stepSchema.parse(JSON.parse(offer.slice(0, offer.indexOf("}") + 1)));
  assert.equal("y" in offered, false);
  assert.notEqual(stepKey(offered), stepKey(step));
});

test("go_to with y gets the offer from the outcome's code, not from its text (review 2026-12-12 homes S2)", async () => {
  const offer = `{"skill":"go_to","x":-584,"z":168} (no "y") walks to the open floor there`;
  // A seam, not a runtime answer: on every real path a settled failure's `code` is its text's bracket prefix (`body.ts` `errorCode`) and
  // a runtime refusal never carries this code. The refused state is the one the fake can give with a code and no bracketed text, so
  // it pins the decision to `outcome.code` (red on the old text test). The real-shape proof is the settled test above.
  const refused = new FakeRuntime();
  refused.refuseNext = { state: "refused", code: "NAVIGATION_TARGET_UNSUPPORTED", error: "no footing at that height", activeActionId: null, unretrievedActionId: null };
  const byCode = await runStep({ skill: "go_to", x: -584, y: 70, z: 168 }, contextFor(refused));
  assert.deepEqual(byCode, { status: "failed", detail: `NAVIGATION_TARGET_UNSUPPORTED: no footing at that height; ${offer}` });
  // Guard, green before and after the change: a text that only quotes the code (its own code is another one, or none) gets no offer.
  for (const error of ["[NAVIGATION_TARGET_WATER] not [NAVIGATION_TARGET_UNSUPPORTED]", "the route said [NAVIGATION_TARGET_UNSUPPORTED] once"]) {
    const quoted = new FakeRuntime();
    quoted.failNext.navigate = { error };
    assert.deepEqual(await runStep({ skill: "go_to", x: -584, y: 70, z: 168 }, contextFor(quoted)), { status: "failed", detail: error });
  }
});

test("go_to with y refused for water keeps its text", async () => {
  const runtime = new FakeRuntime();
  const error = "[NAVIGATION_TARGET_WATER] x";
  runtime.failNext.navigate = { error };
  const result = await runStep({ skill: "go_to", x: 40, y: 64, z: 12 }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: error });
});

// A piece a step gained is worn after the step, failed or not (plan 2026-12-13-l6fix-armour T4); a stop sends no read and no equip.
const chestplateGained = { slot: "torso" as const, item: "iron_chestplate", sourceSlot: 12 };
const failedStep = { status: "failed" as const, detail: "[TOOL_TIER_LOST] stone_axe was lost; no axe remains." };

// The red test: a piece gained by a failed step is worn and the failed status kept. Its tail: on the snapshot the equip leaves, a second wear sends no second equip.
test("wearGained wears a piece gained by a failed step, keeps the failed status, and sends no second equip on the worn snapshot", async () => {
  const runtime = new FakeRuntime();
  const before = await runtime.status();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_chestplate", count: 1 }], gearBetter: [chestplateGained] };
  // The worn answer of `equip` (**unverified**: our unit test on the fake, src/actions/equip/equip.test.ts:158; no equip contract
  // check under tests/minecraft/contract yet): the piece leaves the carried slots and no gearBetter entry names it.
  runtime.succeedEffects.equip = () => { runtime.snapshot = { ...runtime.snapshot, inventory: [], gearBetter: [] }; };
  const context = contextFor(runtime);
  assert.deepEqual(await wearGained(context, before, failedStep), { status: "failed", detail: `${failedStep.detail}; wore iron_chestplate` });
  assert.deepEqual(runtime.submitted.filter((call) => call.tool === "equip").map((call) => call.input), [{ items: [{ item_name: "iron_chestplate", source_slot: 12 }] }]);
  // Guard, green before and after the change for this tail: a second wear on the worn snapshot sends no second equip.
  const worn = await runtime.status();
  assert.deepEqual(await wearGained(context, worn, failedStep), failedStep);
  assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 1);
});

// The red test (Task 12): a wear the equip refuses says the reason its own answer gives for each refused item.
test("wearGained: a refused wear names the reason of each refused item", async () => {
  const runtime = new FakeRuntime();
  const before = await runtime.status();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_chestplate", count: 1 }], gearBetter: [chestplateGained] };
  const refused = { item: "iron_chestplate", destination: "torso", equipped: false, error: "[EQUIP_NOT_CARRIED] No iron_chestplate is carried." };
  const error = "[EQUIP_INCOMPLETE] 1 of 1 item could not be equipped.";
  runtime.failNext.equip = { error, status: "failed", result: { status: "failed", error, equip: { equipped: [refused], equipment: { hand: null, offHand: null, head: null, torso: null, legs: null, feet: null } } } };
  const result = await wearGained(contextFor(runtime), before, failedStep);
  assert.equal(result.status, "failed");
  assert.match(result.detail, /; could not wear iron_chestplate: \[EQUIP_INCOMPLETE\] 1 of 1 item could not be equipped\.; \[EQUIP_NOT_CARRIED\] No iron_chestplate is carried\.$/u);
});

// Guard, green before and after the change: a stopped step is returned at once, with no read and no equip.
test("wearGained after a stopped step sends no status read and no equip", async () => {
  const runtime = new FakeRuntime();
  const before = await runtime.status();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_chestplate", count: 1 }], gearBetter: [chestplateGained] };
  let reads = 0;
  runtime.status = async () => { reads++; return runtime.snapshot; };
  assert.deepEqual(await wearGained(contextFor(runtime), before, { status: "stopped" }), { status: "stopped" });
  assert.equal(reads, 0);
  assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 0);
});

// A refused hunt of a kind the bot bred leads with where and when (plan 2026-12-14-animal-breeding-a2 Task 11b).
test("the hunt answer leads with the herd", async () => {
  const now = Date.parse("2026-12-19T12:00:00.000Z");
  const clock = createFakeClock({ mode: "mocked", startMs: now });
  using _timers = clock.install();
  const herd: KnownHerd = { animal: "cow", x: 12, y: 64, z: -16, dimension: "minecraft:overworld", bredAt: new Date(now - 14 * 60_000).toISOString(), adultsNear: 2, youngNear: 1 };
  const runtime = new FakeRuntime();
  runtime.mobDrops = { beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 0, biomes: ["plains"], explored: null }] };
  runtime.failNext.collect_mob_drop = { error: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained." };
  const result = await runStep({ skill: "hunt", mob: "cow", drop: "beef", count: 1 }, contextFor(runtime, { herds: () => [herd] }));
  assert.deepEqual(result, { status: "failed", detail: "[HUNT_TARGET_NOT_LOADED] No loaded cow remained. (you bred cow at 12 -16, 20 blocks away, 14 min ago; cow: none loaded, spawns in plains, none explored; hunted cow for beef; no other mob drops it)", sourceFailure: true });
});

// Plan 2026-12-20-goal-met-reads-done Task 5: a step whose action answered is never read as stopped because the agent set it aside after the answer.
const aborts = (controller: AbortController) => () => controller.abort();

test("once: an answer that settled succeeded while the signal aborted is done, a cancelled one is stopped", async () => {
  const answered = new FakeRuntime();
  const during = new AbortController();
  answered.succeedNext.eat_food = { result: { status: "succeeded" }, effect: aborts(during) };
  assert.deepEqual(await runStep({ skill: "eat", food: "bread" }, contextFor(answered, { signal: during.signal })), { status: "done", detail: "ate bread" });
  const before = new AbortController();
  before.abort();
  assert.deepEqual(await runStep({ skill: "eat", food: "bread" }, contextFor(new FakeRuntime(), { signal: before.signal })), { status: "stopped" });
});

test("once: a partial answer is part done", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.eat_food = { status: "partial", error: "[EAT_INCOMPLETE] half" };
  assert.deepEqual(await runStep({ skill: "eat", food: "bread" }, contextFor(runtime)), { status: "done", partly: true, detail: "part done: [EAT_INCOMPLETE] half" });
});

test("go_to with y: a walk that answered succeeded while the signal aborted is done, a cancelled one is stopped", async () => {
  const answered = new FakeRuntime();
  const during = new AbortController();
  answered.succeedNext.navigate = { result: { status: "succeeded" }, effect: aborts(during) };
  assert.deepEqual(await runStep({ skill: "go_to", x: 12, y: 60, z: 2 }, contextFor(answered, { signal: during.signal })), { status: "done", detail: "reached x=12 y=60 z=2" });
  const before = new AbortController();
  before.abort();
  assert.deepEqual(await runStep({ skill: "go_to", x: 12, y: 60, z: 2 }, contextFor(new FakeRuntime(), { signal: before.signal })), { status: "stopped" });
});

test("collect_block: an answer read after the stop is done; partial is part done; failed stays failed", async () => {
  const stopped = new FakeRuntime();
  const during = new AbortController();
  stopped.succeedNext.collect_block = { result: { status: "succeeded" }, effect: aborts(during) };
  assert.deepEqual(await runStep({ skill: "collect_block", block: "oak_log", count: 2 }, contextFor(stopped, { signal: during.signal })), { status: "done", detail: "collected 2 oak_log" });
  const part = new FakeRuntime();
  part.failNext.collect_block = { status: "partial", error: "[COLLECT_SHORT] got 1 of 2" };
  assert.deepEqual(await runStep({ skill: "collect_block", block: "oak_log", count: 2 }, contextFor(part)), { status: "done", partly: true, detail: "part done: [COLLECT_SHORT] got 1 of 2" });
  const failed = new FakeRuntime();
  failed.failNext.collect_block = { error: "[COLLECT_NO_BLOCK] none" };
  assert.equal((await runStep({ skill: "collect_block", block: "oak_log", count: 2 }, contextFor(failed))).status, "failed");
});

test("recover_items: a partial pickup that gained a piece of gear still wears it, and says part done", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedEffects.equip = () => { runtime.snapshot = { ...runtime.snapshot, inventory: [], gearBetter: [] }; };
  const error = "[PICKUP_INCOMPLETE] Some observed items were not confirmed in inventory.";
  runtime.failNext.pick_up_items = { status: "partial", error, effect: () => { runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_chestplate", count: 1 }], gearBetter: [chestplateGained] }; } };
  const result = await runStep({ skill: "recover_items" }, contextFor(runtime));
  assert.deepEqual(result, { status: "done", partly: true, detail: `part done: ${error}; wore iron_chestplate` });
  assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 1);
});

test("recover_items: a pickup that answered succeeded while the signal aborted is done and wears nothing", async () => {
  const runtime = new FakeRuntime();
  const during = new AbortController();
  runtime.succeedNext.pick_up_items = { result: { status: "succeeded" }, effect: () => { runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "iron_chestplate", count: 1 }], gearBetter: [chestplateGained] }; during.abort(); } };
  const result = await runStep({ skill: "recover_items" }, contextFor(runtime, { signal: during.signal }));
  assert.equal(result.status, "done");
  assert.equal(runtime.submitted.filter((call) => call.tool === "equip").length, 0);
});

// The doorway a walk left open that a later walk can shut (plan 2026-12-23-doorway-end T3, spec D1): said after the result, for
// the last walk of the step only.
const LEFT_OPEN = "Doorway at 1,63,2: An entity occupies the doorway.";
const LEFT_OPEN_WORDS = `; left open after this walk: ${LEFT_OPEN} A later walk shuts a door or gate it can reach.`;

test("go_to says the doorway its walk left open, after the area it opened", async () => {
  const runtime = new FakeRuntime();
  answerWalksInOrder(runtime, [{ status: "succeeded", error: null, result: { navigation: { regionsOpened: [ownStored], openDoorways: LEFT_OPEN } } }]);
  assert.deepEqual(await runStep(stepSchema.parse({ skill: "go_to", ...at }), contextFor(runtime)), {
    status: "done",
    detail: `reached x=0 y=64 z=0; opened Ayla's protected area #4 (owner Someone) to leave it${LEFT_OPEN_WORDS}`,
  });
});

// A walk that passed beside lava says so after the result, on success and on failure (plan 2027-01-01-p5-routes Task 4).
const BESIDE_LAVA = { steps: 3, damage: 2 };

const BESIDE_LAVA_WALKS = [
  { name: "on success", walk: { status: "succeeded", error: null, result: { navigation: { besideLava: BESIDE_LAVA } } }, status: "done" },
  { name: "on failure", walk: { status: "failed", error: "[NAVIGATION_STOPPED] Pathfinder stopped: no path.", result: { navigation: { besideLava: BESIDE_LAVA, end: { x: 0, y: 64, z: 0 }, endDimension: "overworld", toolsLost: [] } } }, status: "failed" },
] as const;

for (const { name, walk, status } of BESIDE_LAVA_WALKS) test(`go_to says the walk passed beside lava, ${name}`, async () => {
  const runtime = new FakeRuntime();
  answerWalksInOrder(runtime, [walk]);
  const result = await runStep(stepSchema.parse({ skill: "go_to", ...at }), contextFor(runtime));
  assert.equal(result.status, status);
  assert.match(result.detail ?? "", /, passed beside lava$/u);
});

/** A `tool` call that moves the bot to `to` and then fails with `error`, as a walk stopped part way does (plan 2026-12-25-vg1-work Task 6). */
function failsAfterMoving(runtime: FakeRuntime, tool: string, to: { readonly x: number; readonly y: number; readonly z: number }, error: string): void {
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (name, input) => {
    if (name !== tool) return submit(name, input);
    runtime.submitted.push({ tool: name, input });
    runtime.snapshot = { ...runtime.snapshot, position: to };
    return { state: "settled", actionId: "walk", status: "failed", error };
  };
}

// The far go_to cases in one table: a failed walk names its way back, except in another dimension (plan 2026-12-25-vg1-work Task 6).
for (const { name, step, otherDimension = false } of [
  { name: "a go_to that fails far from its start says where it started", step: { skill: "go_to", ...at } },
  { name: "a go_to without y that fails far from its start says where it started", step: { skill: "go_to", x: 500, z: 0 } },
  { name: "a go_to that fails far from its start in another dimension says nothing of where it started", step: { skill: "go_to", ...at }, otherDimension: true },
] as const) test(name, async () => {
  const runtime = new FakeRuntime();
  failsAfterMoving(runtime, "navigate", { x: -120, y: 64, z: 0 }, "[NAVIGATION_DEEP_WATER] The walk ran into deep water.");
  if (otherDimension) {
    const submit = runtime.submit.bind(runtime);
    runtime.submit = async (tool, input) => {
      const outcome = await submit(tool, input);
      runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
      return outcome;
    };
  }
  const result = await runStep(stepSchema.parse(step), contextFor(runtime));
  assert.equal(result.status, "failed");
  const detail = result.status === "failed" ? result.detail : "";
  if (otherDimension) assert.ok(!detail.includes("from where this walk started"), detail);
  else assert.ok(detail.endsWith(`; you are 120 blocks west from where this walk started: {"skill":"go_to","x":0,"y":64,"z":0} walks back`), detail);
});

// Guard, green before and after the change: a failed walk within the return range of its start names nothing.
test("Guard, green before and after the change: a go_to that fails within the return range of its start says nothing of where it started", async () => {
  const runtime = new FakeRuntime();
  failsAfterMoving(runtime, "navigate", { x: -3, y: 64, z: 0 }, "[NAVIGATION_DEEP_WATER] The walk ran into deep water.");
  const result = await runStep(stepSchema.parse({ skill: "go_to", ...at }), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.ok(result.status === "failed" && !result.detail.includes("from where this walk started"), result.status === "failed" ? result.detail : "");
});

test("a recover_items that fails far from where it started says where it started", async () => {
  const runtime = new FakeRuntime();
  failsAfterMoving(runtime, "pick_up_items", { x: 0, y: 64, z: 120 }, "[PICKUP_INCOMPLETE] 0 of 2 items could not be picked up.");
  const result = await runStep(stepSchema.parse({ skill: "recover_items" }), contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.ok(result.status === "failed" && result.detail.endsWith(`; you are 120 blocks south from where this walk started: {"skill":"go_to","x":0,"y":64,"z":0} walks back`), result.status === "failed" ? result.detail : "");
});

// Plan 2026-12-25-vg1-work Task 12 (N18): an equip that refused an item says why, from the entry the runtime gives it.
test("an equip of an item not carried says so", async () => {
  const runtime = new FakeRuntime();
  const refused = { item: "iron_chestplate", destination: "torso", equipped: false, error: "[EQUIP_NOT_CARRIED] No iron_chestplate is carried." };
  runtime.failNext.equip = { error: "[EQUIP_INCOMPLETE] 1 of 1 item could not be equipped.", status: "failed", result: { status: "failed", error: "[EQUIP_INCOMPLETE] 1 of 1 item could not be equipped.", equip: { equipped: [refused], equipment: { hand: null, offHand: null, head: null, torso: null, legs: null, feet: null } } } };
  const result = await runStep({ skill: "equip", item: "iron_chestplate" }, contextFor(runtime));
  assert.equal(result.status, "failed");
  assert.ok(result.status === "failed" && result.detail.includes("No iron_chestplate is carried."), result.status === "failed" ? result.detail : "");
});
