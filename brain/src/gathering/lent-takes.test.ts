// What a use of a lent chest leaves on the loan and the board: a grant kept spent, the record of goods left there, and a
// chest found emptier than the yes named (review before the push: chests-runtime S1, chest-asks-brain 1 and 2).
import assert from "node:assert/strict";
import test from "node:test";
import { useContainerOutcomes } from "#src/actions/use-container/contract.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { ChestAsks } from "../relations/chest-asks.ts";
import { ChestBoard, leftToTake, type ChestOp, type ChestPlace } from "../relations/chest-board.ts";
import { LoanPayments } from "../relations/loan-payments.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { recordLoanUse } from "./lent-takes.ts";

const CHEST = { x: 100, y: 64, z: 0, blockName: "chest" };
const THREE_BREAD = [{ item: "bread", count: 3 }];
/** Ayla's claimed house next to Tester. */
const AYLAS_HOUSE = { owner: "Ayla", kind: "structure" as const, own: false, claimedAt: "2026-12-23T10:00:00.000Z", min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 }, door: null };
const rows = (...remaining: readonly number[]) => remaining.map((left) => ["bread", left, "2099-01-01T00:00:00.000Z"] as const);
const CUT = "Cancelled: the survival reflex took the body.";
/** A withdraw that opened its chest and found no bread in it. */
const EMPTY = useContainerOutcomes.batchIncomplete([{ status: "failed", item: "bread", requested: 3, transferred: 0, error: useContainerOutcomes.unavailable("withdraw", "bread", 0, 3) }]);
const place = (x: number, held: number): ChestPlace => ({ ...CHEST, x, items: [{ item: "bread", count: held }] });

interface Borrowing {
  /** "put": to keep them in her chest. */
  readonly op?: ChestOp;
  /** Whether the loan's grant has been written to the runtime. */
  readonly written?: boolean;
  /** Ayla is a player, who lends in chat. */
  readonly player?: boolean;
  /** The chests her yes names. */
  readonly places?: readonly ChestPlace[];
}

/** Tester with Ayla's yes for 3 bread, and what a use of her chest does with it. */
async function borrowed({ op = "take", written = true, player = false, places = [] }: Borrowing = {}) {
  const runtime = new FakeRuntime();
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  if (!player) board.join("Ayla");
  board.join("Tester");
  board.post({ owner: "Ayla", asker: "Tester", ...(op === "put" && { op }), ...(player && { player }), items: THREE_BREAD, say: "Please?", postedAt: monotonicNow(), dimension: runtime.snapshot.dimension });
  board.answer("Ayla", "Tester", { lend: "yes", places }, monotonicNow());
  const chests = new ChestAsks({ self: "Tester", board, runtime, grantMinutes: 10, now: monotonicNow, isOnline: () => true, score: async () => {}, log: () => {} });
  runtime.chestGrantRows = rows(3);
  if (written) await chests.settle();
  const loan = board.loansTo("Tester")[0]!;
  const context = contextFor(runtime, { self: "Tester", chestBoard: board });
  /** From now this bot's row of any chest it opens shows `held` bread. */
  const shows = (held: number) => {
    const query = runtime.queryBotData.bind(runtime);
    const row = ["overworld", "chest", 27, JSON.stringify(held > 0 ? [{ slot: 0, item: "bread", count: held }] : []), "2026-12-25T10:00:00.000Z"] as const;
    runtime.queryBotData = async (sql) => (sql.includes("FROM observed_containers WHERE") ? [row] : query(sql));
  };
  /** One stop at Ayla's chest that moved nothing, the runtime's grant holding `left` of the bread after it. */
  const use = async (...left: readonly number[]) => {
    runtime.chestGrantRows = rows(...left);
    await recordLoanUse(context, loan, CHEST, [], CUT);
  };
  /** One deposit of `count` bread on the put leave, after which this bot's row of the chest shows `held` of it. */
  const put = async (count: number, held: number) => {
    shows(held);
    const moved = [{ item: "bread", count }];
    await recordLoanUse(context, loan, CHEST, moved, null, moved);
  };
  const left = () => board.left.of({ owner: "Ayla", asker: "Tester", dimension: runtime.snapshot.dimension }).map((cell) => cell.count);
  const open = () => board.loansTo("Tester").length;
  const offer = () => chests.offer([AYLAS_HOUSE], runtime.snapshot, ["bread"], op);
  const withdraws = () => runtime.submitted.filter(({ tool, input }) => tool === "use_container" && input.operation === "withdraw").map(({ input }) => input.x);
  return { runtime, board, chests, loan, context, shows, use, put, left, open, offer, withdraws };
}

for (const player of [false, true]) {
  test(`a second put into a chest its ${player ? "player " : ""}owner had emptied: no more is kept as left than the chest holds now`, async () => {
    const { put, left } = await borrowed({ op: "put", player });
    await put(10, 10);
    assert.deepEqual(left(), [10]);

    await put(2, 2);

    assert.deepEqual(left(), [2]);
  });
}

for (const op of ["take", "put"] as const) {
  test(`a ${op} a reflex cut, its whole grant spent and nothing moved: the loan is over, so its owner can be asked again`, async () => {
    const { chests, use, open, offer } = await borrowed({ op });
    assert.equal(offer(), undefined, "an open loan offers no ask");

    await use(0);
    await chests.settle();

    assert.equal(open(), 0);
    assert.equal(offer()?.owner, "Ayla");
  });
}

test("a loan stays while its grant still allows something, while its grant is not written yet, and when the rows cannot be read", async () => {
  const allows = await borrowed();
  await allows.use(1);
  const unwritten = await borrowed({ written: false });
  // The spent rows of an earlier grant of the same owner.
  await unwritten.use(0);
  const unread = await borrowed();
  await unread.use();
  for (const { chests } of [allows, unwritten, unread]) await chests.settle();
  assert.deepEqual([allows.open(), unwritten.open(), unread.open()], [1, 1, 1]);
});

test("a use that leaves its grant spent pays my open request at the next look, before its loan is ended", async () => {
  for (const count of [3, 2]) {
    const { runtime, board, chests, loan, context, open } = await borrowed();
    const paid: string[] = [];
    const payments = new LoanPayments("Tester", board, (owner, items) => void paid.push(`${owner}: ${items.join(", ")}`));
    payments.look();
    runtime.chestGrantRows = rows(0);

    await recordLoanUse(context, loan, CHEST, [{ item: "bread", count }], null);
    // The agent's poll: what moved pays, then the loans are settled.
    payments.look();
    await chests.settle();

    assert.deepEqual([paid, open()], [["Ayla: bread"], 0], `${count} of 3 taken`);
  }
});

/** The counts of each grant written since `from`. */
const written = (runtime: FakeRuntime, from: number) => runtime.chestAccesses.slice(from).flatMap((access) => (access.operation === "grant" ? [access.items.map(({ count }) => count)] : []));
/** A withdraw of 3 bread whose click was not answered: nothing is known to have moved. */
const IN_DOUBT = useContainerOutcomes.batchIncomplete([{ status: "failed", item: "bread", requested: 3, transferred: 0, error: "the server did not answer the click" }]);

test("a lent chest found emptier after a use that left the grant spent: no grant is written again", async () => {
  const { runtime, chests, loan, context, shows, open } = await borrowed({ places: [place(100, 8)] });
  const from = runtime.chestAccesses.length;
  runtime.chestGrantRows = rows(0);
  shows(1);

  await recordLoanUse(context, loan, CHEST, [], IN_DOUBT);
  await chests.settle();

  assert.deepEqual([written(runtime, from), open()], [[], 0]);
});

test("a use whose runtime kept part of the grant spent writes again no more than the grant still allows", async () => {
  const { runtime, board, chests, loan, context, open } = await borrowed();
  // Her new word: two in all, written at the next settle.
  board.allow("Ayla", "Tester", [{ item: "bread", count: 2 }]);
  runtime.chestGrantRows = rows(2);
  await chests.settle();
  const from = runtime.chestAccesses.length;
  runtime.chestGrantRows = rows(0);

  await recordLoanUse(context, loan, CHEST, [{ item: "bread", count: 1 }], IN_DOUBT);
  await chests.settle();

  assert.deepEqual([written(runtime, from), open()], [[], 0]);
});

test("a use that ends while the board settles still pays my open request, its loan ended before the next look", async () => {
  for (const stopped of [false, true]) {
    const { runtime, board, chests, loan, context, open } = await borrowed();
    const paid: string[] = [];
    const payments = new LoanPayments("Tester", board, (owner, items) => void paid.push(`${owner}: ${items.join(", ")}`));
    payments.look();
    const use = () => recordLoanUse(context, loan, CHEST, [{ item: "bread", count: 3 }], null);
    if (stopped) {
      // Her stop's revoke is going when the use ends: the settle then ends the loan with no look in between.
      board.stop("Ayla", "Tester");
      const send = runtime.chestAccess.bind(runtime);
      runtime.chestAccess = async (access) => (await use(), send(access));
      await chests.settle();
    } else {
      await use();
      await chests.settle();
    }
    assert.equal(open(), 0);

    payments.look();
    payments.look();

    assert.deepEqual(paid, ["Ayla: bread"], stopped ? "her stop" : "all taken");
  }
});

test("a use takes off the loan what its grant no longer allows, what it moved not taken off twice, with nothing to write", async () => {
  // Two left of the grant: the third bread was taken by the use, or kept spent by a use that moved nothing.
  for (const count of [0, 1]) {
    const { runtime, chests, loan, context } = await borrowed();
    const from = runtime.chestAccesses.length;
    runtime.chestGrantRows = rows(2);

    await recordLoanUse(context, loan, CHEST, count === 0 ? [] : [{ item: "bread", count }], count === 0 ? CUT : null);
    await chests.settle();

    assert.deepEqual([written(runtime, from), leftToTake(loan)], [[], [{ item: "bread", count: 2 }]], `${count} moved`);
  }
});

test("a use while a trade holds the put grant of its owner reads that trade's rows: the leave is not lowered by them", async () => {
  const { board, loan, use } = await borrowed({ op: "put" });
  board.holdPut("Ayla", "Tester");

  await use(0);

  assert.deepEqual(leftToTake(loan), THREE_BREAD);
});

test("a leave its lender moved while the spent rows were read is written again, not ended", async () => {
  const { runtime, board, chests, loan, use, open } = await borrowed();
  const query = runtime.queryBotData.bind(runtime);
  runtime.queryBotData = async (sql) => {
    board.allow("Ayla", "Tester", [{ item: "bread", count: 2 }]);
    return query(sql);
  };

  await use(0);
  runtime.queryBotData = query;
  await chests.settle();

  assert.deepEqual([open(), leftToTake(loan)], [1, [{ item: "bread", count: 2 }]]);
});

test("a lent chest found empty is told to its owner and taken off the loan: no fetch walks there again", async () => {
  const { runtime, board, chests, loan, context, shows, withdraws, offer } = await borrowed({ places: [place(100, 8)] });
  shows(0);
  runtime.failNext.use_container = { error: EMPTY };

  for (let fetch = 0; fetch < 3; fetch += 1) await runStep({ skill: "get_items", items: THREE_BREAD }, context);

  assert.deepEqual(withdraws(), [100]);
  assert.deepEqual(board.takeReports("Ayla").map(({ position, contents }) => [position.x, contents]), [[100, []]]);
  assert.deepEqual(leftToTake(loan), []);
  await chests.settle();
  assert.equal(offer()?.owner, "Ayla");
});

test("a chest a put leave names is not dropped for what it holds: that says nothing of its room", async () => {
  for (const held of [0, 5]) {
    const { board, loan, context, shows } = await borrowed({ op: "put", places: [{ ...CHEST, items: [] }] });
    shows(held);

    await recordLoanUse(context, loan, CHEST, [], EMPTY);

    assert.deepEqual(loan.ask.answer?.lend === "yes" && loan.ask.answer.places.map(({ x }) => x), [100], `${held} bread seen`);
    assert.deepEqual(board.takeReports("Ayla").map(({ contents }) => contents.map(({ count }) => count)), [held > 0 ? [held] : []]);
  }
});

test("goods left in a chest that is gone are no longer kept as left: no ask back walks to it", async () => {
  const { board, loan, context, put, left } = await borrowed({ op: "put", places: [{ ...CHEST, items: [] }] });
  await put(3, 3);
  assert.deepEqual(left(), [3]);

  await recordLoanUse(context, loan, CHEST, [], useContainerOutcomes.unsupportedBlock("air"));

  assert.deepEqual(left(), []);
  assert.equal(board.left.covers(loan.ask, [{ item: "bread", count: 1 }]), false);
});

test("a lent chest holding less than the yes named is lowered to what it holds, the other chest still lent", async () => {
  const { board, loan, context, shows } = await borrowed({ places: [place(100, 2), place(200, 1)] });
  shows(1);

  await recordLoanUse(context, loan, CHEST, [], EMPTY);

  assert.deepEqual(loan.ask.answer?.lend === "yes" && loan.ask.answer.places.map(({ x, items }) => [x, items[0]!.count]), [[100, 1], [200, 1]]);
  assert.deepEqual(leftToTake(loan), [{ item: "bread", count: 2 }]);
  assert.equal(board.takeReports("Ayla").length, 1);
});

test("a lent chest that is gone is dropped from the loan, and nothing is told of it", async () => {
  for (const op of ["take", "put"] as const) {
    const { board, loan, context } = await borrowed({ op, places: [place(100, 8), place(200, 1)] });

    await recordLoanUse(context, loan, CHEST, [], useContainerOutcomes.unsupportedBlock("air"));

    assert.deepEqual(loan.ask.answer?.lend === "yes" && loan.ask.answer.places.map(({ x }) => x), [200], op);
    assert.deepEqual(leftToTake(loan), [{ item: "bread", count: op === "take" ? 1 : 3 }], op);
    assert.deepEqual(board.takeReports("Ayla"), [], op);
  }
});

test("a loan lowered to nothing, its one chest gone: the next settle revokes its grant and its owner is offered again", async () => {
  const { runtime, chests, loan, context, open, offer } = await borrowed({ places: [place(100, 8)] });
  const from = runtime.chestAccesses.length;

  await recordLoanUse(context, loan, CHEST, [], useContainerOutcomes.unsupportedBlock("air"));
  assert.equal(offer(), undefined, "the loan still stands until it is settled");
  await chests.settle();

  assert.deepEqual([runtime.chestAccesses.slice(from).map(({ operation }) => operation), open(), offer()?.owner], [["revoke"], 0, "Ayla"]);
});

test("a stop that never opened the chest leaves the loan and its chests as they were", async () => {
  const { board, loan, context, shows } = await borrowed({ places: [place(100, 8)] });
  shows(0);

  for (const error of [CUT, useContainerOutcomes.countUnknown(true, "withdraw"), useContainerOutcomes.routeStopped("no path")]) {
    await recordLoanUse(context, loan, CHEST, [], error);
  }

  assert.deepEqual(loan.ask.answer?.lend === "yes" && loan.ask.answer.places, [place(100, 8)]);
  assert.deepEqual([leftToTake(loan), board.takeReports("Ayla")], [THREE_BREAD, []]);
});
