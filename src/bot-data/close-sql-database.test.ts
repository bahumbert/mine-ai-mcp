import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import test from "node:test";
import { mustReleaseAtClose } from "./close-sql-database.js";
import { persistentBotData, temporaryBotData } from "../test-support/bot-data.js";

test("a persistent store is collected at close on every platform, a temporary one only on Windows", () => {
  assert.equal(mustReleaseAtClose("persistent", "linux"), true);
  assert.equal(mustReleaseAtClose("persistent", "win32"), true);
  assert.equal(mustReleaseAtClose("temporary", "win32"), true);
  assert.equal(mustReleaseAtClose("temporary", "linux"), false);
});

test("closing a store frees its file for an exclusive lock, in a fresh process", (t) => {
  // A fresh process: after many test files in one process, Bun can keep a closed store's connection open until a later
  // collection (reports/2026-12-21-lock-test-analysis.md), so the shared test process cannot assert this.
  const { root } = persistentBotData(t);
  const script = `
    const { DatabaseSync } = await import("node:sqlite");
    const { SqlBotData } = await import(${JSON.stringify(new URL("./sql-bot-data.ts", import.meta.url).href)});
    const store = SqlBotData.create({
      storage: { kind: "persistent", root: ${JSON.stringify(root)} },
      identity: { worldId: "released", scope: { kind: "shared" } },
    });
    const file = store.location.file;
    store.close();
    const other = new DatabaseSync(file);
    other.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
    other.exec("COMMIT");
    other.close();
    process.stdout.write("taken");
  `;
  const child = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "taken");
});

test("temporary stores do not pile up open handles", { skip: process.platform !== "linux" && "reads /proc/self/fd" }, () => {
  // 200 stores held open cost 730 descriptors; a collected run peaks near 310 to 440 (review probe, 2026-12-22).
  const descriptors = () => readdirSync("/proc/self/fd").length;
  const start = descriptors();
  let peak = start;
  const began = performance.now();
  for (let i = 0; i < 400; i++) {
    temporaryBotData().close();
    peak = Math.max(peak, descriptors());
  }
  console.log(`[close-sql-database] temporary stores: peak ${peak - start} descriptors over start, ${Math.round(performance.now() - began)} ms`);
  assert.ok(peak - start < 1000, `peak ${peak - start} descriptors above start`);
});
