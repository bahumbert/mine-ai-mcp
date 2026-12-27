// Who stood near at each gain of one action of mine, and whom its goods that were not mine go to.
import assert from "node:assert/strict";
import test from "node:test";
import { OwnTakings } from "./own-takings.ts";

/** One gather: each gain is how much came in and who stood near then; the action answers it brought `brought` of them all. */
function gather(gains: readonly (readonly [number, readonly string[]])[], brought: number) {
  const takings = new OwnTakings();
  const answered = takings.begin([{ item: "cobblestone", count: Infinity }], []);
  let total = 0;
  for (const [count, near] of gains) {
    total += count;
    takings.ofGain("cobblestone", count, 0, new Set(near));
  }
  answered([{ item: "cobblestone", count: brought }], [{ name: "cobblestone", count: total, families: [] }]);
  return takings;
}

/** What was not mine: how many, the likely payers, and everybody who was near. */
const notMine = (takings: OwnTakings): [number, string[], string[]][] =>
  takings.takeBack().map((n) => [n.count, [...n.likely].sort(), [...n.near].sort()]);

test("goods that were not mine: the players whose own gains together hold them are the likely payers, everybody near at any gain is kept", () => {
  for (const [name, gains, brought, expected] of [
    ["a partner who came late", [[8, ["a"]], [1, ["b"]], [1, ["b"]]], 2, [8, ["a"], ["a", "b"]]],
    ["3 and 2 do not hold 6", [[8, ["a"]], [3, ["b"]], [2, ["b"]]], 7, [6, ["a"], ["a", "b"]]],
    ["two players large enough", [[3, ["a"]], [8, ["b"]]], 8, [3, ["a", "b"], ["a", "b"]]],
    ["a gain of 4 holds 4", [[4, ["a"]], [1, ["b"]]], 1, [4, ["a"], ["a", "b"]]],
    ["nobody's gains hold 4, one being 3", [[3, ["a"]], [1, ["b"]]], 0, [4, [], ["a", "b"]]],
    ["a large gain with nobody near is nobody's", [[8, []], [8, ["a"]], [1, ["b"]]], 9, [8, ["a"], ["a", "b"]]],
    ["no likely payer: all who were near", [[8, []], [1, ["b"]]], 1, [8, [], ["b"]]],
    ["each player's gains are added up, whoever else stood there", [[8, ["a", "b"]], [8, ["b", "a"]], [1, ["c"]]], 9, [8, ["a", "b"], ["a", "b", "c"]]],
    ["the payer's parts beside a bystander at one of them", [[8, ["a"]], [3, ["b"]], [2, ["a", "b"]]], 8, [5, ["a", "b"], ["a", "b"]]],
    ["a second payer's part is not dropped", [[8, ["a"]], [3, ["b"]], [2, ["c"]]], 8, [5, ["a"], ["a", "b", "c"]]],
  ] as const) {
    assert.deepEqual(notMine(gather(gains, brought)), [expected], name);
  }
});

test("goods of a running action may be anyone's who stood near at one of its gains, a small later one too", () => {
  const takings = new OwnTakings();
  takings.begin([{ item: "cobblestone", count: Infinity }], []);
  takings.ofGain("cobblestone", 8, 0, new Set(["a"]));
  takings.ofGain("cobblestone", 1, 0, new Set(["b"]));
  assert.deepEqual(["a", "b", "c"].map((player) => takings.mayBe("cobblestone", player)), [true, true, false]);
});
