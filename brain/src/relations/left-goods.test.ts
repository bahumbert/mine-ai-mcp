// What each asker left in another's chest (plan 2026-12-23-collab-s2a-chests-a2 Task 33a): raised by a put, lowered by a
// take or by a newer sight of the chest.
import assert from "node:assert/strict";
import test from "node:test";
import { ChestBoard } from "./chest-board.ts";
import { LeftGoods, type Pair } from "./left-goods.ts";

const PAIR: Pair = { owner: "Bo", asker: "Ayla", dimension: "overworld" };
const AT = "2026-12-27T10:00:00.000Z";
const NEWER = "2026-12-27T10:00:01.000Z";
const chest = (x: number) => ({ x, y: 64, z: 0, blockName: "chest" });
const cobble = (count: number) => [{ item: "cobblestone", count }];
const counts = (left: LeftGoods, pair: Pair = PAIR) => left.of(pair).map(({ x, count }) => [x, count]);
const seen = (x: number, held: number, observedAt: string) => ({ ...chest(x), slotCount: 27, usedSlots: 1, items: held > 0 ? cobble(held) : [], observedAt });

/** Ayla put 3 cobblestone into Bo's chest at 1 and 2 into the one at 2. */
function leftAtBos(): LeftGoods {
  const left = new LeftGoods();
  left.put(PAIR, chest(1), cobble(3), AT);
  left.put(PAIR, chest(2), cobble(2), AT);
  return left;
}

test("puts add up per chest, and two askers, two owners and two dimensions are kept apart", () => {
  const left = leftAtBos();
  left.put({ ...PAIR, owner: "bo", asker: "AYLA" }, chest(1), cobble(1), NEWER);
  left.put({ ...PAIR, asker: "Theo" }, chest(1), cobble(7), AT);
  left.put({ ...PAIR, owner: "Cy" }, chest(9), cobble(5), AT);
  left.put({ ...PAIR, dimension: "the_nether" }, chest(1), cobble(6), AT);
  assert.deepEqual(counts(left), [[1, 4], [2, 2]]);
  assert.deepEqual(left.by("Ayla", "minecraft:overworld").map(({ owner, x, count }) => [owner, x, count]), [["Bo", 1, 4], ["Bo", 2, 2], ["Cy", 9, 5]]);
});

test("a take lowers the chest taken from first, then the item's other chests, never under 0", () => {
  const rows = [
    { at: 2, gave: 1, left: [[1, 3], [2, 1]] },
    { at: 2, gave: 3, left: [[1, 2]] },
    { at: 8, gave: 4, left: [[2, 1]] },
    { at: 1, gave: 9, left: [] },
  ];
  for (const row of rows) {
    const left = leftAtBos();
    left.took(PAIR, chest(row.at), cobble(row.gave));
    assert.deepEqual(counts(left), row.left, `${row.gave} at ${row.at}`);
  }
});

test("only a sight of the chest newer than the put lowers what is left there", () => {
  const rows = [
    { name: "an older record that shows none", sight: seen(1, 0, "2026-12-27T09:00:00.000Z"), left: [[1, 3], [2, 2]] },
    { name: "the put's own record", sight: seen(1, 0, AT), left: [[1, 3], [2, 2]] },
    { name: "a newer one that holds 2", sight: seen(1, 2, NEWER), left: [[1, 2], [2, 2]] },
    { name: "a newer one that holds 10", sight: seen(1, 10, NEWER), left: [[1, 3], [2, 2]] },
    { name: "a newer one that holds none", sight: seen(1, 0, NEWER), left: [[2, 2]] },
    { name: "another chest", sight: seen(5, 0, NEWER), left: [[1, 3], [2, 2]] },
  ];
  for (const { name, sight, left: after } of rows) {
    const left = leftAtBos();
    left.seen(PAIR, [sight]);
    assert.deepEqual(counts(left), after, name);
  }
});

test("a yes to an ask back names no more of each than asked, chest by chest", () => {
  const left = leftAtBos();
  const at = (count: number) => left.places(PAIR, cobble(count)).map(({ x, items }) => [x, items[0]!.count]);
  assert.deepEqual([at(2), at(3), at(4), at(5)], [[[1, 2]], [[1, 3]], [[1, 3], [2, 1]], [[1, 3], [2, 2]]]);
});

test("an ask is one back when each asked count is at most what is left in its dimension", () => {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.left.put(PAIR, chest(1), cobble(3), AT);
  const asked = (items = cobble(3), more: { readonly op?: "put"; readonly dimension?: string } = {}) => {
    board.post({ owner: "bo", asker: "ayla", items, say: "?", postedAt: 0, dimension: more.dimension ?? "overworld", ...(more.op !== undefined && { op: more.op }) });
    return board.ask("Bo", "Ayla")?.back === true;
  };
  assert.deepEqual([asked(cobble(2)), asked(cobble(3)), asked(cobble(4))], [true, true, false]);
  assert.equal(asked([...cobble(3), { item: "bread", count: 1 }]), false);
  assert.equal(asked(cobble(3), { op: "put" }), false);
  assert.equal(asked(cobble(3), { dimension: "the_nether" }), false);
});

test("a take of a loan lowers what is left, and the asker leaving the brain keeps it", () => {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Ayla");
  board.left.put(PAIR, chest(1), cobble(3), AT);
  board.post({ owner: "Bo", asker: "Ayla", items: cobble(3), say: "?", postedAt: 0, dimension: "overworld" });
  board.answer("Bo", "Ayla", { lend: "yes", places: [] }, 0);
  board.took(board.loansTo("Ayla")[0]!, cobble(2), { position: chest(1), at: NEWER });
  board.leave("Ayla");
  assert.deepEqual(counts(board.left), [[1, 1]]);
});
