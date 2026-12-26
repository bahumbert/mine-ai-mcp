// What the shared game data keeps: an answer of the drop data, never a read that failed.
import assert from "node:assert/strict";
import test from "node:test";
import { McpBotRuntime } from "../runtime-client.ts";
import { FixedGameData } from "./fixed-game-data.ts";

/** A runtime whose `view_block_drops` calls get these results in turn, the last one for ever. */
function answering(...results: readonly unknown[]): McpBotRuntime {
  let calls = 0;
  const callTool = async () => ({ structuredContent: { response: { format: "json", data: { result: results[Math.min(calls++, results.length - 1)] } } } });
  return McpBotRuntime.over({ close: async () => {}, callTool }, "Ayla");
}

const SAND = { status: "succeeded", drops: { items: [{ item: "sand", sources: [{ block: "sand", chance: 1, planted: false }], mobs: [] }], blocks: [] } };

// One object serves every bot until the brain restarts, so a wrong "nothing drops it" has no way back (review 2026-12-26).
test("a drop read that ended as a runtime failure is not kept: the next one is asked again", async () => {
  const runtime = answering({ kind: "runtime_failure", status: "failed", error: "Bot disconnected." }, SAND);
  const data = new FixedGameData();
  await assert.rejects(data.dropBlocks(runtime, "sand"), /could not read what drops/u);
  assert.deepEqual(await data.dropBlocks(runtime, "sand"), ["sand"]);
});

// The server leaves out an item it does not know (the recipe data is newer than it): no failed read (review 2026-12-26).
test("an item the server does not know has no source, and that is asked again next time", async () => {
  const runtime = answering({ status: "failed", error: "unknown name", drops: { items: [], blocks: [] } }, SAND);
  const data = new FixedGameData();
  assert.deepEqual(await data.dropBlocks(runtime, "sand"), []);
  assert.deepEqual(await data.dropBlocks(runtime, "sand"), ["sand"]);
});

test("an item the server does not know has no furnace recipe, and that is asked again next time", async () => {
  const recipe = { output: "glass", count: 1, inputs: ["sand"] };
  const runtime = answering({ status: "failed", error: "unknown name", smelting: { items: [], fuels: [] } }, { status: "succeeded", smelting: { items: [{ item: "glass", recipes: [recipe] }], fuels: [] } });
  const data = new FixedGameData();
  assert.deepEqual(await data.furnaceRecipes(runtime, "glass"), []);
  assert.deepEqual(await data.furnaceRecipes(runtime, "glass"), [{ count: 1, inputs: ["sand"] }]);
});

test("an item the data says no block drops is kept as that", async () => {
  const runtime = answering({ status: "succeeded", drops: { items: [{ item: "bone", sources: [], mobs: [] }], blocks: [] } }, { kind: "runtime_failure", status: "failed", error: "Bot disconnected." });
  const data = new FixedGameData();
  assert.deepEqual(await data.dropBlocks(runtime, "bone"), []);
  assert.deepEqual(await data.dropBlocks(runtime, "bone"), []);
});
