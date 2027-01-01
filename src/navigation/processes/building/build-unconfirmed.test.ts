// A build whose digs the server does not confirm ends after a few in a row, and says why (cj1c 2026-12-29).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { buildStructure, productionPhysics } from "../../../actions/build-structure/build-structure.js";
import { parseBuildStructureRequest, type BuildStructureResult } from "../../../actions/build-structure/contract.js";
import { createFakeBot, createFakeClock } from "../../../test-support/fake-bot/index.js";
import { installNativeDigClock } from "../../mineflayer/native-dig-clock.js";
import { createNavigationRuntime } from "../../runtime.js";
import { build, type BuildCell, type BuildRequest, type BuildResult } from "./build-process.js";

const UNCONFIRMED = "[DIG_NOT_CONFIRMED] The server did not confirm removal after the dig. Inspect the target before retrying.";

/** How the nth dig asked is refused, else null: it is dug. */
type Answers = (nth: number) => string | null;

/** `count` dirt cells at head height, all in reach of the bot standing in the middle of them. */
function cellsAround(count: number): Vec3[] {
  const cells: Vec3[] = [];
  for (const x of [2, -2, 1, -1, 0]) for (const z of [2, -2, 1, -1, 0]) {
    if (Math.abs(x) + Math.abs(z) >= 2) cells.push(new Vec3(x, 65, z));
  }
  return cells.slice(0, count);
}

/** A build, or the action over it, that digs `digs` clear. */
async function scene(digs: readonly Vec3[], options: { readonly rate?: number; readonly lagMs?: number } = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const timers = clock.install();
  const cells = Object.fromEntries(digs.map(({ x, y, z }) => [`${x},${y},${z}`, "dirt"]));
  const { bot } = createFakeBot({ clock, cells, position: new Vec3(0.5, 64, 0.5), server: { ticksPerSecond: options.rate ?? 20 }, ...(options.lagMs && { lagMs: options.lagMs }) });
  installNativeDigClock(bot);
  await clock.advance(1_000);
  const navigation = createNavigationRuntime(bot);
  const buildCells: BuildCell[] = digs.map((position) => ({ position, blockName: "air" }));
  const request = parseBuildStructureRequest({ blocks: digs.map(({ x, y, z }) => ({ x, y, z, block_name: "air" })), remove_wrong_blocks: true });
  const asked: string[] = [];
  const physicsFor = (answers: Answers): Omit<BuildRequest, "cells" | "removeWrongBlocks"> => {
    const physics = productionPhysics(bot, navigation, request);
    const breakInPlace: typeof physics.breakInPlace = (dig) => {
      asked.push(`${dig.position.x},${dig.position.z}`);
      const reason = answers(asked.length - 1);
      return reason === null ? physics.breakInPlace(dig) : Promise.resolve({ status: "failed", reason });
    };
    return { ...physics, breakInPlace };
  };
  const run = (answers: Answers): Promise<BuildResult> =>
    clock.settle(build(bot, { ...physicsFor(answers), cells: buildCells, removeWrongBlocks: true }), 300_000);
  const act = (answers: Answers): Promise<BuildStructureResult> =>
    clock.settle(buildStructure(bot, request, { signal: new AbortController().signal }, physicsFor(answers)), 300_000);
  const close = async () => {
    try {
      await clock.settle(navigation.close(), 5_000);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } finally {
      timers[Symbol.dispose]();
    }
  };
  return { asked, run, act, close };
}

test("eight digs in a row unconfirmed end the build, what was dug before counts, and the next build runs", async () => {
  const s = await scene(cellsAround(16));
  try {
    const stopped = await s.run((nth) => (nth >= 3 ? UNCONFIRMED : null));
    assert.equal(stopped.status, "stopped");
    assert.match(stopped.reason ?? "", /^\[DIG_NOT_CONFIRMED\] 8 digs in a row were not confirmed by the server/u);
    assert.equal(stopped.dug, 3);
    assert.equal(s.asked.length, 11);
    const next = await s.run(() => null);
    assert.equal(next.status, "complete");
    assert.equal(next.dug, 13);
  } finally { await s.close(); }
});

test("digs refused for another reason are all asked: only unconfirmed ones end the build", async () => {
  const s = await scene(cellsAround(10));
  try {
    const result = await s.run(() => "no visible face");
    assert.equal(result.reason, null);
    assert.equal(s.asked.length, 10);
  } finally { await s.close(); }
});

test("unconfirmed digs with a confirmed one between them never end the build: every other cell is dug", async () => {
  // Ten cells in the two outer rows: none is hidden behind one that stays.
  const s = await scene(cellsAround(10));
  try {
    const result = await s.run((nth) => (nth % 2 === 0 ? UNCONFIRMED : null));
    assert.equal(result.reason, null);
    assert.equal(result.dug, 5);
    assert.equal(s.asked.length, 10);
  } finally { await s.close(); }
});

test("the action's audit counts the unconfirmed cells of a refused group it names only four of", async () => {
  const s = await scene(cellsAround(10));
  try {
    const result = await s.act((nth) => (nth < 5 ? "no visible face" : nth < 8 ? UNCONFIRMED : null));
    assert.equal(result.structure?.unconfirmed, 3);
    assert.equal(result.structure?.left[0]?.count, 8);
    assert.equal(result.structure?.left[0]?.named.length, 4);
  } finally { await s.close(); }
});

test("the action's stop for unconfirmed digs ends in one period", async () => {
  const s = await scene(cellsAround(16));
  try {
    const result = await s.act(() => UNCONFIRMED);
    assert.equal(result.status, "failed");
    assert.match(result.status === "failed" ? result.error : "", /^\[BUILD_STOPPED\] The build stopped: \[DIG_NOT_CONFIRMED\] 8 digs in a row .*[^.]\.$/u);
  } finally { await s.close(); }
});

for (const rate of [20, 10]) test(`confirmations a second and a half late are not counted as unconfirmed (${rate} tps)`, async () => {
  const s = await scene(cellsAround(10), { rate, lagMs: 1_500 });
  try {
    const result = await s.run(() => null);
    assert.equal(result.status, "complete");
    assert.equal(result.dug, 10);
  } finally { await s.close(); }
});
