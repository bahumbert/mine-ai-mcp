// Tests of give_item: the bot walks to the player, then hands over the item it asked for, held or not.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

test("give_item after a part-done walk (a tool lost in a portal) reports it and drops nothing to a player it never reached", async () => {
  // Task review 2026-12-20 (goal-met-reads-done 6c): go_to_player now reads a partial navigate as part done; the chain reads partly, not the text.
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 4, y: 64, z: 0 } }], inventory: [{ name: "cobblestone", count: 1 }] };
  runtime.failNext.navigate = { status: "partial", error: "[TOOL_LOST] The pickaxe broke in the portal." };
  const result = await runStep(stepSchema.parse({ skill: "give_item", player: "Steve", item: "cobblestone", count: 1 }), contextFor(runtime));
  assert.deepEqual(result, { status: "done", partly: true, detail: "part done: [TOOL_LOST] The pickaxe broke in the portal." });
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["navigate"]);
});

test("give_item walks to the player and drops the item with allow_equipped, so a held item is handed over", async () => {
  // Backlog P1, live P4-19 T6 stage 1 (Ayla, seq 65): the drop without the flag was refused as DROP_HELD.
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 4, y: 64, z: 0 } }], inventory: [{ name: "cobblestone", count: 1 }] };
  const result = await runStep(stepSchema.parse({ skill: "give_item", player: "Steve", item: "cobblestone", count: 1 }), contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "gave 1 cobblestone to Steve" });
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [
    ["navigate", { x: 4, y: 64, z: 0, range: runtime.submitted[0]?.input.range }],
    ["drop_item", { items: [{ item_name: "cobblestone", count: 1 }], to_player: "Steve", allow_equipped: true }],
  ]);
});

test("give_item from the remembered hole: its walk carries open_own_plots (plan 2026-12-22-level6-leftovers-runtime T6)", async () => {
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 63, z: 0.5 }, players: [{ username: "Steve", position: { x: 4, y: 64, z: 0 } }], inventory: [{ name: "cobblestone", count: 1 }] };
  const hole = { x: 0, y: 64, z: 0, depth: 3, roofed: true, at: "2026-12-22T10:00:00.000Z" };
  await runStep(stepSchema.parse({ skill: "give_item", player: "Steve", item: "cobblestone", count: 1 }), contextFor(runtime, { shelter: () => hole }));
  assert.equal(runtime.submitted.find((call) => call.tool === "navigate")?.input.open_own_plots, true);
});
