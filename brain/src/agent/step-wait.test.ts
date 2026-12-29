// A wait step through the work loop: sent again it runs again, and a death while it stands still is seen.
import assert from "node:assert/strict";
import test from "node:test";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import { FakeRuntime } from "../testing.ts";
import { journaledAgent, onClock, others, say, type Scope } from "./agent-fixtures.test.ts";

const WAIT = { step: { skill: "wait", seconds: 5, for: "Tester" } };
const TESTER = { username: "Tester", position: { x: 6.5, y: 64, z: 0.5 } };
const DID_NOT_MOVE = "done: waited 5 s: Tester did not move (at 6 64 0)";

/** An agent under Steve's order whose work tier answers `replies`, with Tester standing still beside it. */
async function waitingBot(clock: FakeClock, scope: Scope, ...replies: object[]) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, lastDeath: null, players: [TESTER] };
  const { agent, chat, action, events } = journaledAgent(scope, runtime);
  chat.reply({ say: "Okay!", route: "act", request: "build a stone wall right here" }, { say: "Done." });
  action.reply(...replies);
  const outcomes = () => events.flatMap((event) => event.kind === "step" ? [`${event.outcome}: ${event.detail}`] : []);
  await clock.settle(agent.handle(say("Steve", "build a stone wall right here")), 10_000);
  return { runtime, outcomes };
}

test("a wait sent again after one in which the player did not move runs again, not met with 'answer done'", onClock(async (clock, scope) => {
  const { outcomes } = await waitingBot(clock, scope, WAIT, WAIT, { give_up: "Tester will not move" });
  await clock.advance(12_000);
  assert.deepEqual(outcomes(), [DID_NOT_MOVE, DID_NOT_MOVE]);
}));

test("a death during a wait, which sends no action, is recorded as the death, not as the player moving", onClock(async (clock, scope) => {
  const { runtime, outcomes } = await waitingBot(clock, scope, WAIT, { give_up: "I died" });
  await clock.advance(1_500);
  assert.deepEqual(outcomes(), [], "the wait is under way");
  runtime.die("Zombie", { cancelRunning: false });
  runtime.snapshot = { ...runtime.snapshot, players: [{ ...TESTER, position: null }] };
  await clock.advance(2_000);
  assert.deepEqual(outcomes(), ["interrupted: you died during this step at 0 64 0 (\"Zombie\")"]);
}));

// Plan 2026-12-29-ask-on-order Task 2: the order of a live game, whose waits each ended as the owner walked one block, before the yes.
test("after an ask, one wait for the owner lasts until the yes, the order goes on and its next call sees what is lent", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  const bo = (x: number) => ({ username: "Bo", position: { x, y: 64, z: 0 } });
  runtime.snapshot = { ...runtime.snapshot, lastDeath: null, players: [bo(2)] };
  const query = runtime.queryBotData.bind(runtime);
  runtime.queryBotData = async (sql) => (sql.includes("FROM observed_claims") ? [["Bo", "structure", 1, 63, -1, 3, 66, 1, 2, 64, 0, "2026-12-23T10:00:00.000Z"]] : query(sql));
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of ["Ayla", "Bo"]) board.join(name);
  const { agent, chat, action, events } = journaledAgent(scope, runtime, {}, { chestBoard: board, otherAgents: others("Bo") });
  // The request names no owner: one that does is sent back once, to ask whether it is a swap.
  chat.reply({ say: "Okay!", route: "act", request: "get 32 slime_ball" }, { say: "Done." });
  action.reply(
    { step: { skill: "ask_chest", owner: "Bo", op: "take", items: [{ item: "slime_ball", count: 32 }], say: "Lend me 32 slime balls?" } },
    { step: { skill: "wait", seconds: 30, for: "Bo" } },
    { give_up: "enough" },
  );
  const waits = () => events.flatMap((event) => event.kind === "step" && event.step.startsWith("wait") ? [`${event.outcome}: ${event.detail}`] : []);
  await clock.settle(agent.handle(say("Steve", "Ayla get 32 slime_ball from Bo")), 10_000);
  for (let second = 1; second <= 3; second += 1) {
    await clock.advance(1_000);
    runtime.snapshot = { ...runtime.snapshot, players: [bo(2 + second)] };
  }
  assert.deepEqual(waits(), [], "Bo walked three blocks: the wait is still under way");
  board.answer("Bo", "Ayla", { lend: "yes", places: [{ x: 2, y: 64, z: 0, blockName: "chest", items: [{ item: "slime_ball", count: 32 }] }] }, monotonicNow());
  runtime.chestGrantRows = [["slime_ball", 32, "2999-01-01T00:00:00.000Z"]];
  await clock.advance(3_000);
  assert.equal(waits().length, 1);
  assert.match(waits()[0] ?? "", /^done: waited \d s: "Bo" lends you 32 slime_ball from their chests, not taken yet: get_items takes them$/u);
  assert.equal(action.requests.length, 3, "the order goes on past the wait");
  const next = (action.requests[2] ?? []).map((turn) => turn.content).join("\n");
  assert.match(next, /^- "Bo" lends you 32 slime_ball from their chests, not taken yet: get_items takes them\.$/mu);
}));
