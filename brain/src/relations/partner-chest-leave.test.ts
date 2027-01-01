// A trade's side left in the partner's chest beside a leave the partner gave in chat to keep things there (plan
// 2026-12-23-collab-s2a-chests-a2 Task 25): the two grants share one row of the runtime, so neither may end the other.
import assert from "node:assert/strict";
import test from "node:test";
import type { ChestAccess } from "../runtime-side-calls.ts";
import { ChestAsks } from "./chest-asks.ts";
import { ChestBoard, type ChestOp } from "./chest-board.ts";
import { chestAt, walkedOff } from "./partner-chest-fixtures.test.ts";
import type { ItemCount } from "./types.ts";

const COBBLE: ItemCount[] = [{ item: "cobblestone", count: 5 }];
/** The same item as the trade's side: the trade's grant rows look like the leave's. */
const SAME_AS_SIDE: ItemCount[] = [{ item: "bread", count: 8 }];
const TRADE_GRANT = "grant put 8 bread";
const LEAVE_GRANT = "grant put 5 cobblestone";
const END = "revoke put";
const NOW = 1_000_000;

const said = (access: ChestAccess): string =>
  access.operation === "report" ? "report" : `${access.operation} ${access.kind ?? "take"}${access.operation === "grant" ? ` ${access.items.map(({ item, count }) => `${count} ${item}`).join(" ")}` : ""}`;

/** Finn's give to Ayla by her chest, beside his side of a chest board where Ayla may say yes to him. */
async function finnBeside() {
  const { finn, run } = await walkedOff([chestAt(60)]);
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Finn");
  board.join("Ayla");
  const chests = new ChestAsks({ self: "Finn", board, runtime: finn.runtime, grantMinutes: 10, now: () => NOW, isOnline: () => true, score: async () => {}, log: (line) => finn.lines.push(line) });
  const yes = (items: readonly ItemCount[] = COBBLE, op: ChestOp = "put") => {
    board.post({ owner: "Ayla", asker: "Finn", ...(op === "put" && { op }), items, say: "May I?", postedAt: NOW, dimension: "overworld" });
    board.answer("Ayla", "Finn", { lend: "yes", places: [{ ...chestAt(60), items: [] }] }, NOW);
  };
  /** The give, `during` run while its deposit is in flight; what that starts is awaited after. Returns how the give ended. */
  const trade = async (during: () => unknown = () => {}) => {
    const move = finn.runtime.succeedEffects.use_container!;
    let ran: unknown;
    finn.runtime.succeedEffects.use_container = (input) => {
      ran = during();
      move(input);
    };
    const end = await run(undefined, { chestBoard: board }).then((done) => done.outcome, () => "threw");
    await ran;
    return end;
  };
  const sent = () => finn.runtime.chestAccesses.map(said);
  return { finn, board, chests, yes, trade, sent };
}

test("a yes that lands, a written leave and a stop during the trade's deposit all wait for its end", async () => {
  const rows = [
    { name: "a yes that lands", written: false, stop: false, sent: [TRADE_GRANT, END, LEAVE_GRANT] },
    { name: "a written leave", written: true, stop: false, sent: [LEAVE_GRANT, TRADE_GRANT, END, LEAVE_GRANT] },
    { name: "a stop", written: true, stop: true, sent: [LEAVE_GRANT, TRADE_GRANT, END, END] },
  ];
  for (const row of rows) {
    const h = await finnBeside();
    if (row.written) {
      h.yes();
      await h.chests.settle();
    }
    const end = await h.trade(() => {
      if (!row.written) h.yes();
      if (row.stop) h.board.stop("Ayla", "Finn");
      return h.chests.settle();
    });
    await h.chests.settle();
    await h.chests.settle();
    assert.equal(end, "done", row.name);
    assert.deepEqual(h.sent(), row.sent, row.name);
    assert.equal(h.board.loansTo("Finn").length, row.stop ? 0 : 1, row.name);
  }
});

test("after a trade the leave is written again with what is left of it, and the log says so", async () => {
  const h = await finnBeside();
  h.yes();
  await h.chests.settle();
  h.board.took(h.board.loansTo("Finn")[0]!, [{ item: "cobblestone", count: 2 }]);
  await h.trade();
  await h.chests.settle();
  assert.deepEqual(h.sent(), [LEAVE_GRANT, TRADE_GRANT, END, "grant put 3 cobblestone"]);
  assert.ok(h.finn.lines.includes(`wrote "Ayla"'s leave again after my trade`), h.finn.lines.join("\n"));
});

test("a trade with no leave open writes its own grant and takes it back, nothing else", async () => {
  const h = await finnBeside();
  assert.equal(await h.trade(), "done");
  await h.chests.settle();
  assert.deepEqual(h.sent(), [TRADE_GRANT, END]);
});

test("a leave whose first write threw is written after a trade, at once, though the trade's own rows look like it", async () => {
  const h = await finnBeside();
  h.yes(SAME_AS_SIDE);
  h.finn.runtime.chestAccessFails.push("the bot database is locked");
  await h.chests.settle();
  await h.trade(() => {
    // The trade's rows stay: its revoke is lost.
    h.finn.runtime.chestGrantRows = [["bread", 8, "2999-01-01T00:00:00.000Z"]];
    h.finn.runtime.chestAccessFails.push("the bot database is locked");
  });
  await h.chests.settle();
  assert.deepEqual(h.sent(), [TRADE_GRANT, TRADE_GRANT, END, TRADE_GRANT], "the first of the four is the leave that threw");
});

test("a second trade while the leave is being written again has it written once more", async () => {
  const h = await finnBeside();
  h.yes();
  await h.chests.settle();
  await h.trade();
  const send = h.finn.runtime.chestAccess.bind(h.finn.runtime);
  let reached = (): void => {};
  let answered = (): void => {};
  const sending = new Promise<void>((resolve) => { reached = resolve; });
  const answer = new Promise<void>((resolve) => { answered = resolve; });
  h.finn.runtime.chestAccess = async (access) => {
    const reply = await send(access);
    reached();
    await answer;
    return reply;
  };
  const rewrite = h.chests.settle();
  await sending;
  h.board.holdPut("Ayla", "Finn")();
  answered();
  await rewrite;
  await h.chests.settle();
  assert.deepEqual(h.sent(), [LEAVE_GRANT, TRADE_GRANT, END, LEAVE_GRANT, LEAVE_GRANT]);
});

test("a deposit that throws still lets the leave be written again", async () => {
  const h = await finnBeside();
  h.yes();
  await h.chests.settle();
  const end = await h.trade(() => {
    throw new Error("the connection was lost");
  });
  await h.chests.settle();
  assert.notEqual(end, "done");
  assert.deepEqual(h.sent(), [LEAVE_GRANT, TRADE_GRANT, END, LEAVE_GRANT]);
});

test("a take loan's grant is written during a trade's deposit and the trade's end leaves it alone", async () => {
  const h = await finnBeside();
  await h.trade(() => {
    h.yes(COBBLE, "take");
    return h.chests.settle();
  });
  await h.chests.settle();
  assert.deepEqual(h.sent(), [TRADE_GRANT, "grant take 5 cobblestone", END]);
});
