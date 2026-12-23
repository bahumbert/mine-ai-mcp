// ask_chest: a bot of this brain is asked, through a whisper and the board, for items out of its chest; the refusals come before any whisper.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { chatSystemPrompt, goalSystemPrompt, workSystemPrompt } from "../llm-mind.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import type { SignClaimFact } from "../runtime-client.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const askStep = stepSchema.parse({ skill: "ask_chest", owner: "Ayla", op: "take", items: [{ item: "bread", count: 3 }], say: "Could I take 3 bread from your chest, Ayla?" });

const claimOf = (owner: string): SignClaimFact => ({
  owner, kind: "area", pending: false, dimension: "minecraft:overworld",
  min: { x: 0, y: 60, z: 0 }, max: { x: 10, y: 70, z: 10 }, sign: { x: 0, y: 64, z: 0 }, lines: [`${owner}'s shop`, "keep off"],
});

/** A world where Ayla stands in sight and Theo is the asker. */
function world(players: readonly string[] = ["Ayla"]): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: players.map((username) => ({ username, position: { x: 3, y: 64, z: 0 } })) };
  return runtime;
}

function boardWith(...names: readonly string[]): ChestBoard {
  const chestBoard = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of names) chestBoard.join(name);
  return chestBoard;
}

test("no goal, work or chat prompt names ask_chest while the owner's chat tier does not offer it (plan 2026-12-23-collab-s2a-chests Task 12)", () => {
  const persona = testPersona();
  for (const prompt of [workSystemPrompt(persona, true, true), goalSystemPrompt(persona, []), chatSystemPrompt(persona)]) {
    assert.doesNotMatch(prompt, /ask_chest|ask chest/u);
  }
});

test("an owner who is no bot of this brain is refused: the chest is left to them, nothing is whispered", async () => {
  const runtime = world();
  const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard: boardWith("Theo") }));
  assert.deepEqual(result, { status: "failed", detail: '"Ayla" is not a bot you can ask: leave their chest' });
  assert.deepEqual(runtime.submitted, []);
});

test("with no board at all, an owner is no bot you can ask", async () => {
  const runtime = world();
  const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")] }));
  assert.deepEqual(result, { status: "failed", detail: '"Ayla" is not a bot you can ask: leave their chest' });
});

test("a bot of this brain that claims no chest the bot knows is refused", async () => {
  const runtime = world();
  const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Finn")], chestBoard: boardWith("Theo", "Ayla") }));
  assert.deepEqual(result, { status: "failed", detail: '"Ayla" claims no chest you know of' });
  assert.deepEqual(runtime.submitted, []);
});

test("a second ask of the same owner while the first is open is refused", async () => {
  const runtime = world();
  const chestBoard = boardWith("Theo", "Ayla");
  chestBoard.post({ owner: "Ayla", asker: "Theo", items: [{ item: "bread", count: 3 }], say: "earlier", postedAt: monotonicNow() });
  const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard }));
  assert.deepEqual(result, { status: "failed", detail: 'you already asked "Ayla": no answer yet' });
  assert.deepEqual(runtime.submitted, []);
});

test("an owner who is not in the game is refused, nothing is whispered", async () => {
  const runtime = world([]);
  const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard: boardWith("Theo", "Ayla") }));
  assert.deepEqual(result, { status: "failed", detail: '"Ayla" is not in the game' });
  assert.deepEqual(runtime.submitted, []);
});

test("an ask whispers the owner, posts on the board and returns no answer yet", async () => {
  const runtime = world();
  const chestBoard = boardWith("Theo", "Ayla");
  const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard }));
  assert.deepEqual(result, { status: "done", detail: 'asked "Ayla" to take 3 bread: no answer yet' });
  assert.deepEqual(runtime.submitted, [{ tool: "send_message", input: { message: "Could I take 3 bread from your chest, Ayla?", to: "Ayla" } }]);
  assert.equal(chestBoard.ask("Ayla", "Theo")?.say, "Could I take 3 bread from your chest, Ayla?");
  assert.deepEqual(chestBoard.ask("Ayla", "Theo")?.items, [{ item: "bread", count: 3 }]);
});

test("an ask whose whisper failed is not posted, so the next ask is not blocked by it", async () => {
  const runtime = world();
  // FakeRuntime.say only ever succeeds; the real runtime answers a failed status, so the test sets that answer.
  Object.assign(runtime, { say: async () => ({ status: "failed", error: "chat is closed" }) });
  const chestBoard = boardWith("Theo", "Ayla");
  const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard }));
  assert.deepEqual(result, { status: "failed", detail: 'could not ask "Ayla": chat is closed' });
  assert.equal(chestBoard.ask("Ayla", "Theo"), undefined);
});

for (const end of ["no answer", "refused", "lent"] as const) {
  test(`an ask that ended with ${end} does not stop the next ask of the same owner`, async () => {
    const runtime = world();
    const chestBoard = boardWith("Theo", "Ayla");
    const now = monotonicNow();
    chestBoard.post({ owner: "Ayla", asker: "Theo", items: [], say: "earlier", postedAt: end === "no answer" ? now - 3 * 60_000 : now });
    if (end !== "no answer") chestBoard.answer("Ayla", "Theo", end === "lent" ? { lend: "yes", places: [] } : { lend: "no" }, now);
    const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard }));
    assert.equal(result.status, "done");
  });
}
