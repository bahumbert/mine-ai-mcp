// What a use of a lent chest leaves on the loan when the runtime kept its grant spent (review before the push, chests-runtime S1).
import assert from "node:assert/strict";
import test from "node:test";
import { monotonicNow } from "../monotonic-clock.ts";
import { ChestAsks } from "../relations/chest-asks.ts";
import { ChestBoard, type ChestOp } from "../relations/chest-board.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { recordLoanUse } from "./lent-takes.ts";

const CHEST = { x: 100, y: 64, z: 0, blockName: "chest" };
const THREE_BREAD = [{ item: "bread", count: 3 }];
/** Ayla's claimed house next to Tester. */
const AYLAS_HOUSE = { owner: "Ayla", kind: "structure" as const, own: false, claimedAt: "2026-12-23T10:00:00.000Z", min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 }, door: null };
const rows = (...remaining: readonly number[]) => remaining.map((left) => ["bread", left, "2099-01-01T00:00:00.000Z"] as const);
const CUT = "Cancelled: the survival reflex took the body.";

/** Tester with Ayla's yes for 3 bread (`op` "put": to keep them in her chest), its grant written unless `written` is false. */
async function borrowed(op: ChestOp = "take", written = true, player = false) {
  const runtime = new FakeRuntime();
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  if (!player) board.join("Ayla");
  board.join("Tester");
  board.post({ owner: "Ayla", asker: "Tester", ...(op === "put" && { op }), ...(player && { player }), items: THREE_BREAD, say: "Please?", postedAt: monotonicNow(), dimension: runtime.snapshot.dimension });
  board.answer("Ayla", "Tester", { lend: "yes", places: [] }, monotonicNow());
  const chests = new ChestAsks({ self: "Tester", board, runtime, grantMinutes: 10, now: monotonicNow, isOnline: () => true, score: async () => {}, log: () => {} });
  if (written) await chests.settle();
  const [loan] = board.loansTo("Tester");
  const context = contextFor(runtime, { self: "Tester", chestBoard: board });
  /** One stop at Ayla's chest that moved nothing, the runtime's grant holding `left` of the bread after it. */
  const use = async (...left: readonly number[]) => {
    runtime.chestGrantRows = rows(...left);
    await recordLoanUse(context, loan!, CHEST, [], CUT);
  };
  const open = () => board.loansTo("Tester").length;
  const offer = () => chests.offer([AYLAS_HOUSE], runtime.snapshot, ["bread"], op);
  /** One deposit of `count` bread on the put leave, after which this bot's row of the chest shows `held` of it. */
  const put = async (count: number, held: number) => {
    const query = runtime.queryBotData.bind(runtime);
    const row = ["overworld", "chest", 27, JSON.stringify([{ slot: 0, item: "bread", count: held }]), "2026-12-25T10:00:00.000Z"] as const;
    runtime.queryBotData = async (sql) => (sql.includes("FROM observed_containers WHERE") ? [row] : query(sql));
    const moved = [{ item: "bread", count }];
    await recordLoanUse(context, loan!, CHEST, moved, null, moved);
  };
  const left = () => board.left.of({ owner: "Ayla", asker: "Tester", dimension: runtime.snapshot.dimension }).map((cell) => cell.count);
  return { use, put, left, open, offer };
}

for (const player of [false, true]) {
  test(`a second put into a chest its ${player ? "player " : ""}owner had emptied: no more is kept as left than the chest holds now`, async () => {
    const { put, left } = await borrowed("put", true, player);
    await put(10, 10);
    assert.deepEqual(left(), [10]);

    await put(2, 2);

    assert.deepEqual(left(), [2]);
  });
}

for (const op of ["take", "put"] as const) {
  test(`a ${op} a reflex cut, its whole grant spent and nothing moved: the loan is over, so its owner can be asked again`, async () => {
    const { use, open, offer } = await borrowed(op);
    assert.equal(offer(), undefined, "an open loan offers no ask");

    await use(0);

    assert.equal(open(), 0);
    assert.equal(offer()?.owner, "Ayla");
  });
}

test("a loan stays while its grant still allows something, while its grant is not written yet, and when the rows cannot be read", async () => {
  const allows = await borrowed();
  await allows.use(1);
  const unwritten = await borrowed("take", false);
  // The spent rows of an earlier grant of the same owner.
  await unwritten.use(0);
  const unread = await borrowed();
  await unread.use();
  assert.deepEqual([allows.open(), unwritten.open(), unread.open()], [1, 1, 1]);
});
