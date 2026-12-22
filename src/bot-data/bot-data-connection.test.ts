import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { persistentBotData, tmpfsDirectory } from "../test-support/bot-data.js";

test("closing a store frees its file for an exclusive lock, in a fresh process", (t) => {
  // A fresh process: after many test files in one process, Bun can keep a closed store's connection open until a later
  // collection (reports/2026-12-21-lock-test-analysis.md), so the shared test process cannot assert this.
  const { root } = persistentBotData(t, { directory: tmpfsDirectory() });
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
