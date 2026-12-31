// The brain's survival policy edits against the runtime's own policy: queued, and tried once more on a moved revision.
import assert from "node:assert/strict";
import test from "node:test";
import { createSetSurvivalPolicyAction } from "#src/actions/set-survival-policy/index.ts";
import { SurvivalPolicyState } from "#src/survival/state/survival-policy.ts";
import { createFakeBot } from "#src/test-support/fake-bot/index.ts";
import { McpBotRuntime, type ToolClient } from "./runtime-client.ts";

const OWED = [{ item: "bread", count: 5 }];

/** A client over a real policy state: `set_survival_policy` answers what the runtime's action answers, a settling policy first when asked. */
function policyRuntime(settlingAnswers = 0) {
  const state = new SurvivalPolicyState(createFakeBot({ carried: { dirt: 1 } }).bot);
  const action = createSetSurvivalPolicyAction(state);
  const sent: Record<string, unknown>[] = [];
  let settling = settlingAnswers;
  const client: ToolClient = {
    callTool: async ({ arguments: { rationale: _why, response_format: _format, ...input } }) => {
      sent.push(input);
      const result = settling-- > 0
        ? { status: "failed", error: "Error: [POLICY_SETTLING] The previous policy change is still releasing its physical response.", policy: state.snapshot() }
        : await action.execute(action.parse(input), { signal: new AbortController().signal, observeProgress: () => {} });
      return { structuredContent: { response: { format: "json", data: { result } } } };
    },
    close: async () => {},
  };
  return { state, sent, runtime: McpBotRuntime.over(client, "Ayla") };
}

for (const order of ["scaffold first", "keep first"] as const) {
  test(`a scaffold hold and a kept-food edit sent on one revision both apply, ${order}`, async () => {
    const { state, runtime } = policyRuntime();
    const { revision } = state.snapshot();
    const scaffold = () => runtime.setScaffoldBlocks(["dirt"], revision);
    const keep = () => runtime.setFoodKept(OWED, revision);
    const answers = await Promise.all(order === "scaffold first" ? [scaffold(), keep()] : [keep(), scaffold()]);
    assert.deepEqual(answers, [true, true]);
    assert.deepEqual(state.food.keep, OWED);
    assert.deepEqual(state.effective.navigation.scaffold_blocks, ["dirt"]);
    assert.equal(state.snapshot().overrides.find(({ path }) => path === "food.keep")?.lifetime.kind, "session", "a death drops it");
  });
}

test("a settling policy is tried once more, and no more than once", async () => {
  const once = policyRuntime(1);
  assert.equal(await once.runtime.setFoodKept(OWED, once.state.snapshot().revision), true);
  assert.equal(once.sent.length, 2);
  const twice = policyRuntime(2);
  assert.equal(await twice.runtime.setFoodKept(OWED, twice.state.snapshot().revision), false);
  assert.equal(twice.sent.length, 2);
});

test("a refusal that is no moved revision is not tried again", async () => {
  const { state, sent, runtime } = policyRuntime();
  assert.equal(await runtime.setScaffoldBlocks(["no_such_block"], state.snapshot().revision), false);
  assert.equal(sent.length, 1);
});
