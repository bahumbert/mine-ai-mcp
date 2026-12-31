// A refused hunt walks to where that animal was last seen, and the hunt is sent again there (plan 2026-12-27-fix-meat-hunts Task 2, spec "Way 1").
import assert from "node:assert/strict";
import test from "node:test";
import { HostileInterruptions } from "./hostile-interruptions.ts";
import { huntFarther, isNotLoaded, newHuntScope } from "./hunt-walk.ts";
import type { MobWhereabouts } from "./mob-source.ts";
import type { ForegroundTool } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, TEMPLATES_WITH_HIGH_ROOF } from "../testing.ts";
import { shippedFoods } from "../testing-foods.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";

const REFUSED = "[HUNT_TARGET_NOT_LOADED] no pig is loaded within reach";
const PIG: MobWhereabouts = { mob: "pig", hostile: false, loaded: 0, drops: [{ item: "porkchop", chance: 1, food: 3 }] };
/** A place a pig was seen at: the first one walked to is the one nearest the bot where it stands, 16 to 192 blocks (`src/world/mob-sightings.ts`). */
const FAR = { x: 112, z: 0 };

/** A bot with a furnace and coal, the shipped foods, and porkchop that smelts into cooked porkchop. */
function porkWorld(): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.food = shippedFoods();
  runtime.smelting = { cooked_porkchop: ["porkchop"] };
  runtime.mobDrops = { porkchop: [{ mob: "pig", chance: 1, hostile: false, loaded: 2 }] };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "coal", count: 8 }, { name: "furnace", count: 1 }] };
  return runtime;
}

/** The mob's sightings at these places, read as the runtime reads them: distance from where the bot stands now, 16 to 192 blocks, nearest first. */
function sightingsAt(runtime: FakeRuntime, places: readonly { readonly x: number; readonly z: number; readonly caveDepth?: number }[], entry: MobWhereabouts = PIG): void {
  runtime.mobWhereabouts = async (mobs) => {
    const from = runtime.snapshot.position;
    const sightings = places.map(({ x, z, caveDepth }) => ({ x, y: 64, z, distance: Math.round(Math.hypot(x - from.x, z - from.z)), minutesAgo: 1, count: 1, ...(caveDepth === undefined ? {} : { caveDepth }) }))
      .filter(({ distance }) => distance > 16 && distance <= 192).sort((a, b) => a.distance - b.distance);
    return Object.fromEntries(mobs.filter((mob) => mob === entry.mob).map((mob) => [mob, { ...entry, sightings }]));
  };
}

/** The next `times` calls of `tool` fail with `failure`: each failure re-arms the next, since `failNext` settles once. */
function failTimes(runtime: FakeRuntime, tool: "collect_mob_drop" | "navigate", times: number, failure: { readonly error: string; readonly status?: "failed" | "partial" | "cancelled"; readonly effect?: () => void }): void {
  let left = times;
  const arm = (): void => {
    if (left === 0) return;
    left -= 1;
    runtime.failNext[tool] = { ...failure, effect: () => { failure.effect?.(); arm(); } };
  };
  arm();
}

const context = (runtime: FakeRuntime, signal?: AbortSignal) => ({ ...contextFor(runtime, signal === undefined ? {} : { signal }), hostileInterruptions: new HostileInterruptions(() => 0) });
const hunt = (runtime: FakeRuntime, mob: string, drop: string, count: number, signal?: AbortSignal) => runStep({ skill: "hunt", mob, drop, count }, context(runtime, signal));
const getItems = (runtime: FakeRuntime, item: string, count: number) => runStep({ skill: "get_items", items: [{ item, count }] }, context(runtime));
const calls = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
const hunts = (runtime: FakeRuntime) => calls(runtime, "collect_mob_drop").map((input) => [input.mob_name, input.drop_name]);
// The walk home to the furnace after a cook goes to the origin: no hunt place of these tests is there, so it is not counted as a hunt walk.
const walks = (runtime: FakeRuntime) => calls(runtime, "navigate").map((input) => [input.x, input.z]).filter(([x, z]) => x !== 0 || z !== 0);
const carried = (runtime: FakeRuntime, item: string) => runtime.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
const detailOf = (result: { readonly status: string; readonly detail?: string }) => result.detail ?? "";

test("a refused hunt whose failure also carries a spent hold is not a walk-to-the-place refusal", () => {
  const held = "[HOSTILE_SETTLED] hide ended with hidden at health 7: Hidden, but health is still 7: the 90-second hold ran out; the threat still prevents leaving cover.";
  assert.equal(isNotLoaded({ status: "failed", detail: `${REFUSED}; ${held}` }), false);
  assert.equal(isNotLoaded({ status: "failed", detail: REFUSED }), true);
});

test("get_items cooked_porkchop: a refused hunt walks to the pig seen at x 112, and the second hunt there gets it", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  const result = await getItems(runtime, "cooked_porkchop", 2);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(walks(runtime), [[112, 0]]);
  assert.deepEqual(hunts(runtime), [["pig", "porkchop"], ["pig", "porkchop"]]);
  assert.equal(carried(runtime, "cooked_porkchop"), 2);
});

test("hunt pig for cooked_porkchop: the refused hunt walks to the pig seen at x 112 and the hunt there is done", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  const result = await hunt(runtime, "pig", "cooked_porkchop", 2);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(walks(runtime), [[112, 0]]);
  assert.deepEqual(hunts(runtime), [["pig", "porkchop"], ["pig", "porkchop"]]);
  assert.equal(carried(runtime, "cooked_porkchop"), 2);
});

test("a place with no pig is left for the next one: the bot takes the nearest place from where it stands, not from the start", async () => {
  const runtime = porkWorld();
  // From the start: 112 (A), 120 (B), 112 < 120. From A: B is 164 and C 176, so B is the nearest; C is nearer the start than B but farther from A.
  sightingsAt(runtime, [FAR, { x: 0, z: -120 }, { x: -25, z: 111 }]);
  failTimes(runtime, "collect_mob_drop", 2, { error: REFUSED });
  const result = await hunt(runtime, "pig", "porkchop", 2);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(walks(runtime), [[112, 0], [0, -120]]);
  assert.equal(hunts(runtime).length, 3);
});

test("a walk's hunt that gives part and is refused again is not walked on from: the second place stays unwalked", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR, { x: 150, z: 0 }]);
  // The first hunt is refused; the hunt sent at FAR gives part and is refused again.
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED, effect: () => { runtime.failNext.collect_mob_drop = { error: REFUSED, status: "partial" }; } });
  const result = await hunt(runtime, "pig", "porkchop", 2);
  assert.deepEqual(walks(runtime), [[112, 0]], JSON.stringify(result));
  assert.equal(hunts(runtime).length, 2);
  // The part given means no "none there" note: the place was not empty.
  assert.doesNotMatch(detailOf(result), /walked to where/u, detailOf(result));
});

test("a refusal other than not loaded is answered as it is: no place is walked to", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 1, { error: "[HUNT_OUTMATCHED] a pig is too strong for you" });
  const result = await hunt(runtime, "pig", "porkchop", 1);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.deepEqual(walks(runtime), []);
  assert.equal(hunts(runtime).length, 1);
});

for (const [name, send] of [
  ["a hunt step", (runtime: FakeRuntime) => hunt(runtime, "pig", "porkchop", 1)],
  ["get_items", (runtime: FakeRuntime) => getItems(runtime, "cooked_porkchop", 2)],
] as const) {
  // The pig was gone when the tenth flight ended the hunt: the refusal's code leads, and the stall sentence follows it.
  const stalled = `${REFUSED} [HOSTILE_CONTACT] evade response for zombie#1 at 2,64,0 (2 blocks). [HOSTILE_STALLED] 10 hostile responses (10 evades) from zombie#1`;
  test(`${name} whose hunt stalled among fights walks to no other place, though its pig is not loaded`, async () => {
    const runtime = porkWorld();
    sightingsAt(runtime, [FAR]);
    failTimes(runtime, "collect_mob_drop", 1, { error: stalled });
    const result = await send(runtime);
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.deepEqual([walks(runtime), hunts(runtime).length], [[], 1]);
    assert.match(detailOf(result), /\[HOSTILE_STALLED\]/u);
  });
}

test("four places, none with a pig: three walks and at most four hunts; the detail leads with the last walk, then the refusal", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [{ x: 40, z: 0 }, { x: 60, z: 0 }, { x: 80, z: 0 }, { x: 100, z: 0 }]);
  failTimes(runtime, "collect_mob_drop", 10, { error: REFUSED });
  const result = await hunt(runtime, "pig", "porkchop", 2);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.deepEqual(walks(runtime), [[40, 0], [60, 0], [80, 0]]);
  assert.equal(hunts(runtime).length, 4);
  assert.match(detailOf(result), /^walked to where a pig was last seen, 80 blocks away: none there; \[HUNT_TARGET_NOT_LOADED\]/u, detailOf(result));
});

test("two meats from two animals: the second animal is hunted before any walk, and only the first meat is refused", async () => {
  const runtime = porkWorld();
  runtime.mobDrops = { ...runtime.mobDrops, beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }] };
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  const result = await runStep({ skill: "get_items", items: [{ item: "porkchop", count: 2 }, { item: "beef", count: 2 }] }, context(runtime));
  // The hunts and walks in order, up to the walk home after the cook.
  assert.deepEqual(runtime.submitted.map((call) => call.tool).filter((tool) => tool === "collect_mob_drop" || tool === "navigate").slice(0, 4), ["collect_mob_drop", "collect_mob_drop", "navigate", "collect_mob_drop"]);
  assert.deepEqual(walks(runtime), [[112, 0]]);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.match(detailOf(result), /got 2 beef from cow/u, detailOf(result));
  assert.match(detailOf(result), /got 2 porkchop from pig/u, detailOf(result));
});

for (const [name, setup, failure] of [
  ["a hostile mob is not walked to", (runtime: FakeRuntime) => sightingsAt(runtime, [FAR], { ...PIG, mob: "zombie", hostile: true, drops: [{ item: "porkchop", chance: 1, food: null }] }), REFUSED] as const,
  ["a mob the bot cannot fight is not walked to", (runtime: FakeRuntime) => sightingsAt(runtime, [FAR], { ...PIG, fight: { margin: 1, fightMargin: 4, estimate: "species" } }), REFUSED] as const,
  ["no sighting is no walk", (runtime: FakeRuntime) => sightingsAt(runtime, []), REFUSED] as const,
  ["an outmatched refusal is no walk", (runtime: FakeRuntime) => sightingsAt(runtime, [FAR]), "[HUNT_OUTMATCHED] the pig fights back harder than you"] as const,
  ["a partial refusal is no walk", (runtime: FakeRuntime) => sightingsAt(runtime, [FAR]), REFUSED] as const,
]) {
  test(`a refused hunt of a pig with no walk: ${name}`, async () => {
    const runtime = porkWorld();
    setup(runtime);
    if (name === "a partial refusal is no walk") failTimes(runtime, "collect_mob_drop", 1, { error: failure, status: "partial" });
    else failTimes(runtime, "collect_mob_drop", 1, { error: failure });
    const mob = name === "a hostile mob is not walked to" ? "zombie" : "pig";
    const result = await hunt(runtime, mob, "porkchop", 2);
    assert.deepEqual(walks(runtime), [], JSON.stringify(result));
    assert.doesNotMatch(detailOf(result), /walked to where/u);
  });
}

test("a refused hunt with 4 raw porkchop carried and 5 cooked asked: no walk, the 4 are cooked", async () => {
  const runtime = porkWorld();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "porkchop", count: 4 }] };
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 10, { error: REFUSED });
  const result = await getItems(runtime, "cooked_porkchop", 5);
  assert.deepEqual(walks(runtime), [], JSON.stringify({ result, hunts: hunts(runtime) }));
  assert.equal(carried(runtime, "cooked_porkchop"), 4, JSON.stringify({ result, tools: runtime.submitted.map((call) => call.tool) }));
});

test("a place behind water with no boat is skipped, the next place is walked to", async () => {
  const runtime = porkWorld();
  // The chunks along x 0..112 are mostly water (share 0.9): the first place (A) is across it; the second (B, 120 blocks north) is on land.
  runtime.water = Object.fromEntries(Array.from({ length: 8 }, (_, chunk) => [`${chunk},0`, 0.9]));
  sightingsAt(runtime, [FAR, { x: 0, z: -120 }]);
  failTimes(runtime, "collect_mob_drop", 2, { error: REFUSED });
  await hunt(runtime, "pig", "porkchop", 2);
  assert.deepEqual(walks(runtime), [[0, -120]]);
});

test("a place behind water is walked to when a boat is carried", async () => {
  const runtime = porkWorld();
  runtime.water = Object.fromEntries(Array.from({ length: 8 }, (_, chunk) => [`${chunk},0`, 0.9]));
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "oak_boat", count: 1, families: ["boat"] }] };
  sightingsAt(runtime, [FAR, { x: 0, z: -120 }]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  await hunt(runtime, "pig", "porkchop", 2);
  assert.deepEqual(walks(runtime), [[112, 0]]);
});

test("a walk that fails deep in water ends the walks: no place after it is walked to", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR, { x: 0, z: -120 }]);
  failTimes(runtime, "collect_mob_drop", 5, { error: REFUSED });
  failTimes(runtime, "navigate", 1, { error: "[NAVIGATION_DEEP_WATER] the way crosses deep water", status: "failed" });
  await hunt(runtime, "pig", "porkchop", 2);
  assert.deepEqual(walks(runtime), [[112, 0]]);
});

test("a walk that is too slow is the answer: no place after it is walked to", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR, { x: 0, z: -120 }]);
  failTimes(runtime, "collect_mob_drop", 5, { error: REFUSED });
  failTimes(runtime, "navigate", 1, { error: "[NAVIGATION_SLOW] the walk is too slow to finish", status: "failed" });
  const result = await hunt(runtime, "pig", "porkchop", 2);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /^\[NAVIGATION_SLOW\]/u, detailOf(result));
  assert.deepEqual(walks(runtime), [[112, 0]]);
});

test("a stop during the walk: the step is stopped and no second hunt is sent", async () => {
  const runtime = porkWorld();
  const controller = new AbortController();
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  failTimes(runtime, "navigate", 1, { error: "[NAVIGATION_STOPPED] Pathfinder stopped: cancelled", status: "cancelled", effect: () => controller.abort() });
  const result = await hunt(runtime, "pig", "porkchop", 2, controller.signal);
  assert.equal(result.status, "stopped", JSON.stringify(result));
  assert.equal(hunts(runtime).length, 1);
});

test("a death during the walk: the walk's failure is the answer and no second hunt is sent", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  failTimes(runtime, "navigate", 1, { error: "[HOSTILE_CONTACT] a zombie is near", status: "failed", effect: () => runtime.die("a zombie") });
  const result = await hunt(runtime, "pig", "porkchop", 2);
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /^\[HOSTILE_CONTACT\]/u, detailOf(result));
  assert.equal(hunts(runtime).length, 1);
});

test("a walk to each place that fails on its way: at most one navigate per place, and the refusal stands without the walked clause", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [{ x: 40, z: 0 }, { x: 60, z: 0 }, { x: 80, z: 0 }]);
  failTimes(runtime, "collect_mob_drop", 10, { error: REFUSED });
  failTimes(runtime, "navigate", 10, { error: "[NAVIGATION_STOPPED] Pathfinder stopped: no path", status: "failed" });
  const result = await hunt(runtime, "pig", "porkchop", 2);
  assert.equal(calls(runtime, "navigate").length, 3);
  assert.equal(hunts(runtime).length, 1);
  assert.doesNotMatch(detailOf(result), /walked to where/u, detailOf(result));
});

test("get_items food whose animal source is refused: the gather walks to no kept place (the food loop reads its own sources)", async () => {
  const runtime = porkWorld();
  runtime.snapshot = { ...runtime.snapshot, mobs: [{ name: "pig", kind: "animal", hostile: false, count: 9, distance: 19, position: { x: 19, y: 64, z: 0 } }], rawFood: { allow: "always", hungerAtMost: 6, healthBelow: 10, regenerationHunger: 18 } };
  sightingsAt(runtime, [FAR], { ...PIG, loaded: 4 });
  failTimes(runtime, "collect_mob_drop", 10, { error: REFUSED });
  await runStep({ skill: "get_items", items: [{ item: "food", count: 3 }] }, context(runtime));
  assert.ok(hunts(runtime).length > 0, "a food hunt was sent");
  assert.deepEqual(walks(runtime), []);
});

test("the next action after a failed hunt 112 blocks out: its way back, a go_to, is done", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 2, { error: REFUSED });
  const failed = await hunt(runtime, "pig", "porkchop", 2);
  assert.equal(failed.status, "failed", JSON.stringify(failed));
  assert.deepEqual(walks(runtime), [[112, 0]], "the failed hunt is 112 blocks out");
  const back = await runStep({ skill: "go_to", x: 0, y: 64, z: 0 }, context(runtime));
  assert.equal(back.status, "done", JSON.stringify(back));
  assert.deepEqual(runtime.snapshot.position, { x: 0, y: 64, z: 0 });
});

for (const [name, change] of [
  ["a death", (runtime: FakeRuntime) => runtime.die("a zombie")],
  ["another dimension", (runtime: FakeRuntime) => { runtime.snapshot = { ...runtime.snapshot, dimension: "the_nether" }; }],
] as const) {
  test(`two animals refused, the walk arrives and then ${name} shows: the second animal is not hunted and no walk follows`, async () => {
    const runtime = porkWorld();
    runtime.mobDrops = { ...runtime.mobDrops, beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }] };
    sightingsAt(runtime, [FAR]);
    failTimes(runtime, "collect_mob_drop", 2, { error: REFUSED });
    runtime.succeedNext.navigate = { result: { status: "succeeded" }, effect: () => change(runtime) };
    const result = await runStep({ skill: "get_items", items: [{ item: "porkchop", count: 2 }, { item: "beef", count: 2 }] }, context(runtime));
    assert.equal(result.status, "failed", JSON.stringify(result));
    assert.deepEqual(walks(runtime), [[112, 0]]);
    assert.deepEqual(hunts(runtime), [["pig", "porkchop"], ["cow", "beef"]], JSON.stringify(result));
  });
}

test("a hunt's walk shows its heading while it goes, and its progress line names the walk", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  const headings: unknown[] = [];
  const facts: string[] = [];
  const rationales: string[] = [];
  const submit = runtime.submit.bind(runtime);
  runtime.submit = (async (tool: ForegroundTool, input: Readonly<Record<string, unknown>>, rationale?: string) => {
    if (tool === "navigate") rationales.push(String(rationale));
    return submit(tool, input);
  }) as typeof runtime.submit;
  const result = await runStep({ skill: "hunt", mob: "pig", drop: "porkchop", count: 2 }, { ...context(runtime), heading: (target) => { headings.push(target); }, progress: (fact) => { facts.push(fact); } });
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(headings, [{ x: 112, z: 0 }, null]);
  assert.ok(facts.some((fact) => /^walking 112 blocks east to where a pig was last seen, for /u.test(fact)), JSON.stringify(facts));
  assert.match(rationales[0] ?? "", /^Walk to where I last saw a pig, 112 blocks east, for .+\.$/u);
});

test("a part-done hunt whose walk is stopped during the read of the alternatives stays done, partly", async () => {
  const runtime = porkWorld();
  const controller = new AbortController();
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  // The walk arrives; the hunt there gives part and is refused, and the stop comes with that refusal.
  runtime.succeedNext.navigate = { result: { status: "succeeded" }, effect: () => { runtime.failNext.collect_mob_drop = { error: REFUSED, status: "partial", effect: () => controller.abort() }; } };
  const result = await hunt(runtime, "pig", "porkchop", 2, controller.signal);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(result.partly, true, JSON.stringify(result));
});

test("two drops of one mob with no place to walk to: the refusal's text is given once, not once per item", async () => {
  const runtime = porkWorld();
  runtime.mobDrops = { ...runtime.mobDrops, beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }], leather: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }] };
  failTimes(runtime, "collect_mob_drop", 1, { error: "[HUNT_TARGET_NOT_LOADED] no cow is loaded within reach" });
  const result = await runStep({ skill: "get_items", items: [{ item: "beef", count: 2 }, { item: "leather", count: 1 }] }, context(runtime));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.equal(detailOf(result).match(/\[HUNT_TARGET_NOT_LOADED\]/gu)?.length, 1, detailOf(result));
});

test("a held mob's item that no walk may answer is refused with its assessed text, not the raw refusal", async () => {
  const runtime = porkWorld();
  runtime.mobDrops = { ...runtime.mobDrops, beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }], leather: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }] };
  runtime.smelting = { ...runtime.smelting, cooked_beef: ["beef"] };
  // One raw beef is carried, so the cook needs one more: its hunt is not walked to (a carried smelt input).
  runtime.snapshot = { ...runtime.snapshot, inventory: [...runtime.snapshot.inventory, { name: "beef", count: 1 }] };
  failTimes(runtime, "collect_mob_drop", 2, { error: "[HUNT_TARGET_NOT_LOADED] no cow is loaded within reach" });
  const result = await runStep({ skill: "get_items", items: [{ item: "leather", count: 1 }, { item: "cooked_beef", count: 2 }] }, context(runtime));
  assert.match(detailOf(result), /hunted cow for beef/u, detailOf(result));
  // Red mutant: the two items each assessed for themselves (the refusal given twice, with two drop names).
  assert.equal(detailOf(result).match(/\[HUNT_TARGET_NOT_LOADED\]/gu)?.length, 1, detailOf(result));
});

/** Pig for porkchop and cow for beef: an order for two animals. */
function twoAnimals(): FakeRuntime {
  const runtime = porkWorld();
  runtime.mobDrops = { ...runtime.mobDrops, beef: [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }] };
  return runtime;
}

/** {@link sightingsAt} for several mobs, each with its own places. */
function herdsAt(runtime: FakeRuntime, herds: Readonly<Record<string, readonly { readonly x: number; readonly z: number }[]>>): void {
  const reads = Object.entries(herds).map(([mob, places]) => {
    sightingsAt(runtime, places, { ...PIG, mob });
    return runtime.mobWhereabouts;
  });
  runtime.mobWhereabouts = async (mobs) => Object.assign({}, ...await Promise.all(reads.map((read) => read(mobs))));
}

const porkAndBeef = (runtime: FakeRuntime, signal?: AbortSignal) => runStep({ skill: "get_items", items: [{ item: "porkchop", count: 2 }, { item: "beef", count: 2 }] }, context(runtime, signal));
/** The hunts and the walks away from the origin, in the order sent. */
const sent = (runtime: FakeRuntime) => runtime.submitted.flatMap(({ tool, input }) => tool === "collect_mob_drop" ? [`hunt ${String(input.drop_name)}`]
  : tool === "navigate" && (input.x !== 0 || input.z !== 0) ? [`walk ${String(input.x)},${String(input.z)}`] : []);

test("the second animal is hunted from the start, before the walk for the first: only the first meat is refused", async () => {
  const runtime = twoAnimals();
  herdsAt(runtime, { pig: [FAR] });
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  // Once the bot has left its start every hunt is refused: a walk before the cow's hunt would lose the beef too.
  runtime.succeedNext.navigate = { result: { status: "succeeded" }, effect: () => failTimes(runtime, "collect_mob_drop", 10, { error: REFUSED }) };
  const result = await porkAndBeef(runtime);
  assert.deepEqual(sent(runtime).slice(0, 4), ["hunt porkchop", "hunt beef", "walk 112,0", "hunt porkchop"]);
  assert.match(detailOf(result), /hunted 2 beef from cow/u, detailOf(result));
  assert.match(detailOf(result), /still missing 2 porkchop: /u, detailOf(result));
  assert.doesNotMatch(detailOf(result), /hunted cow for beef/u, detailOf(result));
});

test("a second held animal is first hunted from where the first walk left the bot, and needs no walk when it is there", async () => {
  const runtime = twoAnimals();
  herdsAt(runtime, { pig: [FAR], cow: [] });
  failTimes(runtime, "collect_mob_drop", 2, { error: REFUSED });
  const result = await porkAndBeef(runtime);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(sent(runtime), ["hunt porkchop", "hunt beef", "walk 112,0", "hunt porkchop", "hunt beef"]);
});

test("the walked distance of a second animal is from where the step stood before its first walk", async () => {
  const runtime = twoAnimals();
  herdsAt(runtime, { pig: [FAR], cow: [{ x: 112, z: 80 }] });
  failTimes(runtime, "collect_mob_drop", 2, { error: REFUSED });
  // The hunt at the pig's place gets the porkchop; the cow is refused there and again at its own place, 80 blocks on.
  runtime.succeedEffects.navigate = () => { runtime.succeedEffects.collect_mob_drop = () => { failTimes(runtime, "collect_mob_drop", 10, { error: REFUSED }); }; };
  const result = await porkAndBeef(runtime);
  // hypot(112, 80) from the start, not 80 from the pig's place.
  assert.match(detailOf(result), /walked to where a cow was last seen, 138 blocks away: none there/u, detailOf(result));
});

test("three places a step for all animals together: the second animal gets what the first left of the three", async () => {
  const runtime = twoAnimals();
  herdsAt(runtime, { pig: [{ x: 40, z: 0 }, { x: 60, z: 0 }], cow: [{ x: 80, z: 0 }, { x: 100, z: 0 }] });
  failTimes(runtime, "collect_mob_drop", 10, { error: REFUSED });
  await porkAndBeef(runtime);
  assert.equal(walks(runtime).length, 3, JSON.stringify(sent(runtime)));
});

test("three places a step over the rounds of one get_items: a second round walks only the places left", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [{ x: 40, z: 0 }, { x: 60, z: 0 }, { x: 80, z: 0 }, { x: 100, z: 0 }]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  // The hunt at the first place answers done and gives nothing, so a second round hunts again, and is refused from then on.
  runtime.succeedNext.navigate = { result: { status: "succeeded" }, effect: () => {
    runtime.succeedNext.collect_mob_drop = { result: { status: "succeeded" }, effect: () => failTimes(runtime, "collect_mob_drop", 10, { error: REFUSED }) };
  } };
  await getItems(runtime, "porkchop", 2);
  assert.equal(walks(runtime).length, 3, JSON.stringify(sent(runtime)));
});

test("another dimension during a hunt that succeeds at a walked place: the next animal is neither hunted nor walked to", async () => {
  const runtime = twoAnimals();
  herdsAt(runtime, { pig: [FAR], cow: [{ x: 0, z: -120 }] });
  failTimes(runtime, "collect_mob_drop", 2, { error: REFUSED });
  runtime.succeedEffects.collect_mob_drop = () => { runtime.snapshot = { ...runtime.snapshot, dimension: "the_nether" }; };
  await porkAndBeef(runtime);
  assert.deepEqual(sent(runtime), ["hunt porkchop", "hunt beef", "walk 112,0", "hunt porkchop"]);
});

test("two drops of one walked animal that was not there: the refusal and the walk are told once", async () => {
  const runtime = porkWorld();
  const cow = [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }];
  runtime.mobDrops = { ...runtime.mobDrops, beef: cow, leather: cow };
  herdsAt(runtime, { cow: [FAR] });
  failTimes(runtime, "collect_mob_drop", 10, { error: "[HUNT_TARGET_NOT_LOADED] no cow is loaded within reach" });
  const result = await runStep({ skill: "get_items", items: [{ item: "beef", count: 2 }, { item: "leather", count: 1 }] }, context(runtime));
  assert.equal(detailOf(result).match(/\[HUNT_TARGET_NOT_LOADED\]/gu)?.length, 1, detailOf(result));
  assert.equal(detailOf(result).match(/walked to where/gu)?.length, 1, detailOf(result));
});

test("a stop while the second held item of a mob reads its places is stopped", async () => {
  const runtime = porkWorld();
  const cow = [{ mob: "cow", chance: 1, hostile: false, loaded: 2 }];
  runtime.mobDrops = { ...runtime.mobDrops, beef: cow, leather: cow };
  const controller = new AbortController();
  herdsAt(runtime, { cow: [] });
  const read = runtime.mobWhereabouts;
  let reads = 0;
  runtime.mobWhereabouts = async (mobs) => {
    if (++reads === 2) controller.abort();
    return read(mobs);
  };
  failTimes(runtime, "collect_mob_drop", 1, { error: "[HUNT_TARGET_NOT_LOADED] no cow is loaded within reach" });
  const result = await runStep({ skill: "get_items", items: [{ item: "beef", count: 2 }, { item: "leather", count: 1 }] }, context(runtime, controller.signal));
  assert.equal(result.status, "stopped", JSON.stringify(result));
});

test("a restock of what a craft used up sends no walk: the refusal stands", async () => {
  const runtime = porkWorld();
  runtime.mobDrops = { rabbit_hide: [{ mob: "rabbit", chance: 1, hostile: false, loaded: 2 }] };
  runtime.recipes = { item_frame: { makes: 1, needs: [{ item: "stick", count: 8 }, { item: "leather", count: 1 }] }, leather: { makes: 1, needs: [{ item: "rabbit_hide", count: 4 }] } };
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "leather", count: 1 }, { name: "stick", count: 8 }, { name: "crafting_table", count: 1 }] };
  herdsAt(runtime, { rabbit: [FAR] });
  failTimes(runtime, "collect_mob_drop", 10, { error: "[HUNT_TARGET_NOT_LOADED] no rabbit is loaded within reach" });
  const result = await runStep({ skill: "get_items", items: [{ item: "item_frame", count: 1 }] }, context(runtime));
  // The leather is kept (made), so it is restocked before the frame uses it: from the rabbits near only.
  assert.deepEqual(hunts(runtime), [["rabbit", "rabbit_hide"]], JSON.stringify(result));
  assert.deepEqual(walks(runtime), [], JSON.stringify(result));
});

test("a batch hunt refused as not loaded after it got part is not walked on from", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED, status: "partial" });
  const result = await getItems(runtime, "porkchop", 2);
  assert.deepEqual(walks(runtime), [], JSON.stringify(result));
});

test("a failed walked hunt tells where it started, as the go_to that walks back", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 2, { error: REFUSED });
  const result = await hunt(runtime, "pig", "porkchop", 2);
  assert.match(detailOf(result), /; you are 112 blocks east from where this walk started: \{"skill":"go_to","x":0,"y":64,"z":0\} walks back$/u, detailOf(result));
});

test("a walked hunt that gets its meat keeps what the action says came after it", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [FAR]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  runtime.succeedNext.navigate = { result: { status: "succeeded" }, effect: () => { runtime.succeedNext.collect_mob_drop = { result: { status: "succeeded", afterGoal: "a creeper came near" } }; } };
  const result = await hunt(runtime, "pig", "porkchop", 2);
  assert.deepEqual(result, { status: "done", detail: "got 2 porkchop from pig; after it: a creeper came near" });
});

for (const error of ["[FIRE] you are on fire", "ACTION_BUSY: a survival reflex holds the body"]) {
  test(`a walk that fails with "${error}" is the answer: no second walk, and the same scope walks that place again`, async () => {
    const runtime = porkWorld();
    sightingsAt(runtime, [FAR, { x: 0, z: -120 }]);
    const walked: number[] = [];
    const scope = newHuntScope();
    const walk = { runtime, signal: new AbortController().signal, walk: async (place: { readonly x: number }) => { walked.push(place.x); return { status: "failed" as const, detail: error }; } };
    const input = { mob: "pig", drop: "porkchop", purpose: "food", scope, refusal: { status: "failed" as const, detail: REFUSED } };
    const first = await huntFarther(walk, input, () => assert.fail("no hunt: the walk did not arrive"));
    assert.deepEqual(first.result, { status: "failed", detail: error });
    assert.equal(first.walked, "");
    await huntFarther(walk, input, () => assert.fail("no hunt"));
    assert.deepEqual(walked, [112, 112]);
  });
}

test("a walk with no way to each place, relaxed when the house's blocks are in the way: at most two navigates a place", async () => {
  const runtime = porkWorld();
  // An unfinished house whose stand blocks (dirt, carried) the walks keep as scaffold: the relaxed walk gives them up.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_planks", count: 49 }, { name: "dirt", count: 5 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt", "cobblestone"] } };
  sightingsAt(runtime, [{ x: 40, z: 0 }, { x: 60, z: 0 }, { x: 80, z: 0 }]);
  failTimes(runtime, "collect_mob_drop", 10, { error: REFUSED });
  failTimes(runtime, "navigate", 10, { error: "[NAVIGATION_STOPPED] Pathfinder stopped: no path", status: "failed" });
  const result = await runStep({ skill: "hunt", mob: "pig", drop: "porkchop", count: 2 }, houseContext(runtime));
  assert.deepEqual(walks(runtime), [[40, 0], [40, 0], [60, 0], [60, 0], [80, 0], [80, 0]], JSON.stringify(result));
  assert.doesNotMatch(detailOf(result), /walked to where/u, detailOf(result));
});

const UNFINISHED_HOUSE = { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" as const }, part: 2, prepared: true, materials: { roof: "oak_planks" } };
const houseContext = (runtime: FakeRuntime, building: SkillContext["building"] = { unfinished: UNFINISHED_HOUSE }): SkillContext => ({ ...context(runtime), style: "medieval", building, templates: TEMPLATES_WITH_HIGH_ROOF });

test("the house's scaffold is read once a walk is to be sent, and not for a refusal with no walk", async () => {
  for (const [places, expected] of [[[], 0], [[FAR, { x: 150, z: 0 }], 1]] as const) {
    const runtime = porkWorld();
    sightingsAt(runtime, places);
    failTimes(runtime, "collect_mob_drop", 10, { error: REFUSED });
    let reads = 0;
    await runStep({ skill: "hunt", mob: "pig", drop: "porkchop", count: 2 }, houseContext(runtime, { get unfinished() { reads += 1; return null; } }));
    assert.equal(reads, expected, JSON.stringify(sent(runtime)));
  }
});

for (const [name, fail] of [
  ["a stop during the walk", (runtime: FakeRuntime, stop: AbortController) => failTimes(runtime, "navigate", 1, { error: "[NAVIGATION_STOPPED] Pathfinder stopped: cancelled", status: "cancelled", effect: () => stop.abort() })] as const,
  // A failure about the way, so that only the death check keeps the second place unwalked.
  ["a death during the walk", (runtime: FakeRuntime) => failTimes(runtime, "navigate", 1, { error: "[NAVIGATION_STOPPED] Pathfinder stopped: no path", effect: () => runtime.die("a zombie", { cancelRunning: false }) })] as const,
  ["another dimension during the walk", (runtime: FakeRuntime) => failTimes(runtime, "navigate", 1, { error: "[NAVIGATION_STOPPED] Pathfinder stopped: no path", effect: () => { runtime.snapshot = { ...runtime.snapshot, dimension: "the_nether" }; } })] as const,
]) {
  test(`the next action after ${name}: a go_to is done`, async () => {
    const runtime = porkWorld();
    sightingsAt(runtime, [FAR, { x: 0, z: -120 }]);
    const stop = new AbortController();
    failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
    fail(runtime, stop);
    const headings: unknown[] = [];
    await runStep({ skill: "hunt", mob: "pig", drop: "porkchop", count: 2 }, { ...context(runtime, stop.signal), heading: (target) => { headings.push(target); } });
    assert.deepEqual(walks(runtime), [[112, 0]]);
    // The way shown to the no-gain watch is cleared, whatever ended the walk.
    assert.equal(headings.at(-1), null);
    const next = await runStep({ skill: "go_to", x: 5, y: 64, z: 5 }, context(runtime));
    assert.equal(next.status, "done", JSON.stringify(next));
  });
}

// A kept place in a cave (`caveDepth`) is never walked to by the code (plan 2026-12-28-fix-repeated-holds Task 4, spec D2): the
// surface place is walked to instead, however far; with only a cave place the refusal in hand is the answer.
test("a refused hunt walks to the surface place 90 away, not the cave place 40 away", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [{ x: 40, z: 0, caveDepth: 20 }, { x: 90, z: 0 }]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  const result = await hunt(runtime, "pig", "cooked_porkchop", 2);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(walks(runtime), [[90, 0]]);
});

test("a refused hunt with only a cave place kept walks nowhere and answers the refusal in hand", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [{ x: 40, z: 0, caveDepth: 20 }]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  const result = await hunt(runtime, "pig", "cooked_porkchop", 2);
  assert.deepEqual(walks(runtime), [], JSON.stringify(result));
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(detailOf(result), /HUNT_TARGET_NOT_LOADED/u);
  assert.deepEqual(hunts(runtime), [["pig", "porkchop"]]);
});

test("places without a cave reading keep today's order: the nearest one is walked to", async () => {
  const runtime = porkWorld();
  sightingsAt(runtime, [{ x: 90, z: 0 }, { x: 40, z: 0 }]);
  failTimes(runtime, "collect_mob_drop", 1, { error: REFUSED });
  const result = await hunt(runtime, "pig", "cooked_porkchop", 2);
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.deepEqual(walks(runtime), [[40, 0]]);
});
