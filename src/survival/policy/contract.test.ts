/** The food policy's `keep`: what a survival edit, its override and its snapshot may carry. */
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { SurvivalPolicyState } from "../state/survival-policy.js";
import { changesSchema, policyEditSchema, policySnapshotSchema, type PolicyChanges } from "./contract.js";

const OWED = [{ item: "cooked_beef", count: 4 }];

/** One accepted session edit of `changes`, as the tool parses it. */
async function set(state: SurvivalPolicyState, changes: unknown): Promise<void> {
  await state.edit(policyEditSchema.parse({ operation: "set", expected_revision: state.snapshot().revision,
    changes, lifetime: { kind: "session" }, reason: "test" }));
}

test("an edit of the raw rule alone names no kept food", () => {
  const parsed: PolicyChanges = changesSchema.parse({ food: { raw: { allow: "never" } } });
  assert.deepEqual(Object.keys(parsed.food!), ["raw"]);
});

test("kept food is empty by default, set whole by an edit, left by a later edit, and reported as an override", async () => {
  const state = new SurvivalPolicyState(createFakeBot().bot);
  assert.deepEqual(state.food.keep, []);
  await set(state, { food: { keep: OWED } });
  await set(state, { food: { raw: { allow: "never" } } });
  assert.deepEqual(state.food.keep, OWED);
  const snapshot = policySnapshotSchema.parse(state.snapshot());
  assert.deepEqual(snapshot.effective.food.keep, OWED);
  assert.deepEqual(snapshot.overrides.find(({ path }) => path === "food.keep")?.value, OWED);
  await set(state, { food: { keep: [] } });
  assert.deepEqual(state.food.keep, []);
});

test("a new life drops the session's kept food", async () => {
  const state = new SurvivalPolicyState(createFakeBot().bot);
  await set(state, { food: { keep: OWED } });
  await state.resetForNewLife("Death.");
  assert.deepEqual(state.food.keep, []);
});

test("a kept count is a whole number of at least one", () => {
  for (const count of [0, -1, 1.5]) assert.equal(changesSchema.safeParse({ food: { keep: [{ item: "bread", count }] } }).success, false, String(count));
  assert.equal(changesSchema.safeParse({ food: { keep: [{ item: "bread", count: 1 }] } }).success, true);
});
