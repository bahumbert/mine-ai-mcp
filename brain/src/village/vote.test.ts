import assert from "node:assert/strict";
import test from "node:test";
import { needsVote, tally } from "./vote.ts";

test("a vote with nobody asked is silent, before and at the deadline", () => {
  assert.equal(tally(0, 0, 0, false), "silent");
  assert.equal(tally(0, 0, 0, true), "silent");
});

test("the spec's named counts: passed or refused at once, or only at the deadline", () => {
  const named = [
    { asked: 3, yes: 1, no: 0, over: false, result: null },
    { asked: 3, yes: 1, no: 0, over: true, result: "passed" },
    { asked: 2, yes: 1, no: 1, over: false, result: "refused" },
    { asked: 2, yes: 1, no: 1, over: true, result: "refused" },
    { asked: 4, yes: 2, no: 2, over: false, result: "refused" },
    { asked: 5, yes: 3, no: 0, over: false, result: "passed" },
  ] as const;
  for (const { asked, yes, no, over, result } of named) {
    assert.equal(tally(asked, yes, no, over), result, `asked ${asked}, yes ${yes}, no ${no}, ${over ? "at" : "before"} the deadline`);
  }
});

test("every count of 1 to 5 voters: before the deadline passed on more than half yes, refused on at least half no; at it, yes > no, silent with no answer", () => {
  for (let asked = 1; asked <= 5; asked += 1) {
    for (let yes = 0; yes <= asked; yes += 1) {
      for (let no = 0; yes + no <= asked; no += 1) {
        const before = 2 * yes > asked ? "passed" : 2 * no >= asked ? "refused" : null;
        assert.equal(tally(asked, yes, no, false), before, `asked ${asked}, yes ${yes}, no ${no}, before the deadline`);
        const after = yes + no === 0 ? "silent" : yes > no ? "passed" : "refused";
        assert.equal(tally(asked, yes, no, true), after, `asked ${asked}, yes ${yes}, no ${no}, at the deadline`);
      }
    }
  }
});

test("an early result is the result of every way of filling in the missing answers, then the deadline", () => {
  for (let asked = 1; asked <= 5; asked += 1) {
    for (let yes = 0; yes <= asked; yes += 1) {
      for (let no = 0; yes + no <= asked; no += 1) {
        const early = tally(asked, yes, no, false);
        if (early === null) continue;
        const missing = asked - yes - no;
        for (let fillYes = 0; fillYes <= missing; fillYes += 1) {
          const fillNo = missing - fillYes;
          assert.equal(tally(asked, yes + fillYes, no + fillNo, true), early, `asked ${asked}, yes ${yes}, no ${no}, filled ${fillYes} yes ${fillNo} no`);
        }
      }
    }
  }
});

test("a village of two members needs no vote, a village of three does", () => {
  assert.equal(needsVote(2), false);
  assert.equal(needsVote(3), true);
});
