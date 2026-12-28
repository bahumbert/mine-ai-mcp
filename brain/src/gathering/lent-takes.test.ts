// What a use of a lent chest leaves on the loan and the board: a grant kept spent, the record of goods left there, and a
// chest found emptier than the yes named (review before the push: chests-runtime S1, chest-asks-brain 1 and 2).
import assert from "node:assert/strict";
import test from "node:test";
import { useContainerOutcomes } from "#src/actions/use-container/contract.ts";
import { stepSchema } from "../actions.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { ChestAsks } from "../relations/chest-asks.ts";
import { ChestBoard, leftToTake, type ChestOp, type ChestPlace } from "../relations/chest-board.ts";
import { LoanPayments } from "../relations/loan-payments.ts";
import { claimWorld, granted, IN_HOUSE } from "../skills/claim-chest-fixtures.test.ts";
import { chestRuntime, GET_ITEM, GRANT, lentBy, place } from "../skills/get-items-chest-fixtures.test.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { runStep } from "../skills.ts";
import type { ItemCount } from "../relations/types.ts";
import { FakeRuntime } from "../testing.ts";
import { useLentChest } from "./lent-takes.ts";

const CHEST = { x: 100, y: 64, z: 0, blockName: "chest" };
const THREE_BREAD = [{ item: "bread", count: 3 }];
/** Ayla's claimed house next to Tester. */
const AYLAS_HOUSE = { owner: "Ayla", kind: "structure" as const, own: false, claimedAt: "2026-12-23T10:00:00.000Z", min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 }, door: null };
const rows = (...remaining: readonly number[]) => remaining.map((left) => ["bread", left, "2099-01-01T00:00:00.000Z"] as const);
const CUT = "Cancelled: the survival reflex took the body.";
/** A withdraw that opened its chest and found no bread in it. */
const EMPTY = useContainerOutcomes.batchIncomplete([{ status: "failed", item: "bread", requested: 3, transferred: 0, error: useContainerOutcomes.unavailable("withdraw", "bread", 0, 3) }]);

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
  /** One stop at Ayla's chest that ended with `error`, the runtime's grant holding `after` of the bread when it ended (none given: as it was). */
  const ran = (moved: readonly ItemCount[], error: string | null, after?: readonly number[], counted?: readonly ItemCount[]) =>
    useLentChest(context, loan, async () => {
      if (after !== undefined) runtime.chestGrantRows = rows(...after);
      return { chest: CHEST, moved, error, ...(counted !== undefined && { counted }) };
    });
  /** From now this bot's row of any chest it opens shows `held` bread. */
  const shows = (held: number) => {
    const query = runtime.queryBotData.bind(runtime);
    const row = ["overworld", "chest", 27, JSON.stringify(held > 0 ? [{ slot: 0, item: "bread", count: held }] : []), "2026-12-25T10:00:00.000Z"] as const;
    runtime.queryBotData = async (sql) => (sql.includes("FROM observed_containers WHERE") ? [row] : query(sql));
  };
  /** One stop at Ayla's chest that moved nothing, the runtime's grant holding `left` of the bread after it. */
  const use = (...left: readonly number[]) => ran([], CUT, left);
  /** One deposit of `count` bread on the put leave, after which this bot's row of the chest shows `held` of it. */
  const put = async (count: number, held: number) => {
    shows(held);
    const moved = [{ item: "bread", count }];
    await ran(moved, null, undefined, moved);
  };
  const left = () => board.left.of({ owner: "Ayla", asker: "Tester", dimension: runtime.snapshot.dimension }).map((cell) => cell.count);
  const open = () => board.loansTo("Tester").length;
  const offer = () => chests.offer([AYLAS_HOUSE], runtime.snapshot, ["bread"], op);
  const withdraws = () => runtime.submitted.filter(({ tool, input }) => tool === "use_container" && input.operation === "withdraw").map(({ input }) => input.x);
  return { runtime, board, chests, loan, context, ran, shows, use, put, left, open, offer, withdraws };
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

/** The counts of each grant written since `from`. */
const written = (runtime: FakeRuntime, from: number) => runtime.chestAccesses.slice(from).flatMap((access) => (access.operation === "grant" ? [access.items.map(({ count }) => count)] : []));
/** A withdraw of 3 bread whose click was not answered: nothing is known to have moved. */
const IN_DOUBT = useContainerOutcomes.batchIncomplete([{ status: "failed", item: "bread", requested: 3, transferred: 0, error: "the server did not answer the click" }]);

test("a use that left the grant spent writes no grant again: not for a chest found emptier, nor for what her new word allowed", async () => {
  for (const after of ["a chest found emptier", "her new word of two"] as const) {
    const emptier = after === "a chest found emptier";
    const { runtime, board, chests, ran, shows, open } = await borrowed(emptier ? { places: [place(100, 8)] } : {});
    if (emptier) shows(1);
    else {
      // Written at the next settle, before the use.
      board.allow("Ayla", "Tester", [{ item: "bread", count: 2 }]);
      runtime.chestGrantRows = rows(2);
      await chests.settle();
    }
    const from = runtime.chestAccesses.length;
    await ran(emptier ? [] : [{ item: "bread", count: 1 }], IN_DOUBT, [0]);
    await chests.settle();

    assert.deepEqual([written(runtime, from), open()], [[], 0], after);
  }
});

test("a use that ends while the board settles still pays my open request, its loan ended before the next look", async () => {
  for (const { how, taken } of [{ how: "all taken", taken: 3 }, { how: "her stop", taken: 3 }, { how: "the rest of the grant kept spent", taken: 2 }]) {
    const { runtime, board, chests, ran, open } = await borrowed();
    const paid: string[] = [];
    const payments = new LoanPayments("Tester", board, (owner, items) => void paid.push(`${owner}: ${items.join(", ")}`));
    payments.look();
    // Fewer than all taken and no row left: the board ends the loan over the rows.
    const use = () => ran([{ item: "bread", count: taken }], null, taken < 3 ? [0] : undefined);
    if (how === "her stop") {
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

    assert.deepEqual(paid, ["Ayla: bread"], how);
  }
});

test("a use takes off the loan what its grant no longer allows, what it moved not taken off twice, with nothing to write", async () => {
  // Two left of the grant: the third bread was taken by the use, or kept spent by a use that moved nothing.
  for (const count of [0, 1]) {
    const { runtime, chests, loan, ran } = await borrowed();
    const from = runtime.chestAccesses.length;

    await ran(count === 0 ? [] : [{ item: "bread", count }], count === 0 ? CUT : null, [2]);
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

test("a leave its lender moved while the spent rows were read is written again, less what was kept spent", async () => {
  const { runtime, board, chests, loan, use, open } = await borrowed();
  const query = runtime.queryBotData.bind(runtime);
  let reads = 0;
  runtime.queryBotData = async (sql) => {
    // The second read of the grant rows is the one after the use.
    if (sql.includes("FROM chest_grants") && ++reads === 2) board.allow("Ayla", "Tester", [{ item: "bread", count: 2 }]);
    return query(sql);
  };
  const from = runtime.chestAccesses.length;

  await use(2);
  runtime.queryBotData = query;
  await chests.settle();

  assert.deepEqual([open(), leftToTake(loan), written(runtime, from)], [1, [{ item: "bread", count: 1 }], [[1]]]);
});

type Ending = "whole" | "cut" | "unconfirmed";
type Mover = "a chest found emptier" | "'6 in all' said during the use" | "'6 in all' said after it" | "a trade's deposit after it";

/**
 * What may still be taken once one use of a lent chest ended and the loan moved. Lent: 8 (a trade's row is a put leave of
 * 16). The use moves 4 (a put: 8) when whole; cut or unconfirmed the runtime keeps them spent and nothing is seen to move.
 */
const SPENT_CASES: readonly (readonly [Mover, Ending, number])[] = [
  // Chest A holds 1 of the 3 the yes named (step one of the same fetch), so B's use asks 4; 1 more stands in a chest too far to walk to.
  ["a chest found emptier", "whole", 1],
  ["a chest found emptier", "cut", 1],
  ["a chest found emptier", "unconfirmed", 1],
  ["'6 in all' said during the use", "whole", 2],
  ["'6 in all' said during the use", "cut", 2],
  ["'6 in all' said during the use", "unconfirmed", 2],
  // Said after it, the word is a new leave: it counts as said, less what is known taken.
  ["'6 in all' said after it", "whole", 2],
  ["'6 in all' said after it", "cut", 6],
  ["'6 in all' said after it", "unconfirmed", 6],
  ["a trade's deposit after it", "whole", 8],
  ["a trade's deposit after it", "cut", 8],
  ["a trade's deposit after it", "unconfirmed", 8],
];

const UNCONFIRMED = { withdraw: useContainerOutcomes.countUnknown(true, "withdraw"), deposit: useContainerOutcomes.countUnknown(true, "deposit") };

/** Runs `then` before the `nth` `use_container` of `operation` reaches the chest. */
function duringUse(runtime: FakeRuntime, operation: string, nth: number, then: () => Promise<void>): void {
  const submit = runtime.submit.bind(runtime);
  let sent = 0;
  runtime.submit = async (tool, input) => {
    if (tool === "use_container" && input.operation === operation && ++sent === nth) await then();
    return submit(tool, input);
  };
}

/** How a use that is not whole ends: nothing moves, and the grant rows are left at `rows`, the reserve spent. */
function breaksOff(runtime: FakeRuntime, ending: Ending, operation: "withdraw" | "deposit", rows: FakeRuntime["chestGrantRows"]): void {
  if (ending === "whole") return;
  const effect = () => { runtime.chestGrantRows = rows; };
  runtime.failNext.use_container = ending === "cut" ? { status: "cancelled", error: CUT, effect } : { error: UNCONFIRMED[operation], effect };
}

const chestsOn = (runtime: FakeRuntime, board: ChestBoard, self: string): ChestAsks =>
  new ChestAsks({ self, board, runtime, grantMinutes: 10, now: monotonicNow, isOnline: () => true, score: async () => {}, log: () => {} });

/** One `get_items` at Ayla's lent chests with its loan moved as `mover` says: the use to watch, and the step. */
function takeCase(mover: Mover, ending: Ending) {
  const emptier = mover === "a chest found emptier";
  const runtime = chestRuntime([]);
  const board = emptier
    // Named with 3, A holds 1.
    ? lentBy(runtime, [place(100, 3), place(200, 4), place(2000, 1)], true, [place(100, 1), place(200, 4), place(2000, 1)])
    : lentBy(runtime, [place(100, 8)]);
  runtime.chestGrantRows = [GRANT("bread", 8)];
  const [operation, nth] = ["withdraw", emptier ? 2 : 1] as const;
  // A's 1 is paid from the grant first.
  const kept = [GRANT("bread", emptier ? 3 : 4)];
  const word = () => void board.allow("Ayla", "Tester", [{ item: "bread", count: 6 }]);
  return { runtime, board, self: "Tester", operation, nth, kept, word, step: GET_ITEM("bread", emptier ? 8 : 4) };
}

/** One `store_items` into Theo's chest under his put leave, which a trade's deposit then takes the grant of. */
function putCase() {
  const world = claimWorld([{ at: IN_HOUSE, holds: {} }], [{ name: "cobblestone", count: 8 }]);
  granted(world.runtime, { cobblestone: 16 });
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of ["Ayla", "Theo"]) board.join(name);
  board.post({ owner: "Theo", asker: "Ayla", op: "put", items: [{ item: "cobblestone", count: 16 }], say: "Room?", postedAt: monotonicNow(), dimension: "minecraft:overworld" });
  board.answer("Theo", "Ayla", { lend: "yes", places: [{ ...IN_HOUSE, blockName: "chest", items: [] }] }, monotonicNow());
  const step = stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }] });
  const word = () => board.holdPut("Theo", "Ayla")();
  return { runtime: world.runtime, board, self: "Ayla", operation: "deposit" as const, nth: 1, kept: [["cobblestone", 8, "2999-01-01T00:00:00.000Z"] as const], word, step };
}

for (const [mover, ending, left] of SPENT_CASES) {
  test(`${mover}, the use ${ending}: ${left} may still be taken or put, and no grant is written while it runs`, async () => {
    const { runtime, board, self, operation, nth, kept, word, step } = mover === "a trade's deposit after it" ? putCase() : takeCase(mover, ending);
    const chests = chestsOn(runtime, board, self);
    await chests.settle();
    const from = runtime.chestAccesses.length;
    let during: readonly (readonly number[])[] = [];
    duringUse(runtime, operation, nth, async () => {
      if (mover === "'6 in all' said during the use") word();
      await chests.settle();
      // Only what the settle of this moment wrote: a leave moved before this use was still to be written.
      during = written(runtime, from);
      breaksOff(runtime, ending, operation, kept);
    });

    await runStep(step, contextFor(runtime, { self, home: () => null, chestBoard: board }));
    if (mover === "'6 in all' said after it" || mover === "a trade's deposit after it") word();
    await chests.settle();

    const loan = board.loansTo(self)[0]!;
    assert.deepEqual([during, leftToTake(loan).map(({ count }) => count), written(runtime, from)], [[], [left], [[left]]]);
  });
}

test("a use that throws keeps spent what it reserved, and lets the grant be written again", async () => {
  const { runtime, board, chests, loan, context, open } = await borrowed();
  await assert.rejects(useLentChest(context, loan, async () => {
    runtime.chestGrantRows = rows(1);
    throw new Error("the runtime is gone");
  }), /the runtime is gone/u);
  await chests.settle();
  assert.deepEqual([open(), leftToTake(loan)], [1, [{ item: "bread", count: 1 }]]);

  const from = runtime.chestAccesses.length;
  board.allow("Ayla", "Tester", [{ item: "bread", count: 2 }]);
  await chests.settle();

  assert.deepEqual(written(runtime, from), [[2]]);
});

test("her stop during a use is revoked at once, not held for the use", async () => {
  const { runtime, board, chests, loan, context } = await borrowed();

  await useLentChest(context, loan, async () => {
    board.stop("Ayla", "Tester");
    await chests.settle();
    assert.equal(runtime.chestAccesses.at(-1)?.operation, "revoke");
    return { chest: place(100, 3), moved: [], error: CUT };
  });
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
    const { board, loan, ran, shows } = await borrowed({ op: "put", places: [{ ...CHEST, items: [] }] });
    shows(held);

    await ran([], EMPTY);

    assert.deepEqual(loan.ask.answer?.lend === "yes" && loan.ask.answer.places.map(({ x }) => x), [100], `${held} bread seen`);
    assert.deepEqual(board.takeReports("Ayla").map(({ contents }) => contents.map(({ count }) => count)), [held > 0 ? [held] : []]);
  }
});

test("goods left in a chest that is gone are no longer kept as left: no ask back walks to it", async () => {
  const { board, loan, ran, put, left } = await borrowed({ op: "put", places: [{ ...CHEST, items: [] }] });
  await put(3, 3);
  assert.deepEqual(left(), [3]);

  await ran([], useContainerOutcomes.unsupportedBlock("air"));

  assert.deepEqual(left(), []);
  assert.equal(board.left.covers(loan.ask, [{ item: "bread", count: 1 }]), false);
});

test("a lent chest holding less than the yes named is lowered to what it holds, the other chest still lent", async () => {
  const { board, loan, ran, shows } = await borrowed({ places: [place(100, 2), place(200, 1)] });
  shows(1);

  await ran([], EMPTY);

  assert.deepEqual(loan.ask.answer?.lend === "yes" && loan.ask.answer.places.map(({ x, items }) => [x, items[0]!.count]), [[100, 1], [200, 1]]);
  assert.deepEqual(leftToTake(loan), [{ item: "bread", count: 2 }]);
  assert.equal(board.takeReports("Ayla").length, 1);
});

test("a lent chest that is gone is dropped from the loan, and nothing is told of it", async () => {
  for (const op of ["take", "put"] as const) {
    const { board, loan, ran } = await borrowed({ op, places: [place(100, 8), place(200, 1)] });

    await ran([], useContainerOutcomes.unsupportedBlock("air"));

    assert.deepEqual(loan.ask.answer?.lend === "yes" && loan.ask.answer.places.map(({ x }) => x), [200], op);
    assert.deepEqual(leftToTake(loan), [{ item: "bread", count: op === "take" ? 1 : 3 }], op);
    assert.deepEqual(board.takeReports("Ayla"), [], op);
  }
});

test("a loan lowered to nothing, its one chest gone: the next settle revokes its grant and its owner is offered again", async () => {
  const { runtime, chests, ran, open, offer } = await borrowed({ places: [place(100, 8)] });
  const from = runtime.chestAccesses.length;

  await ran([], useContainerOutcomes.unsupportedBlock("air"));
  assert.equal(offer(), undefined, "the loan still stands until it is settled");
  await chests.settle();

  assert.deepEqual([runtime.chestAccesses.slice(from).map(({ operation }) => operation), open(), offer()?.owner], [["revoke"], 0, "Ayla"]);
});

test("a stop that never opened the chest leaves the loan and its chests as they were", async () => {
  const { board, loan, ran, shows } = await borrowed({ places: [place(100, 8)] });
  shows(0);

  for (const error of [CUT, useContainerOutcomes.countUnknown(true, "withdraw"), useContainerOutcomes.routeStopped("no path")]) {
    await ran([], error);
  }

  assert.deepEqual(loan.ask.answer?.lend === "yes" && loan.ask.answer.places, [place(100, 8)]);
  assert.deepEqual([leftToTake(loan), board.takeReports("Ayla")], [THREE_BREAD, []]);
});
