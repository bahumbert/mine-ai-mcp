// ask_chest: a bot of this brain is asked, through a whisper and the board, for items out of its chest; the refusals come before any whisper.
import assert from "node:assert/strict";
import test from "node:test";
import { describeStep, stepSchema } from "../actions.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { chatSystemPrompt, goalSystemPrompt, workSystemPrompt } from "../llm-mind.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import type { SignClaimFact } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { plotRow } from "../village/village-fixtures.test.ts";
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

/** Ayla left the brain while Theo's ask waited for her answer. */
function leftMidAsk(): ChestBoard {
  const chestBoard = boardWith("Theo", "Ayla");
  chestBoard.post({ owner: "Ayla", asker: "Theo", items: [{ item: "bread", count: 1 }], say: "earlier", postedAt: monotonicNow(), dimension: "minecraft:overworld" });
  chestBoard.leave("Ayla");
  return chestBoard;
}

for (const [owner, boardOf] of [["who never joined this brain", () => boardWith("Theo")], ["who left while the ask waited", leftMidAsk]] as const) {
  test(`an owner ${owner} is refused: the chest is left to them, nothing is whispered`, async () => {
    const runtime = world();
    const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard: boardOf() }));
    assert.deepEqual(result, { status: "failed", detail: '"Ayla" is not a bot you can ask: leave their chest' });
    assert.deepEqual(runtime.submitted, []);
  });
}

test("with no board at all, an owner is no bot you can ask", async () => {
  const runtime = world();
  const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")] }));
  assert.deepEqual(result, { status: "failed", detail: '"Ayla" is not a bot you can ask: leave their chest' });
});

/** A data read that throws, as a body whose bot data is down gives. */
const DATA_DOWN = async () => { throw new Error("bot data is down"); };

for (const [why, queryBotData] of [["the claims given name another owner", undefined], ["the data read fails and no claim is given", DATA_DOWN]] as const) {
  test(`a bot of this brain that claims no chest the bot knows is refused (${why})`, async () => {
    const runtime = world();
    if (queryBotData !== undefined) runtime.queryBotData = queryBotData;
    const result = await runStep(askStep, contextFor(runtime, { self: "Theo", ...(queryBotData === undefined && { claims: [claimOf("Finn")] }), chestBoard: boardWith("Theo", "Ayla") }));
    assert.deepEqual(result, { status: "failed", detail: '"Ayla" claims no chest you know of' });
    assert.deepEqual(runtime.submitted, []);
  });
}

/** A claim row of `observed_claims` as `readChestFacts` reads it: Ayla's area, its door at 0 64 0, claimed at 10:00 on 23 December. */
const AYLA_CLAIM_ROW = ["Ayla", "area", 0, 60, 0, 10, 70, 10, 0, 64, 0, "2026-12-23T10:00:00.000Z"];

test("a bot of this brain whose claims list is empty asks an owner whose claim its data holds in the dimension", async () => {
  const runtime = world();
  runtime.queryBotData = async (sql) => (sql.includes("FROM observed_claims") ? [AYLA_CLAIM_ROW] : []);
  const result = await runStep(askStep, contextFor(runtime, { self: "Theo", chestBoard: boardWith("Theo", "Ayla") }));
  assert.deepEqual(result, { status: "done", detail: 'asked "Ayla" to take 3 bread: no answer yet' });
  assert.equal(runtime.submitted.length, 1);
});

/** The village warehouse whose builder Ayla is, over the claim rows' door at 0 64 0. */
const WAREHOUSE = plotRow(60, "warehouse", { x: 0, y: 64, z: 0 }, "Ayla", { village: true });
const WAREHOUSE_CLAIM: SignClaimFact = { ...claimOf("Ayla"), door: { x: 0, y: 64, z: 0 } };

for (const [where, claims, queryBotData] of [["the data", [], async (sql: string) => (sql.includes("FROM observed_claims") ? [AYLA_CLAIM_ROW] : [])], ["the claims given", [WAREHOUSE_CLAIM], DATA_DOWN]] as const) {
  test(`an owner whose only claim in ${where} is the warehouse's sign claims no house: nothing is whispered`, async () => {
    const runtime = world();
    runtime.queryBotData = queryBotData;
    const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [...claims], areas: [WAREHOUSE], chestBoard: boardWith("Theo", "Ayla") }));
    assert.deepEqual(result, { status: "failed", detail: '"Ayla" claims no chest you know of' });
    assert.deepEqual(runtime.submitted, []);
  });
}

test("the bot's own claim is no other owner's claim: an ask of itself is refused, nothing is whispered", async () => {
  const runtime = world();
  runtime.queryBotData = async (sql) => (sql.includes("FROM observed_claims") ? [["Theo", "area", 0, 60, 0, 10, 70, 10, 0, 64, 0, "2026-12-23T10:00:00.000Z"]] : []);
  const ask = stepSchema.parse({ skill: "ask_chest", owner: "Theo", op: "take", items: [{ item: "bread", count: 3 }], say: "Bread from my own chest?" });
  const result = await runStep(ask, contextFor(runtime, { self: "Theo", chestBoard: boardWith("Theo", "Ayla") }));
  assert.deepEqual(result, { status: "failed", detail: '"Theo" claims no chest you know of' });
  assert.deepEqual(runtime.submitted, []);
});

test("a failed read of the data leaves the claims list as it is: a claim listed there is asked", async () => {
  const runtime = world();
  runtime.queryBotData = async () => { throw new Error("bot data is down"); };
  const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard: boardWith("Theo", "Ayla") }));
  assert.deepEqual(result, { status: "done", detail: 'asked "Ayla" to take 3 bread: no answer yet' });
});

test("a second ask of the same owner while the first is open is refused", async () => {
  const runtime = world();
  const chestBoard = boardWith("Theo", "Ayla");
  chestBoard.post({ owner: "Ayla", asker: "Theo", items: [{ item: "bread", count: 3 }], say: "earlier", postedAt: monotonicNow(), dimension: "minecraft:overworld" });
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

/** An ask of Ayla by Theo, whose family check answers `fit`; `checked` keeps the lines it was given. */
async function checkedAsk(fit: boolean, ...bots: readonly string[]) {
  const runtime = world();
  const chestBoard = boardWith(...bots);
  const checked: string[] = [];
  const mayBeSaid = async (say: string) => { checked.push(say); return fit; };
  const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard, isAgent: (name) => bots.includes(name), mayBeSaid }));
  return { result, runtime, ask: chestBoard.ask("Ayla", "Theo"), checked };
}

test("an ask of a player whose words are not fit is not sent and leaves no ask open, and the failure says what to do", async () => {
  const { result, runtime, ask, checked } = await checkedAsk(false, "Theo");
  assert.deepEqual(result, { status: "failed", detail: 'could not ask "Ayla": your words were not fit for children, say it another way' });
  assert.deepEqual([runtime.submitted, ask, checked], [[], undefined, ["Could I take 3 bread from your chest, Ayla?"]]);
});

test("an ask of a player whose words pass the check is sent", async () => {
  const { result, ask, checked } = await checkedAsk(true, "Theo");
  assert.equal(result.status, "done");
  assert.deepEqual([ask?.player, checked.length], [true, 1]);
});

test("an ask of a bot is sent with no family check", async () => {
  const { result, checked } = await checkedAsk(false, "Theo", "Ayla");
  assert.equal(result.status, "done");
  assert.deepEqual(checked, []);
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
    chestBoard.post({ owner: "Ayla", asker: "Theo", items: [], say: "earlier", postedAt: end === "no answer" ? now - 3 * 60_000 : now, dimension: "minecraft:overworld" });
    if (end !== "no answer") chestBoard.answer("Ayla", "Theo", end === "lent" ? { lend: "yes", places: [] } : { lend: "no" }, now);
    const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard }));
    assert.equal(result.status, "done");
  });
}

/** The two ways a whisper does not go out: the runtime answers a failed status, or the call throws (a body that is down). */
const UNSENT = {
  fails: async () => ({ status: "failed", error: "chat is closed" }),
  throws: async () => { throw new Error("[RUNTIME_EXITED] gone"); },
} as const;

for (const end of ["no answer", "refused", "lent"] as const) {
  for (const how of ["fails", "throws"] as const) {
    test(`a second ask whose whisper ${how} keeps the earlier one that ended with ${end}`, async () => {
      const runtime = world();
      Object.assign(runtime, { say: UNSENT[how] });
      const chestBoard = boardWith("Theo", "Ayla");
      const now = monotonicNow();
      chestBoard.post({ owner: "Ayla", asker: "Theo", items: [{ item: "bread", count: 1 }], say: "earlier", postedAt: end === "no answer" ? now - 3 * 60_000 : now, dimension: "minecraft:overworld" });
      if (end !== "no answer") chestBoard.answer("Ayla", "Theo", end === "lent" ? { lend: "yes", places: [] } : { lend: "no" }, now);
      const earlier = chestBoard.ask("Ayla", "Theo");
      const asked = runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard }));
      if (how === "throws") await assert.rejects(asked, /RUNTIME_EXITED/u);
      else assert.equal((await asked).status, "failed");
      assert.equal(chestBoard.ask("Ayla", "Theo"), earlier);
      assert.equal(chestBoard.state("Ayla", "Theo", monotonicNow()), end);
    });
  }
}

test("a whisper the owner answered before its send threw keeps the new ask, its answer and its loan", async () => {
  const runtime = world();
  const chestBoard = boardWith("Theo", "Ayla");
  chestBoard.post({ owner: "Ayla", asker: "Theo", items: [{ item: "bread", count: 1 }], say: "earlier", postedAt: monotonicNow(), dimension: "minecraft:overworld" });
  chestBoard.answer("Ayla", "Theo", { lend: "no" }, monotonicNow());
  Object.assign(runtime, { say: async () => {
    chestBoard.answer("Ayla", "Theo", { lend: "yes", places: [] }, monotonicNow());
    throw new Error("[RUNTIME_EXITED] gone");
  } });
  await assert.rejects(runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard })), /RUNTIME_EXITED/u);
  assert.equal(chestBoard.ask("Ayla", "Theo")?.say, "Could I take 3 bread from your chest, Ayla?");
  assert.equal(chestBoard.state("Ayla", "Theo", monotonicNow()), "lent");
  assert.equal(chestBoard.loansTo("Theo")[0]?.ask, chestBoard.ask("Ayla", "Theo"));
});

/** The asker's own lines, as the step context's hook takes them. */
function lineRecorder(): { readonly lines: [string, string][]; recordOwnWhisper(text: string, to: string): void } {
  const lines: [string, string][] = [];
  return { lines, recordOwnWhisper: (text, to) => { lines.push([text, to]); } };
}

/** The owners told this bot's card, as the step context's hook takes them. */
function cardRecorder(): { readonly told: string[]; tellCard(to: string): void } {
  const told: string[] = [];
  return { told, tellCard: (to) => { told.push(to); } };
}

test("a sent ask tells the owner this bot's card, once", async () => {
  const recorder = cardRecorder();
  await runStep(askStep, contextFor(world(), { self: "Theo", claims: [claimOf("Ayla")], chestBoard: boardWith("Theo", "Ayla"), tellCard: recorder.tellCard }));
  assert.deepEqual(recorder.told, ["Ayla"]);
});

for (const [why, players, say] of [["refused before its whisper", [], undefined], ["whose whisper failed", ["Ayla"], async () => ({ status: "failed", error: "chat is closed" })]] as const) {
  test(`an ask ${why} tells no card`, async () => {
    const runtime = world(players);
    if (say !== undefined) Object.assign(runtime, { say });
    const recorder = cardRecorder();
    const result = await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard: boardWith("Theo", "Ayla"), tellCard: recorder.tellCard }));
    assert.equal(result.status, "failed");
    assert.deepEqual(recorder.told, []);
  });
}

test("a sent ask is recorded once as the asker's own line to the owner", async () => {
  const recorder = lineRecorder();
  const context = contextFor(world(), { self: "Theo", claims: [claimOf("Ayla")], chestBoard: boardWith("Theo", "Ayla"), recordOwnWhisper: recorder.recordOwnWhisper });
  await runStep(askStep, context);
  assert.deepEqual(recorder.lines, [["Could I take 3 bread from your chest, Ayla?", "Ayla"]]);
});

test("an ask whose whisper failed is not recorded as a line", async () => {
  const runtime = world();
  Object.assign(runtime, { say: async () => ({ status: "failed", error: "chat is closed" }) });
  const recorder = lineRecorder();
  await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard: boardWith("Theo", "Ayla"), recordOwnWhisper: recorder.recordOwnWhisper }));
  assert.deepEqual(recorder.lines, []);
});

test("the ask is on the board before its whisper goes out, so the owner who hears it at once finds it", async () => {
  const runtime = world();
  const chestBoard = boardWith("Theo", "Ayla");
  let atSay: string | null = null;
  Object.assign(runtime, { say: async () => { atSay = chestBoard.state("Ayla", "Theo", monotonicNow()); return { status: "succeeded", error: null }; } });
  await runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard }));
  assert.equal(atSay, "waiting");
});

test("a whisper that throws (a body that is down) leaves no ask on the board", async () => {
  const runtime = world();
  Object.assign(runtime, { say: async () => { throw new Error("[RUNTIME_EXITED] gone"); } });
  const chestBoard = boardWith("Theo", "Ayla");
  await assert.rejects(runStep(askStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard })), /RUNTIME_EXITED/u);
  assert.equal(chestBoard.ask("Ayla", "Theo"), undefined);
});

test("the ask keeps the asker's dimension, and an item named twice is asked for once", async () => {
  const runtime = world();
  runtime.snapshot = { ...runtime.snapshot, dimension: "minecraft:the_nether" };
  const chestBoard = boardWith("Theo", "Ayla");
  const twice = stepSchema.parse({ skill: "ask_chest", owner: "Ayla", op: "take", items: [{ item: "bread", count: 40 }, { item: "bread", count: 50 }], say: "Bread?" });
  const result = await runStep(twice, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard }));
  assert.deepEqual(result, { status: "done", detail: 'asked "Ayla" to take 64 bread: no answer yet' });
  assert.deepEqual(chestBoard.ask("Ayla", "Theo")?.items, [{ item: "bread", count: 64 }]);
  assert.equal(chestBoard.ask("Ayla", "Theo")?.dimension, "minecraft:the_nether");
});

const putStep = stepSchema.parse({ skill: "ask_chest", owner: "Ayla", op: "put", items: [{ item: "cobblestone", count: 3 }], say: "May I leave 3 cobblestone in your chest, Ayla?" });

test("an ask to put whispers the owner, posts a put on the board and returns no answer yet", async () => {
  const runtime = world();
  const chestBoard = boardWith("Theo", "Ayla");
  const result = await runStep(putStep, contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard }));
  assert.deepEqual(result, { status: "done", detail: 'asked "Ayla" to keep 3 cobblestone in their chest: no answer yet' });
  assert.deepEqual(runtime.submitted, [{ tool: "send_message", input: { message: "May I leave 3 cobblestone in your chest, Ayla?", to: "Ayla" } }]);
  assert.equal(chestBoard.ask("Ayla", "Theo")?.op, "put");
  assert.deepEqual(chestBoard.ask("Ayla", "Theo")?.items, [{ item: "cobblestone", count: 3 }]);
  assert.equal(describeStep(putStep), "ask Ayla to keep 3 cobblestone in their chest");
  // The control: an ask to take is posted as before, with no op.
  const taking = boardWith("Theo", "Ayla");
  await runStep(askStep, contextFor(world(), { self: "Theo", claims: [claimOf("Ayla")], chestBoard: taking }));
  assert.equal(taking.ask("Ayla", "Theo")?.op, undefined);
  assert.equal(describeStep(askStep), "ask Ayla for 3 bread out of their chest");
});

// A player lends in chat (spec D10): a name that is no bot of the brain, neither on the board nor in the list of agents.
const NOBODY_IS_A_BOT = () => false;
const playerContext = (runtime: FakeRuntime, chestBoard: ChestBoard, extra: Partial<SkillContext> = {}) => contextFor(runtime, { self: "Theo", claims: [claimOf("Ayla")], chestBoard, isAgent: NOBODY_IS_A_BOT, ...extra });

for (const [step, asked, op] of [[askStep, "to take 3 bread", undefined], [putStep, "to keep 3 cobblestone in their chest", "put"]] as const) {
  test(`ask_chest ${op ?? "take"} to a player claiming a place whispers, keeps the ask and records the line, and a second one waits`, async () => {
    const runtime = world();
    const chestBoard = boardWith("Theo");
    const cards = cardRecorder();
    const lines = lineRecorder();
    const context = playerContext(runtime, chestBoard, { tellCard: cards.tellCard, recordOwnWhisper: lines.recordOwnWhisper });
    assert.deepEqual(await runStep(step, context), { status: "done", detail: `asked "Ayla" ${asked}: no answer yet` });
    assert.equal(runtime.submitted.length, 1);
    const ask = chestBoard.ask("Ayla", "Theo");
    assert.deepEqual([ask?.player, ask?.op, chestBoard.state("Ayla", "Theo", monotonicNow())], [true, op, "waiting"]);
    assert.equal(lines.lines.length, 1);
    assert.deepEqual(cards.told, [], "a player is told no village card");
    assert.deepEqual(await runStep(step, context), { status: "failed", detail: 'you already asked "Ayla": no answer yet' });
    assert.equal(runtime.submitted.length, 1);
  });
}

test("a bot the brain knows that is not on its board is refused (one brain per bot): nothing is whispered", async () => {
  const runtime = world();
  const chestBoard = boardWith("Theo");
  const result = await runStep(askStep, playerContext(runtime, chestBoard, { isAgent: (name) => name === "Ayla" }));
  assert.deepEqual(result, { status: "failed", detail: '"Ayla" is not a bot you can ask: leave their chest' });
  assert.deepEqual([runtime.submitted, chestBoard.ask("Ayla", "Theo")], [[], undefined]);
});
