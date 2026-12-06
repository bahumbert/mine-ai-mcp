// Source exhaustion needs complete current-search evidence, never a safety stop or opaque history.
import assert from "node:assert/strict";
import test from "node:test";
import { botDataQueryResultSchema } from "#src/actions/query-bot-data/contract.ts";
import { McpBotRuntime, type SeenBlock } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { COLLECT_REFUSAL_SHAPES, collectRefusal, contextFor, type CollectRefusalShape } from "../skills/skill-fixtures.test.ts";
import { collectAll, isSourceMiss, knownPlaces, noneUsableNear, notNear } from "./fetch-farther.ts";
import type { GatherContext, GatherResult } from "./gather-materials.ts";
import { newKnowledge } from "./how-to-get.ts";
import { HostileInterruptions } from "./hostile-interruptions.ts";

const MISS = "[NO_TARGET_IN_RANGE] none near";
const place = (x: number): SeenBlock => ({ dimension: "overworld", x, z: 8 });

/** Use the existing runtime/body fixtures with only gathering's required interruption history. */
function gathering(runtime: FakeRuntime, signal = new AbortController().signal): GatherContext {
  return { ...contextFor(runtime), signal, hostileInterruptions: new HostileInterruptions(() => 0) };
}

/** Collect through the actual near/far dispatch, retaining its structured failed result. */
async function fetch(runtime: FakeRuntime, block = "oak_log", signal?: AbortSignal) {
  return collectAll(gathering(runtime, signal), [[block, 1]], "a recipe", newKnowledge());
}

/** Explicit finite query fixtures; transport metadata is tested through McpBotRuntime below. */
function missingRuntime(count = 0): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.failures.collect_block = MISS;
  runtime.alsoSeen = { oak_log: Array.from({ length: count }, (_, index) => place(300 + index * 160)) };
  return runtime;
}

test("complete source misses require every candidate", async () => {
  for (const count of [0, 1, 5, 6, 100]) {
    for (const code of ["NO_TARGET_IN_RANGE", "NO_LOADED_MATCHING_TARGETS", "NO_REACHABLE_MATCHING_TARGETS"]) {
      const runtime = missingRuntime(count);
      runtime.failures.collect_block = `[${code}] none usable`;
      const result = await fetch(runtime);
      assert.equal(result.status, "failed");
      if (result.status !== "failed") continue;
      assert.equal(result.sourceExhausted, count <= 5 ? "oak_log" : undefined, `${code}: ${count} candidates`);
      assert.equal(runtime.submitted.filter(({ tool }) => tool === "navigate").length, Math.min(count, 5));
    }
  }
});

test("unsafe near misses cannot grant exhaustion even with empty complete reads", async () => {
  for (const detail of ["[TARGETS_UNDER_WATER] never mines under water", "[TOOL_TIER_LOST] tool broke", "[HOSTILE_CONTACT] evade", "[BOT_DIED] died", "[OTHER] failed"]) {
    const runtime = missingRuntime();
    runtime.failures.collect_block = detail;
    const result = await fetch(runtime);
    assert.equal(result.status, "failed");
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, detail);
  }
});

const toolShapes = (Object.keys(COLLECT_REFUSAL_SHAPES) as CollectRefusalShape[]).filter((shape) => COLLECT_REFUSAL_SHAPES[shape].tool);
const noToolShapes = (Object.keys(COLLECT_REFUSAL_SHAPES) as CollectRefusalShape[]).filter((shape) => !COLLECT_REFUSAL_SHAPES[shape].tool);

/** A failed step as `act` returns it: the refusal text, and the flag only when the receipt says so. */
const stepOf = (detail: string, toolRefused = false): Extract<GatherResult, { status: "failed" }> => ({ status: "failed", detail, ...(toolRefused && { toolRefused: true as const }) });

test("a refusal for want of a tool is read from the receipt flag, never from the words (R5b)", () => {
  const WORDS = "walled in by stone, which no carried tool can harvest (needs a pickaxe)";
  // [code, flag, text, noneUsableNear, isSourceMiss]
  const table: readonly (readonly [string, boolean, string, boolean, boolean])[] = [
    ["NO_REACHABLE_MATCHING_TARGETS", true, "every block is walled in", false, false],
    ["NO_REACHABLE_MATCHING_TARGETS", false, WORDS, true, true],
    ["NO_TARGET_IN_RANGE", false, "none near", true, true],
    ["NO_TARGET_IN_RANGE", true, "none near", true, false],
    ["NO_LOADED_MATCHING_TARGETS", false, "none loaded", true, true],
    ["NO_LOADED_MATCHING_TARGETS", true, "none loaded", true, false],
    ["TARGETS_UNDER_WATER", false, "never mines under water", true, false],
    ["TARGETS_UNDER_WATER", true, "never mines under water", false, false],
    ["TOOL_TIER_LOST", false, "tool broke", false, false],
  ];
  for (const [code, flag, text, near, miss] of table) {
    const step = stepOf(`[${code}] ${text}`, flag);
    assert.equal(noneUsableNear(step), near, `noneUsableNear ${code} flag=${flag} ${text}`);
    assert.equal(isSourceMiss(step), miss, `isSourceMiss ${code} flag=${flag} ${text}`);
  }
});

test("a failed step with no code in its text is no near miss and no source miss", () => {
  const step = stepOf("collect_block failed");
  assert.equal(noneUsableNear(step), false);
  assert.equal(isSourceMiss(step), false);
});

test("notNear passes every collect failure that is not a near miss on unchanged, a tool refusal included", async () => {
  const refusal = collectRefusal("all sealed, tool").error;
  for (const detail of [refusal, "[NO_REACHABLE_MATCHING_TARGETS] walled in", "[TARGETS_UNDER_WATER] never mines under water", "[OTHER] failed", "collect_block failed"]) {
    assert.equal(await notNear(gathering(new FakeRuntime()), "oak_log", detail), detail);
  }
});

test("a collect refused for want of a tool walks to no far place and proves no exhaustion; a refusal with no tool is an ordinary miss", async () => {
  for (const shape of toolShapes) {
    const runtime = missingRuntime(2);
    runtime.failNext.collect_block = collectRefusal(shape);
    const result = await fetch(runtime);
    assert.equal(result.status, "failed", shape);
    assert.equal(result.status === "failed" ? result.toolRefused : undefined, true, shape);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, shape);
    assert.equal(runtime.submitted.filter(({ tool }) => tool === "navigate").length, 0, shape);
  }
  for (const shape of noToolShapes) {
    const runtime = missingRuntime(2);
    runtime.failNext.collect_block = collectRefusal(shape);
    await fetch(runtime);
    assert.ok(runtime.submitted.filter(({ tool }) => tool === "navigate").length > 0, `${shape}: a miss with no tool refusal goes to the known places`);
  }
});

test("wet, across-water and failed far actions remain unresolved even before later misses", async () => {
  for (const kind of ["wet", "water", "underwater", "tool", "other", "navigate", "slow", "deep", "death", "dimension", "abort"] as const) {
    const runtime = missingRuntime(2);
    const controller = new AbortController();
    if (kind === "wet") runtime.alsoSeen = { oak_log: [{ ...place(300), waterShare: 0.9 }, place(460)] };
    if (kind === "water") runtime.waterAlong = async (_from, to) => to.x === 300 ? { chunks: 1, share: 1 } : null;
    if (["underwater", "tool", "other"].includes(kind)) {
      const next = kind === "underwater" ? { error: "[TARGETS_UNDER_WATER] never mines under water" } : kind === "tool" ? collectRefusal("all sealed, tool") : { error: "[OTHER] failed" };
      runtime.failNext.collect_block = { error: MISS, effect: () => { runtime.failNext.collect_block = next; } };
    }
    if (["navigate", "slow", "deep"].includes(kind)) runtime.failNext.navigate = { error: kind === "slow" ? "[NAVIGATION_SLOW] slow" : kind === "deep" ? "[NAVIGATION_DEEP_WATER] deep" : "[NO_PATH] blocked" };
    if (["death", "dimension", "abort"].includes(kind)) runtime.failNext.collect_block = { error: MISS, effect: () => {
      runtime.failNext.collect_block = { error: MISS, effect: () => {
        if (kind === "abort") controller.abort();
        else runtime.snapshot = { ...runtime.snapshot, ...(kind === "death" ? { health: 0 } : { dimension: "the_nether" }) };
      } };
    } };
    const result = await fetch(runtime, "oak_log", controller.signal);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, kind);
    assert.notEqual(result.status, "done", kind);
  }
});

test("source and protected read errors or missing completeness never prove absence", async () => {
  for (const kind of ["source", "protected"] as const) for (const failure of ["throw", "incomplete", "missing"] as const) {
    const runtime = missingRuntime();
    const read = async () => {
      if (failure === "throw") throw new Error("read unavailable");
      return failure === "missing" ? { values: [] } : { values: [], complete: false };
    };
    // Missing metadata deliberately models an older adapter; never count it as true.
    if (kind === "source") runtime.readSeenPlaces = read as typeof runtime.readSeenPlaces;
    else runtime.readProtectedRegions = read as typeof runtime.readProtectedRegions;
    const result = await fetch(runtime);
    assert.equal(result.status, "failed");
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, `${kind}: ${failure}`);
  }
});

/** Feed actual action-shaped pages through the adapter, keeping the shared foreground fixture. */
function queryPages(runtime: FakeRuntime, count: number, truncated: boolean, source: boolean): void {
  const adapter = McpBotRuntime.over({ close: async () => {}, callTool: async ({ arguments: input }) => {
    const protectedRead = String(input?.sql).includes("protected_regions");
    const columns = protectedRead ? ["id", "label", "owner", "min_x", "min_y", "min_z", "max_x", "max_y", "max_z"] : ["x", "z", "water"];
    const rows = protectedRead
      ? (source ? runtime.areas.map((area) => [area.regionId, area.label, area.owner, area.min.x, area.min.y, area.min.z, area.max.x, area.max.y, area.max.z]) : Array.from({ length: count }, (_, index) => [index, "home", "Alex", -100, 0, -100, -90, 80, -90]))
      : (source ? Array.from({ length: count }, (_, index) => [300 + index * 160, 8, 0]) : [[300, 8, 0]]);
    const query = botDataQueryResultSchema.parse({ columns, rows, returnedRows: rows.length, truncated: protectedRead !== source && truncated });
    return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query } } } } };
  } });
  runtime.readSeenPlaces = (block, from, beyond, limit, dimension) => adapter.readSeenPlaces(block, from, beyond, limit, dimension ?? "overworld");
  runtime.readProtectedRegions = () => adapter.readProtectedRegions();
}

test("transport truncation denies exhaustion before protected filtering or trying candidates", async () => {
  for (const source of [true, false]) for (const count of [0, 1, 100]) for (const truncated of [true, false]) for (const protectedFilter of (source ? [true, false] : [false])) {
    const runtime = missingRuntime();
    // Source filtering can make a full/truncated page empty; it cannot change the page's evidence.
    if (protectedFilter) runtime.areas = [{ regionId: 1, label: "home", owner: "Alex", min: { x: 290, y: 0, z: 0 }, max: { x: 20_000, y: 80, z: 16 } }];
    queryPages(runtime, count, truncated, source);
    const result = await fetch(runtime);
    const exhausted = !truncated && (!source || protectedFilter || count <= 5);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, exhausted ? "oak_log" : undefined, `${source ? "source" : "protected"}: ${count}, truncated=${truncated}, protected=${protectedFilter}`);
  }
});

test("SQL-capped fake pages remain incomplete even when filtering leaves fewer than five", async () => {
  for (const count of [255, 256]) for (const remaining of [0, 1]) {
    const runtime = missingRuntime(count);
    runtime.areas = [{ regionId: 1, label: "home", owner: "Alex", min: { x: remaining === 0 ? 0 : 320, y: 0, z: 0 }, max: { x: 100_000, y: 80, z: 16 } }];
    const result = await fetch(runtime);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, count === 255 ? "oak_log" : undefined);
  }
});

test("opaque tried history never becomes current source-miss evidence", async () => {
  for (const history of ["other block", "navigation", "underwater", "other dimension", "same block"] as const) {
    const runtime = missingRuntime(1);
    const block = history === "other block" ? "spruce_log" : "oak_log";
    runtime.alsoSeen = { ...runtime.alsoSeen, [block]: [place(300)] };
    if (history === "other dimension") {
      runtime.snapshot = { ...runtime.snapshot, dimension: "the_nether" };
      runtime.alsoSeen = { oak_log: [{ ...place(300), dimension: "the_nether" }] };
    }
    if (history === "navigation") runtime.failures.navigate = "[NO_PATH] blocked";
    if (history === "underwater") runtime.failures.collect_block = "[TARGETS_UNDER_WATER] never mines under water";
    await fetch(runtime, block);
    delete runtime.failures.navigate;
    runtime.failures.collect_block = MISS;
    runtime.snapshot = { ...runtime.snapshot, dimension: "overworld" };
    runtime.alsoSeen = { oak_log: [place(300)] };
    assert.deepEqual(await knownPlaces(runtime, "oak_log", runtime.snapshot.position), [], history);
    const result = await fetch(runtime);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, history);
  }
});

test("tried exclusions are checked even when the candidate also lies in protected land", async () => {
  for (const count of [1, 256]) {
    const runtime = missingRuntime(1);
    await fetch(runtime);
    runtime.alsoSeen = { oak_log: Array.from({ length: count }, (_, index) => place(300 + index * 160)) };
    runtime.areas = [{ regionId: 1, label: "home", owner: "Alex", min: { x: 0, y: 0, z: 0 }, max: { x: 100_000, y: 80, z: 16 } }];
    const result = await fetch(runtime);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, `${count} raw candidates`);
  }
});

test("transport truncation stays incomplete when tried history leaves fewer than five", async () => {
  for (const count of [1, 100]) {
    const runtime = missingRuntime(1);
    await fetch(runtime);
    // Hide every other candidate with complete protected knowledge; the tried first candidate remains opaque.
    runtime.areas = [{ regionId: 1, label: "home", owner: "Alex", min: { x: 320, y: 0, z: 0 }, max: { x: 100_000, y: 80, z: 16 } }];
    queryPages(runtime, count, true, true);
    const result = await fetch(runtime);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined);
  }
});

test("abort or dimension change during empty evidence reads denies exhaustion", async () => {
  for (const kind of ["abort", "dimension", "death"]) {
    const runtime = missingRuntime();
    const controller = new AbortController();
    runtime.readProtectedRegions = async () => {
      if (kind === "abort") controller.abort();
      else runtime.snapshot = { ...runtime.snapshot, ...(kind === "death" ? { health: 0 } : { dimension: "the_nether" }) };
      return { values: [], complete: true };
    };
    const result = await fetch(runtime, "oak_log", controller.signal);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, kind);
  }
});

test("an observed death cannot become exhaustion after a later respawn", async () => {
  for (const stage of ["near", "far"] as const) {
    const runtime = missingRuntime(2);
    const revive = () => { runtime.snapshot = { ...runtime.snapshot, health: 20 }; };
    if (stage === "near") {
      runtime.snapshot = { ...runtime.snapshot, health: 0 };
      runtime.readProtectedRegions = async () => { revive(); return { values: [], complete: true }; };
    } else runtime.failNext.collect_block = { error: MISS, effect: () => {
      runtime.failNext.collect_block = { error: MISS, effect: () => {
        runtime.snapshot = { ...runtime.snapshot, health: 0 };
        runtime.failNext.collect_block = { error: MISS, effect: revive };
      } };
    } };
    const result = await fetch(runtime);
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, undefined, stage);
  }
});

test("new durable death evidence denies exhaustion after healthy respawn, old or omitted evidence does not", async () => {
  for (const stage of ["empty", "far"] as const) for (const death of ["new", "same", "null", "omitted"] as const) {
    const runtime = missingRuntime(stage === "empty" ? 0 : 2);
    runtime.snapshot = { ...runtime.snapshot, lastDeath: death === "omitted" ? undefined : null };
    if (death === "same") runtime.die(null, { cancelRunning: false });
    const reportDeath = () => {
      if (death !== "new") return;
      runtime.die(null, { cancelRunning: false });
      // A later legacy snapshot cannot undo a death already observed in this search.
      if (stage === "far") runtime.failNext.collect_block = { error: MISS, effect: () => { runtime.snapshot = { ...runtime.snapshot, lastDeath: undefined }; } };
    };
    if (stage === "empty") runtime.readProtectedRegions = async () => { reportDeath(); return { values: [], complete: true }; };
    else runtime.failNext.collect_block = { error: MISS, effect: () => {
      runtime.failNext.collect_block = { error: MISS, effect: reportDeath };
    } };
    const result = await fetch(runtime);
    assert.equal(runtime.snapshot.health, 20, "the death can be reported after respawn");
    assert.equal(result.status === "failed" ? result.sourceExhausted : undefined, death === "new" ? undefined : "oak_log", `${stage}: ${death}`);
  }
});
