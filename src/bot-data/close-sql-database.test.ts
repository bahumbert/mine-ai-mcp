import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import test from "node:test";
import { createCollectionSchedule, mustReleaseAtClose } from "./bot-data-connection.js";
import { temporaryBotData } from "../test-support/bot-data.js";

test("a persistent store is collected at close on every platform, a temporary one only on Windows", () => {
  assert.equal(mustReleaseAtClose("persistent", "linux"), true);
  assert.equal(mustReleaseAtClose("persistent", "win32"), true);
  assert.equal(mustReleaseAtClose("temporary", "win32"), true);
  assert.equal(mustReleaseAtClose("temporary", "linux"), false);
});

// "closing a store frees its file for an exclusive lock, in a fresh process" is in bot-data-connection.test.ts.

test("temporary stores do not pile up open handles", { skip: process.platform !== "linux" && "reads /proc/self/fd" }, () => {
  // Bun starts no collection of its own while the live heap is large: these objects stand for the other test files of a
  // suite process (without them the test passes with no rule at all, alone: peak 314). About 96 MB, live until the test ends.
  const ballast = Array.from({ length: 500_000 }, (_, i) => ({ a: i, b: [i, i + 1], c: { d: `x${i}` } }));
  (globalThis as { Bun?: { gc(synchronous: boolean): void } }).Bun?.gc(true); // no Bun types in the typecheck
  const descriptors = () => readdirSync("/proc/self/fd").length;
  const start = descriptors();
  let peak = start;
  const began = performance.now();
  // 200 stores, 400 closes: the fewest that hold one whole 200-close window wherever the count starts, so a collection
  // every 200th close still peaks near 500.
  for (let i = 0; i < 200; i++) {
    temporaryBotData().close();
    peak = Math.max(peak, descriptors());
  }
  console.log(`[close-sql-database] temporary stores: peak ${peak - start} descriptors over start, ${Math.round(performance.now() - began)} ms`);
  assert.equal(ballast.length, 500_000); // keeps the ballast alive through the loop
  // A collection every 100 temporary closes (50 stores, 5 descriptors each) peaks near 250; every 200th would reach 500.
  assert.ok(peak - start < 400, `peak ${peak - start} descriptors above start`);
});

test("a temporary close is collected at the given count, and a required one restarts it", () => {
  const due = createCollectionSchedule(3);
  assert.equal(due("temporary", "linux"), false);
  assert.equal(due("temporary", "linux"), false);
  assert.equal(due("temporary", "linux"), true);
  assert.equal(due("temporary", "linux"), false);
  assert.equal(due("temporary", "linux"), false);
  assert.equal(due("temporary", "linux"), true); // the count restarts
  assert.equal(due("temporary", "linux"), false);
  assert.equal(due("persistent", "linux"), true);
  assert.equal(due("temporary", "linux"), false);
  assert.equal(due("temporary", "linux"), false);
  assert.equal(due("temporary", "linux"), true);
  assert.equal(due("temporary", "win32"), true);
  assert.equal(due("temporary", "win32"), true);
});
