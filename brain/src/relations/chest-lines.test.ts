// The work prompt's chest lines (plan 2026-12-23-collab-s2a-chests Task 12b, spec D6): the offer, what is lent, and what became
// of each ask, from the board and the grant rows.
import assert from "node:assert/strict";
import test from "node:test";
import { BodyStopped } from "../runtime-stopped.ts";
import { FakeRuntime } from "../testing.ts";
import { ChestAsks } from "./chest-asks.ts";
import { ChestBoard, type ChestAnswer, type ChestPlace } from "./chest-board.ts";
import { askedOps, chestOfferText, chestPart, offersAskChest } from "./chest-lines.ts";

const NOW = 1_000_000;
const WALL = Date.parse("2026-12-24T10:00:00.000Z");
const MINUTE_MS = 60_000;
const THREE_BREAD = [{ item: "bread", count: 3 }];
const BREAD_AND_APPLE = [{ item: "bread", count: 3 }, { item: "apple", count: 2 }];
const CHEST: ChestPlace = { x: 1, y: 64, z: 1, blockName: "chest", items: [{ item: "bread", count: 8 }] };
const YES: ChestAnswer = { lend: "yes", places: [CHEST] };
/** The offer of Ayla's house to a bot that lacks bread: the work line and the goal hint say it alike. */
const OFFER = `you lack bread: "Ayla" has a house near: you can ask them for items from their chest by whisper, at any distance (no walk there); after their yes, get_items takes them from that chest`;

/** Theo's side of a chest board where Ayla and Bo are local bots of this brain, on one clock that only the test moves. */
function setup() {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of ["Ayla", "Bo", "Theo"]) board.join(name);
  const runtime = new FakeRuntime();
  const time = { at: NOW };
  const away = new Set<string>();
  const logs: string[] = [];
  const chests = new ChestAsks({
    self: "Theo", board, runtime, grantMinutes: 10, strangerMinutes: 30, now: () => time.at, wallNow: () => WALL + (time.at - NOW),
    isOnline: (name) => !away.has(name), score: async () => {}, log: (line) => logs.push(line),
  });
  /** Theo asks `owner`, who has read the ask when `heard`. */
  const ask = (owner: string, items = THREE_BREAD, heard = true) => {
    board.post({ owner, asker: "Theo", items, say: "Please?", postedAt: time.at, dimension: "overworld" });
    if (heard) chests.heard(board.ask(owner, "Theo"));
  };
  /** The grant rows the runtime holds: each item's count left, of a grant that ends `endMinutes` after the test's start. */
  const rows = (left: readonly (readonly [string, number])[], endMinutes = 10) => {
    runtime.chestGrantRows = left.map(([item, remaining]) => [item, remaining, new Date(WALL + endMinutes * MINUTE_MS).toISOString()] as const);
  };
  const states = async () => (await chests.lines(undefined)).states;
  return { board, runtime, time, away, logs, chests, ask, rows, states };
}

test("each state of an ask says its own line: waiting, refused, no answer, its late yes, never read, the owner gone", async () => {
  // Each row: what happens to the ask of 3 bread, the line read after it, and whether its owner had read it (they had, by default).
  const table: readonly [string, (h: ReturnType<typeof setup>) => void, readonly string[], boolean?][] = [
    ["never read", (h) => void (h.time.at += 2 * MINUTE_MS), [`"Ayla" had not read your ask for 3 bread in time`], false],
    ["waiting", () => {}, [`you asked "Ayla" for 3 bread: no answer yet`]],
    ["refused", (h) => void h.board.answer("Ayla", "Theo", { lend: "no" }, h.time.at), [`"Ayla" refused to lend you 3 bread`]],
    ["nothing free", (h) => void h.board.answer("Ayla", "Theo", { lend: "no", why: "none-free" }, h.time.at), [`"Ayla" refused to lend you 3 bread: none of it is free any more: it is owed in a trade, lent or already taken`]],
    ["a stranger", (h) => void h.board.answer("Ayla", "Theo", { lend: "no", why: "stranger" }, h.time.at), [`"Ayla" lends from their chests only to their village and friends: you can trade with them for 3 bread`]],
    ["past the share", (h) => void h.board.answer("Ayla", "Theo", { lend: "no", why: "limit" }, h.time.at), [`"Ayla" may lend you none of 3 bread for now: you can trade with them for it`]],
    ["none known", (h) => void h.board.answer("Ayla", "Theo", { lend: "no", why: "none-known" }, h.time.at), [`you asked "Ayla" for 3 bread: they know of none in their chests`]],
    ["no answer", (h) => void (h.time.at += 2 * MINUTE_MS), [`"Ayla" did not answer your ask for 3 bread`]],
    ["a yes too late", (h) => {
      h.time.at += 2 * MINUTE_MS;
      h.board.answer("Ayla", "Theo", YES, h.time.at);
    }, [`"Ayla" did not answer your ask for 3 bread; their yes came too late: nothing is lent`]],
    ["a no too late", (h) => {
      h.time.at += 2 * MINUTE_MS;
      h.board.answer("Ayla", "Theo", { lend: "no" }, h.time.at);
    }, [`"Ayla" did not answer your ask for 3 bread`]],
    ["left and not in the game", (h) => {
      h.board.leave("Ayla", h.time.at);
      h.away.add("Ayla");
    }, [`"Ayla" left the game: your ask for 3 bread is over`]],
    ["left and back in the game", (h) => void h.board.leave("Ayla", h.time.at), []],
  ];
  for (const [state, happens, lines, read = true] of table) {
    const h = setup();
    h.ask("Ayla", THREE_BREAD, read);
    happens(h);
    assert.deepEqual(await h.states(), lines, state);
  }
});

/** Ayla's claimed house next to Theo. */
const AYLAS_HOUSE = { owner: "Ayla", kind: "structure" as const, own: false, claimedAt: "2026-12-23T10:00:00.000Z", min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 }, door: null };

/** Theo's work lines and goal hint after `owner`'s no of `why` to his ask, `minutes` after it was made. */
async function offerAfter(why: "stranger" | "limit" | "none-known" | "none-free", afterMs: number) {
  const h = setup();
  h.ask("Ayla");
  h.board.answer("Ayla", "Theo", { lend: "no", why }, h.time.at);
  h.time.at += afterMs;
  const offer = h.chests.offer([AYLAS_HOUSE], h.runtime.snapshot, ["bread"]);
  assert.ok(offer);
  const lines = await h.chests.lines(offer);
  return { lines, hint: chestOfferText(offer), asks: offersAskChest({ chestLines: lines }) };
}

test("the offer after a no: a stranger's says the owner lends only to village and friends and offers no ask for 30 minutes; any other still offers one, and says an owner who knew of none did not refuse", async () => {
  const said = `"Ayla" lends only to their village and friends: you can trade with them`;
  const asked = `"Ayla" lends from their chests only to their village and friends: you can trade with them for 3 bread`;
  // Each row: the no, how long after the ask the work call is, the offer and state lines it reads (the goal hint is the first).
  const rows = [
    ["stranger", 5 * MINUTE_MS, undefined, [said, asked]],
    ["stranger", 30 * MINUTE_MS - 1, undefined, [said]],
    ["stranger", 30 * MINUTE_MS, OFFER, []],
    ["limit", 2 * MINUTE_MS, `${OFFER} (you asked 2 min ago: they refused)`, [`"Ayla" may lend you none of 3 bread for now: you can trade with them for it`]],
    ["none-free", 2 * MINUTE_MS, `${OFFER} (you asked 2 min ago: they refused)`, [`"Ayla" refused to lend you 3 bread: none of it is free any more: it is owed in a trade, lent or already taken`]],
    ["none-known", 2 * MINUTE_MS, `${OFFER} (you asked 2 min ago: they knew of none)`, [`you asked "Ayla" for 3 bread: they know of none in their chests`]],
  ] as const;
  for (const [why, after, offer, states] of rows) {
    const read = await offerAfter(why, after);
    assert.deepEqual(read.lines, { ...(offer !== undefined && { offer }), states }, `${why} ${after}`);
    assert.deepEqual([read.hint, read.asks], [offer ?? said, offer !== undefined], `${why} ${after}`);
  }
});

test("an ask that ended is said until the grant's 10 minutes after it was made, not at 10 minutes", async () => {
  const h = setup();
  h.ask("Ayla");
  h.board.answer("Ayla", "Theo", { lend: "no" }, h.time.at);
  h.time.at += 10 * MINUTE_MS - 1;
  assert.deepEqual(await h.states(), [`"Ayla" refused to lend you 3 bread`]);
  h.time.at += 1;
  assert.deepEqual(await h.states(), []);
});

test("an open loan says what the grant rows still allow: each item left, without those at 0, and nothing when all are at 0", async () => {
  const h = setup();
  h.ask("Ayla", BREAD_AND_APPLE);
  h.board.answer("Ayla", "Theo", YES, h.time.at);
  h.rows([["bread", 3], ["apple", 2]]);
  assert.deepEqual(await h.states(), [`"Ayla" lends you 3 bread and 2 apple from their chests: get_items takes them`]);
  h.rows([["bread", 1], ["apple", 0]]);
  assert.deepEqual(await h.states(), [`"Ayla" lends you 1 bread from their chests: get_items takes them`]);
  h.rows([["bread", 0], ["apple", 0]]);
  assert.deepEqual(await h.states(), []);
});

test("a player's yes, which names no chest, says which step looks for the chests of their claim", async () => {
  // Per op: the lent row, then the line read.
  for (const [op, line] of [
    ["take", `"Dana" lends you 3 bread from their chests: get_items looks for the chests of their claim`],
    ["put", `"Dana" lets you put 3 bread in their chests: store_items looks for the chests of their claim`],
  ] as const) {
    const h = setup();
    h.board.post({ owner: "Dana", asker: "Theo", ...(op === "put" && { op }), player: true, items: THREE_BREAD, say: "Please?", postedAt: h.time.at, dimension: "overworld" });
    h.board.answer("Dana", "Theo", { lend: "yes", places: [] }, h.time.at);
    h.rows([["bread", 3]]);
    assert.deepEqual(await h.states(), [line]);
  }
});

test("a yes that named no chest says that no chest of theirs is known to hold it", async () => {
  const h = setup();
  h.ask("Ayla");
  h.board.answer("Ayla", "Theo", { lend: "yes", places: [] }, h.time.at);
  h.rows([["bread", 3]]);
  assert.deepEqual(await h.states(), [`"Ayla" lends you 3 bread from their chests, but you know no chest of theirs that holds it`]);
});

test("a yes with no grant row of its own is not recorded yet: with no row, or only the used-up rows of an earlier grant", async () => {
  const h = setup();
  h.ask("Ayla");
  h.board.answer("Ayla", "Theo", YES, h.time.at);
  const unrecorded = [`"Ayla" said yes to 3 bread: not recorded yet, you cannot take it`];
  assert.deepEqual(await h.states(), unrecorded, "no row");
  h.rows([["bread", 0]], 1);
  assert.deepEqual(await h.states(), unrecorded, "a grant that ends before this loan is not this loan's");
});

test("a loan says nothing once its minutes are up or the owner took it back", async () => {
  const over = setup();
  over.ask("Ayla");
  over.board.answer("Ayla", "Theo", YES, over.time.at);
  over.rows([["bread", 3]]);
  over.time.at += 10 * MINUTE_MS;
  assert.deepEqual(await over.states(), [], "the grant's minutes are up");
  const stopped = setup();
  stopped.ask("Ayla");
  stopped.board.answer("Ayla", "Theo", YES, stopped.time.at);
  stopped.rows([["bread", 3]]);
  stopped.board.stop("Ayla", "Theo");
  assert.deepEqual(await stopped.states(), [], "the owner said stop");
});

test("a second ask refused beside an open loan gives both lines: what is lent, and the refusal", async () => {
  const h = setup();
  h.ask("Ayla");
  h.board.answer("Ayla", "Theo", YES, h.time.at);
  h.ask("Ayla", [{ item: "apple", count: 2 }]);
  h.board.answer("Ayla", "Theo", { lend: "no" }, h.time.at);
  h.rows([["bread", 3]]);
  assert.deepEqual(await h.states(), [`"Ayla" lends you 3 bread from their chests: get_items takes them`, `"Ayla" refused to lend you 2 apple`]);
});

const THREE_COBBLE = [{ item: "cobblestone", count: 3 }];
const SHELF: ChestAnswer = { lend: "yes", places: [{ x: 1, y: 64, z: 1, blockName: "chest", items: [] }] };

/** Theo asks `owner` to keep 3 cobblestone in its chest; the owner has read the ask when `heard`. */
function askToPut(h: ReturnType<typeof setup>, heard = true) {
  h.board.post({ owner: "Ayla", asker: "Theo", op: "put", items: THREE_COBBLE, say: "Room?", postedAt: h.time.at, dimension: "overworld" });
  if (heard) h.chests.heard(h.board.ask("Ayla", "Theo"));
}

test("each state of an ask to put says its own line", async () => {
  const table: readonly [string, (h: ReturnType<typeof setup>) => void, string, boolean?][] = [
    ["waiting", () => {}, `you asked "Ayla" to keep 3 cobblestone in their chest: no answer yet`],
    ["refused", (h) => void h.board.answer("Ayla", "Theo", { lend: "no" }, h.time.at), `"Ayla" refused to keep 3 cobblestone for you`],
    ["no answer", (h) => void (h.time.at += 2 * MINUTE_MS), `"Ayla" did not answer your ask to keep 3 cobblestone in their chest`],
    ["a yes too late", (h) => {
      h.time.at += 2 * MINUTE_MS;
      h.board.answer("Ayla", "Theo", SHELF, h.time.at);
    }, `"Ayla" did not answer your ask to keep 3 cobblestone in their chest; their yes came too late: you may not put it there`],
    ["never read", (h) => void (h.time.at += 2 * MINUTE_MS), `"Ayla" had not read your ask to keep 3 cobblestone in their chest in time`, false],
    ["left and not in the game", (h) => {
      h.board.leave("Ayla", h.time.at);
      h.away.add("Ayla");
    }, `"Ayla" left the game: your ask to keep 3 cobblestone in their chest is over`],
  ];
  for (const [state, happens, line, read = true] of table) {
    const h = setup();
    askToPut(h, read);
    happens(h);
    assert.deepEqual(await h.states(), [line], state);
  }
});

test("a yes to put writes a put grant and says what store_items may put; a stop ends that grant only", async () => {
  const h = setup();
  askToPut(h);
  h.board.answer("Ayla", "Theo", SHELF, h.time.at);
  await h.chests.settle();
  assert.deepEqual(h.runtime.chestAccesses, [{ operation: "grant", kind: "put", owner: "Ayla", items: THREE_COBBLE, minutes: 10 }]);
  assert.deepEqual(await h.states(), [`"Ayla" said yes to keeping 3 cobblestone: not recorded yet, you cannot put it there`]);
  h.rows([["cobblestone", 3]]);
  assert.deepEqual(await h.states(), [`"Ayla" lets you put 3 cobblestone in their chests: store_items puts them there`]);
  assert.ok(h.runtime.queries.every((sql) => !sql.includes("FROM chest_grants") || sql.includes("operation = 'put'")), "the put rows are read, never the take rows");
  h.board.stop("Ayla", "Theo");
  await h.chests.settle();
  assert.deepEqual(h.runtime.chestAccesses.at(-1), { operation: "revoke", kind: "put", owner: "Ayla" });
});

test("a yes to put that named no chest with room says so", async () => {
  const h = setup();
  askToPut(h);
  h.board.answer("Ayla", "Theo", { lend: "yes", places: [] }, h.time.at);
  h.rows([["cobblestone", 3]]);
  assert.deepEqual(await h.states(), [`"Ayla" lets you put 3 cobblestone in their chests, but you know no chest of theirs with room`]);
});

test("the put offer says the store found no room, whose house is near and how the ask works; the take offer beside it is unchanged", async () => {
  const h = setup();
  const house = { owner: "Ayla", kind: "structure" as const, own: false, claimedAt: "2026-12-23T10:00:00.000Z", min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 }, door: null };
  const put = h.chests.offer([house], h.runtime.snapshot, [], "put");
  assert.ok(put);
  const said = `your store found no room: "Ayla" has a house near: you can ask them to keep items in their chest by whisper, at any distance (no walk there); after their yes, store_items puts them there`;
  assert.deepEqual(await h.chests.lines(undefined, put), { putOffer: said, states: [] });
  assert.equal(offersAskChest({ chestLines: await h.chests.lines(undefined, put) }), true);
  assert.equal((await h.chests.lines(h.chests.offer([house], h.runtime.snapshot, ["bread"]), put)).offer, OFFER);
  assert.equal(h.chests.offer([], h.runtime.snapshot, [], "put"), undefined, "no house near: no offer");
});

test("the put offer after a refused put says so; a refused take says nothing on it", async () => {
  const h = setup();
  const house = { owner: "Ayla", kind: "structure" as const, own: false, claimedAt: "2026-12-23T10:00:00.000Z", min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 }, door: null };
  h.ask("Ayla");
  h.board.answer("Ayla", "Theo", { lend: "no" }, h.time.at);
  h.time.at += 2 * MINUTE_MS;
  assert.doesNotMatch((await h.chests.lines(undefined, h.chests.offer([house], h.runtime.snapshot, [], "put"))).putOffer ?? "", /you asked/u);
  askToPut(h);
  h.board.answer("Ayla", "Theo", { lend: "no" }, h.time.at);
  h.time.at += 2 * MINUTE_MS;
  assert.match((await h.chests.lines(undefined, h.chests.offer([house], h.runtime.snapshot, [], "put"))).putOffer ?? "", /\(you asked 2 min ago: they refused\)$/u);
  assert.equal(h.chests.offer([house], h.runtime.snapshot, ["bread"])?.ended, undefined);
});

test("an open put leave stops the offers as an open loan does", () => {
  const h = setup();
  const house = { owner: "Bo", kind: "structure" as const, own: false, claimedAt: "2026-12-23T10:00:00.000Z", min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 }, door: null };
  askToPut(h);
  h.board.answer("Ayla", "Theo", SHELF, h.time.at);
  assert.equal(h.chests.offer([house], h.runtime.snapshot, [], "put"), undefined);
  assert.equal(h.chests.offer([house], h.runtime.snapshot, ["bread"]), undefined);
});

test("rows that cannot be read give the lent items without counts, logged once", async () => {
  const h = setup();
  h.ask("Ayla", BREAD_AND_APPLE);
  h.board.answer("Ayla", "Theo", YES, h.time.at);
  h.runtime.queryBotData = async () => {
    throw new Error("disk I/O error");
  };
  const said = [`"Ayla" said yes to bread and apple`];
  assert.deepEqual(await h.states(), said);
  assert.deepEqual(await h.states(), said);
  assert.deepEqual(h.logs, [`could not read what Ayla lent me, so its line names no counts: Error: disk I/O error`]);
});

test("a body that is away is thrown, not said as a line", async () => {
  const h = setup();
  h.ask("Ayla");
  h.board.answer("Ayla", "Theo", YES, h.time.at);
  h.runtime.queryBotData = async () => {
    throw new BodyStopped();
  };
  await assert.rejects(h.states(), BodyStopped);
  assert.deepEqual(h.logs, []);
});

test("the offer of an owner who never read my last ask says that, not that they gave no answer", async () => {
  const h = setup();
  h.ask("Ayla", THREE_BREAD, false);
  h.time.at += 2 * MINUTE_MS;
  const house = { owner: "Ayla", kind: "structure" as const, own: false, claimedAt: "2026-12-23T10:00:00.000Z", min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 }, door: null };
  const lines = await h.chests.lines(h.chests.offer([house], h.runtime.snapshot, ["bread"]));
  assert.equal(lines.offer, `${OFFER} (you asked 2 min ago: they had not read it in time)`);
});

test("rows that cannot be read say nothing of a loan that is all taken", async () => {
  const h = setup();
  h.ask("Ayla");
  h.board.answer("Ayla", "Theo", YES, h.time.at);
  const [loan] = h.board.loansTo("Theo");
  assert.ok(loan);
  h.board.took(loan, THREE_BREAD);
  h.runtime.queryBotData = async () => {
    throw new Error("disk I/O error");
  };
  assert.deepEqual(await h.states(), []);
});

test("the offer line says what is lacked, whose house is near, that the ask is a whisper at any distance, that get_items takes what is lent after a yes, and how my last ask of them ended", async () => {
  const h = setup();
  const offered = async (ended?: { minutesAgo: number; state: "refused" | "no answer" }) => (await h.chests.lines({ owner: "Ayla", lacked: ["bread"], ...(ended && { ended }) })).offer;
  assert.equal(await offered(), OFFER);
  assert.equal(await offered({ minutesAgo: 4, state: "refused" }), `${OFFER} (you asked 4 min ago: they refused)`);
  assert.equal((await h.chests.lines(undefined)).offer, undefined);
});

test("what the running work lacks is read from the lacks it was given, none without it", () => {
  const runtime = new FakeRuntime();
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  const deps = { self: "Theo", board, runtime, grantMinutes: 10, now: () => NOW, isOnline: () => true, score: async () => {}, log: () => {} };
  assert.deepEqual(new ChestAsks(deps).lacked(runtime.snapshot.inventory), []);
  const chests = new ChestAsks({ ...deps, lacks: (inventory) => (inventory.length === 0 ? ["bread"] : []) });
  assert.deepEqual(chests.lacked([]), ["bread"]);
});

test("the line of who can be asked brings the take op, stands where the offer does, and a situation event drops both", () => {
  const chestLines = { askable: `you can ask "Ayla" for items`, states: ["a", "b", "c"] };
  assert.deepEqual(askedOps({ chestLines, situation: undefined }), ["take"]);
  assert.deepEqual(askedOps({ chestLines: { ...chestLines, putOffer: "room" }, situation: undefined }), ["take", "put"]);
  assert.equal(chestPart({ chestLines, situation: undefined }).render(2), `- you can ask "Ayla" for items.\n- a.\n- and 2 more about chests.`, "a tight budget sheds it last");
  assert.deepEqual(askedOps({ chestLines, situation: {} as never }), []);
  assert.equal(chestPart({ chestLines, situation: {} as never }).render(0), "");
});
