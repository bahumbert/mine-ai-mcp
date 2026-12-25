// Wild trade Task 14b: the work tier's answer read as the trade a step hint offered.
import assert from "node:assert/strict";
import test from "node:test";
import { stepKey, type Step } from "./actions.ts";
import type { WorkDecision, WorkInput } from "./mind.ts";
import { FakeRuntime, scriptedMind, testPersona } from "./testing.ts";

const signal = new AbortController().signal;
const WALK: Step = { skill: "go_to_player", player: "Theo" };

function workInput(overrides: Partial<WorkInput> = {}): WorkInput {
  return { persona: testPersona(), objective: { text: "get some oak logs", requester: null, purpose: null }, snapshot: new FakeRuntime().snapshot, places: [], areas: [], steps: [], paused: [], ...overrides };
}

/** The decision the mind gives when the model answers `reply` every time (a refused one is asked again a few times). */
async function decide(input: WorkInput, reply: object): Promise<WorkDecision> {
  const { action, mind } = scriptedMind();
  action.reply(reply, reply, reply, reply);
  return mind.next(input, signal);
}

const HINT = { tradeHint: { names: ["Theo", "Cleo"], next: true } };
const trade = (player?: string) => ({ thought: "Ask.", step: { skill: "trade", ...(player !== undefined && { player }) } });

test("trade with a hinted name is the trade, written as the hint names it", async () => {
  assert.deepEqual(await decide(workInput(HINT), trade("cleo")), { kind: "trade", player: "Cleo", walk: false, thought: "Ask." });
  assert.deepEqual(await decide(workInput({ tradeHint: { names: ["Theo"], next: false } }), trade("Theo")), { kind: "trade", player: "Theo", walk: false, thought: "Ask." });
});

// The two shapes a probe of the model gave (2026-12-24): the want is the hinted item whatever it writes beside.
test("trade with fields beside its name is the trade, the fields ignored; with no hint it is still an unknown skill", async () => {
  for (const extra of [{ item: "oak_log", count: 12 }, { item: "bread", count: 1, for: "oak_log" }]) {
    const decision = await decide(workInput(HINT), { thought: "", step: { skill: "trade", player: "Cleo", ...extra } });
    assert.deepEqual(decision, { kind: "trade", player: "Cleo", walk: false, thought: "" });
  }
  const walk = await decide(workInput(), { step: { skill: "trade", player: "Cleo", item: "oak_log" } }).catch((error: unknown) => String(error));
  assert.match(String(walk), /step: /u, "with no hint it is still an unknown skill");
});

test("with no hint, with a name it did not give, or with no name, trade is refused as an unknown skill is", async () => {
  for (const [name, input, reply] of [["no hint", workInput(), trade("Theo")], ["another name", workInput(HINT), trade("Bruno")], ["no name", workInput(HINT), trade()]] as const) {
    await assert.rejects(decide(input, reply), /step: /u, name);
  }
});

test("a walk to another name, or a walk once another answer came, is a walk", async () => {
  for (const [name, input, player] of [["another name", workInput(HINT), "Bruno"], ["not the next answer", workInput({ tradeHint: { names: ["Theo"], next: false } }), "Theo"], ["no hint", workInput(), "Theo"]] as const) {
    const decision = await decide(input, { thought: "", step: { skill: "go_to_player", player } });
    assert.equal(decision.kind, "step", name);
  }
});

test("a walk to a hinted name, the very next answer after the hint, is the same choice, read before the failed-lately send-back", async () => {
  assert.deepEqual(await decide(workInput(HINT), { thought: "Go.", step: WALK }), { kind: "trade", player: "Theo", walk: true, thought: "Go." });
  const earlierFailures = [{ step: "go to Theo", key: stepKey(WALK), detail: "no path", objective: "see Theo", minutesAgo: 1, count: 2, changed: false }];
  assert.equal((await decide(workInput({ ...HINT, earlierFailures }), { step: WALK })).kind, "trade");
  // With no hint the same walk is refused as today, until the refusals end the objective.
  const refused = await decide(workInput({ earlierFailures }), { step: WALK });
  assert.match(refused.kind === "give_up" ? refused.reason : "", /failed 2 times/u);
});
