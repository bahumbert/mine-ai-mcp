import assert from "node:assert/strict";
import test from "node:test";
import type { StepRecord } from "./mind.ts";
import { doneAfterPartSendBack, doneWithPartLeftSendBack, repeatSendBack } from "./work-send-backs.ts";

const part: StepRecord = { step: "level 16 -76 to 63 -29 at y 73", outcome: "done", detail: "leveled 1 of 3 tiles", goesOn: "tile 16,-76" };

test("a done right after a part that goes on is sent back once per objective", () => {
  const resent = new Set<string>();
  assert.equal(
    doneAfterPartSendBack(part, resent),
    `the last step ("level 16 -76 to 63 -29 at y 73") said it goes on (tile 16,-76): answer done only if the order asked for just that part; else send the step again`,
  );
  assert.deepEqual([...resent], ["done after part"]);
  // The second done of the same objective is taken.
  assert.equal(doneAfterPartSendBack(part, resent), null);
});

test("no send-back without a part that goes on, or after a failed step", () => {
  assert.equal(doneAfterPartSendBack({ step: "give 4 oak_log to Tester", outcome: "done", detail: "gave 4" }, new Set()), null);
  assert.equal(doneAfterPartSendBack({ ...part, outcome: "failed" }, new Set()), null);
  assert.equal(doneAfterPartSendBack({ ...part, outcome: "interrupted" }, new Set()), null);
  assert.equal(doneAfterPartSendBack(undefined, new Set()), null);
});

test("a done with a part of the order left is sent back once per objective, naming the order; the second is taken", () => {
  const resent = new Set<string>();
  assert.equal(
    doneWithPartLeftSendBack("give Steve 2 oak_log", true, resent),
    `The order "give Steve 2 oak_log" is not done yet: no result of your steps shows every part of it done. Send the step that does that part now. If that part cannot be done, answer give_up with the reason: whoever asked hears it.`,
  );
  assert.equal(doneWithPartLeftSendBack("give Steve 2 oak_log", true, resent), null);
  assert.equal(doneWithPartLeftSendBack("give Steve 2 oak_log", false, new Set()), null);
  assert.equal(doneWithPartLeftSendBack("give Steve 2 oak_log", undefined, new Set()), null);
});

test("repeatSendBack keeps its old text and its once-per-label rule", () => {
  const resent = new Set<string>();
  const label = "give 4 oak_log to Tester";
  const last: StepRecord = { step: label, outcome: "done", detail: "gave 4 oak_log" };
  assert.equal(
    repeatSendBack(label, last, resent),
    `"${label}" just succeeded: if the objective is reached, answer done; send it again only if the objective needs it done once more`,
  );
  assert.equal(repeatSendBack(label, last, resent), null);
  // Another step, or a part that goes on, is not a repeat.
  assert.equal(repeatSendBack("give 4 oak_log to Tester", part, new Set()), null);
  assert.equal(repeatSendBack("give 4 oak_log to Tester", { ...last, step: "other" }, new Set()), null);
  // A same-label step that said it goes on is not a repeat (guard: the goesOn test in repeatSendBack).
  assert.equal(repeatSendBack(label, { ...last, goesOn: "stage 2" }, new Set()), null);
});
