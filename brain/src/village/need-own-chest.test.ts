// What a poster takes out of its own chest, its helper beside it, is its own: no open need of it counts it.
import assert from "node:assert/strict";
import test from "node:test";
import { stepRunnerFor } from "../agent/agent-fixtures.test.ts";
import { newWork } from "../agent/work.ts";
import type { Body } from "../body.ts";
import { AgentRelations } from "../relations/agent-relations.ts";
import { itemsYieldedBy } from "../relations/chat-trade.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { VillageBoard } from "./board.ts";

const BOUNDS = { answerMs: 120_000, startMs: 600_000, quietMs: 900_000 };

/** Ayla awaits 4 oak_log from Theo, beside her, and holds 8 of them in her own chest. */
function awaiting() {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, inventory: [], players: [{ username: "Theo", position: { x: 2, y: 64, z: 0 } }] };
  runtime.queryBotData = async (sql) => {
    if (sql.includes("FROM chest_grants") || /FROM observed_claims|FROM placed_containers WHERE/u.test(sql)) return [];
    if (sql.includes("FROM observed_containers WHERE")) return [["overworld", "chest", 27, JSON.stringify([{ slot: 0, item: "oak_log", count: 8 }]), "2026-12-28T03:00:00.000Z"]];
    return [[3, 64, 0, "chest", "oak_log", 8]];
  };
  runtime.succeedEffects.use_container = (input) => {
    if (input.operation !== "withdraw") return;
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, count);
  };
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => {} });
  board.join("Ayla", {});
  board.join("Theo", {});
  board.postNeed({ id: "n1", poster: "Ayla", items: [{ item: "oak_log", count: 4 }], activity: "woodcutting", to: ["Theo"], bounds: BOUNDS });
  board.whispered("n1", ["Theo"]);
  board.takeNeed("n1", "Theo");
  const relations = new AgentRelations({
    persona: testPersona({ username: "Ayla" }), mind: scriptedMind().mind, runtime, body: {} as Body, takeHandoff: () => {}, isAgent: () => true, lacks: () => [], shortOfObjective: () => [],
    journal: () => {}, log: () => {}, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false, villageBoard: board,
  });
  return { runtime, board, relations };
}

test("logs a poster takes out of its own chest during a step are its own: its open need counts none of them as received", async () => {
  const { runtime, board, relations } = awaiting();
  const signal = new AbortController().signal;
  // The tick the agent's poll runs (`AgentRelations.look`), without its throttle.
  const look = (yields: ReadonlySet<string>, work: boolean) => relations.trades.tick(runtime.snapshot, yields, signal, work);
  await look(new Set(), false);
  const step = { skill: "get_items" as const, items: [{ item: "oak_log", count: 2 }] };
  const { runner } = stepRunnerFor(runtime, testPersona({ username: "Ayla" }), undefined, undefined, { relations });
  const run = await runner.runChosenStep(newWork({ text: "logs", requester: null, purpose: "building" }), { kind: "step", thought: "", step }, await runtime.status());
  assert.ok(runtime.submitted.some((call) => call.tool === "use_container" && call.input.operation === "withdraw"), JSON.stringify(run.result));
  // As the agent tells the poll after a step: the items the step was out to get, and that a step ran.
  await look(itemsYieldedBy(step), true);
  assert.deepEqual(board.needOf("n1")?.received, []);
});
