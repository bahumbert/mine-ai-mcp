// The work line of what a bot put in others' chests and can ask back (plan 2026-12-23-collab-s2a-chests-a2 Task 33c).
import assert from "node:assert/strict";
import test from "node:test";
import type { OwnedBox } from "#src/world/chest-owner.js";
import { recordContainerObservation } from "../../../src/bot-data/container-observations.js";
import { temporaryBotData } from "../../../src/test-support/bot-data.js";
import { stepSchema } from "../actions.ts";
import { chestSightSql } from "../bot-data-sql.ts";
import type { BrainEvent } from "../brain-log.ts";
import { recordLoanUse } from "../gathering/lent-takes.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { runStep } from "../skills.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { ChestAsks } from "./chest-asks.ts";
import { ChestBoard } from "./chest-board.ts";
import { askedOps, leftPart } from "./chest-lines.ts";
import type { ItemCount } from "./types.ts";

const PUT_AT = "2026-12-27T10:00:00.000Z";
const NEWER = "2026-12-27T10:00:01.000Z";
const NOW = 1_000_000;
const OWNERS = ["Bo", "Theo"];
const cobble = (count: number): ItemCount[] => [{ item: "cobblestone", count }];
const chest = (x: number) => ({ x, y: 64, z: 0, blockName: "chest" });
const house = (owner: string, own = false): OwnedBox => ({ owner, kind: "structure", own, claimedAt: PUT_AT, min: { x: 0, y: 60, z: 0 }, max: { x: 20, y: 70, z: 10 }, door: null });
const inChest = (count: number, owner: string, x: number) => `${count} cobblestone in "${owner}"'s chest at ${x} 64 0`;
const lineOf = (chests: string) => `you put ${chests} on their yes: ask_chest asks for them back`;

/** What the bot's data holds of one chest: who saw it last, when, and the cobblestone then in it. */
interface Sight { by: string; at: string; count: number }

/**
 * Ayla, who put `count` cobblestone in the chest at `x` of each `[owner, x, count]`, her data holding each chest as she left
 * it. `sights` and `online` change what she knows and who is in the game.
 */
function asker(puts: readonly (readonly [string, number, number])[]) {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of ["Ayla", ...OWNERS]) board.join(name);
  const sights = new Map<number, Sight>();
  for (const [owner, x, count] of puts) {
    board.left.put({ owner, asker: "Ayla", dimension: "overworld" }, chest(x), cobble(count), PUT_AT);
    sights.set(x, { by: "Ayla", at: PUT_AT, count });
  }
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: OWNERS.map((username) => ({ username, position: { x: 2, y: 64, z: 2 } })) };
  const reads: string[] = [];
  runtime.queryBotData = async (sql) => {
    reads.push(sql);
    if (sql.includes("FROM observed_claims")) return OWNERS.map((owner) => [owner, "structure", 0, 60, 0, 20, 70, 10, 2, 64, 0, PUT_AT]);
    const at = /block_x = (-?\d+)/u.exec(sql)?.[1];
    const sight = at === undefined || !sql.includes("FROM observed_containers") ? undefined : sights.get(Number(at));
    return sight === undefined ? [] : [[Number(at), 64, 0, "chest", 27, 1, JSON.stringify(sight.count > 0 ? cobble(sight.count) : []), sight.at, sight.by]];
  };
  const online = new Set(OWNERS);
  const lines: string[] = [];
  const chests = new ChestAsks({ self: "Ayla", board, runtime, grantMinutes: 10, now: () => NOW, isOnline: (name) => online.has(name), score: async () => {}, log: (line) => lines.push(line) });
  const line = (claims: readonly OwnedBox[] = OWNERS.map((owner) => house(owner))) => chests.leftLine(claims, "overworld");
  return { board, runtime, sights, online, chests, line, reads, lines };
}

test("one chest is named with its goods and place; three are all named, more are counted", async () => {
  assert.equal(await asker([["Bo", 5, 3]]).line(), lineOf(inChest(3, "Bo", 5)));
  const three = [["Bo", 5, 3], ["Bo", 6, 2], ["Theo", 7, 1]] as const;
  assert.equal(await asker(three).line(), lineOf(`${inChest(3, "Bo", 5)}, ${inChest(2, "Bo", 6)}, ${inChest(1, "Theo", 7)}`));
  const four = await asker([...three, ["Theo", 8, 1]]).line();
  assert.equal(four, lineOf(`${inChest(3, "Bo", 5)}, ${inChest(2, "Bo", 6)}, ${inChest(1, "Theo", 7)} and 1 more`));
  const five = await asker([...three, ["Theo", 8, 1], ["Theo", 9, 1]]).line();
  assert.equal(five, lineOf(`${inChest(3, "Bo", 5)}, ${inChest(2, "Bo", 6)}, ${inChest(1, "Theo", 7)} and 2 more`));
});

test("an owner written in two casings has each chest named once", async () => {
  const h = asker([["Bo", 5, 3], ["bo", 6, 2]]);
  h.online.add("bo"); // the game's names are case-blind; the set here is not
  assert.equal(await h.line(), lineOf(`${inChest(3, "Bo", 5)}, ${inChest(2, "Bo", 6)}`));
});

test("an owner who cannot be asked now, or a chest gone from the data, is not named", async () => {
  const cases: readonly (readonly [string, (h: ReturnType<typeof asker>) => unknown])[] = [
    ["not in the game", (h) => h.online.delete("Bo")],
    ["an ask of theirs waits", (h) => h.board.post({ owner: "Bo", asker: "Ayla", items: cobble(1), say: "One?", postedAt: NOW, dimension: "overworld" })],
    ["a loan from them is open", (h) => (h.board.post({ owner: "Bo", asker: "Ayla", items: cobble(3), say: "Mine?", postedAt: NOW, dimension: "overworld" }), h.board.answer("Bo", "Ayla", { lend: "yes", places: [] }, NOW))],
    ["the chest is forgotten", (h) => h.sights.delete(5)],
  ];
  for (const [name, change] of cases) {
    const h = asker([["Bo", 5, 3]]);
    change(h);
    assert.equal(await h.line(), undefined, name);
  }
  const h = asker([["Bo", 5, 3]]);
  assert.equal(await h.line([house("Theo")]), undefined, "they claim no house she knows, which ask_chest refuses");
  assert.equal(await h.line([house("Bo", true)]), undefined, "the box is her own");
});

test("what she herself saw in the chest since lowers what is left; what another saw does not reach her", async () => {
  const some = asker([["Bo", 5, 3]]);
  some.sights.set(5, { by: "Ayla", at: NEWER, count: 1 });
  assert.equal(await some.line(), lineOf(inChest(1, "Bo", 5)));
  const none = asker([["Bo", 5, 3]]);
  none.sights.set(5, { by: "Ayla", at: NEWER, count: 0 });
  assert.equal(await none.line(), undefined);
  assert.deepEqual(none.board.left.by("Ayla", "overworld"), []);
  const another = asker([["Bo", 5, 3]]);
  another.sights.set(5, { by: "Bo", at: NEWER, count: 0 });
  assert.equal(await another.line(), lineOf(inChest(3, "Bo", 5)));
});

test("with nothing left the data is not read; a read that fails gives no line and is logged", async () => {
  const empty = asker([]);
  assert.equal(empty.chests.leftAny("overworld"), false);
  assert.equal(await empty.line(), undefined);
  assert.deepEqual(empty.reads, []);
  const down = asker([["Bo", 5, 3]]);
  down.runtime.queryBotData = async () => { throw new Error("bot data is down"); };
  assert.equal(await down.line(), undefined);
  assert.match(down.lines.join("\n"), /could not read the chests I put goods in.*bot data is down/u);
});

test("the line brings ask_chest to take, is its own part shed whole, and is gone while a situation decides", () => {
  const chestLines = { left: "you put it", states: [] };
  assert.deepEqual(askedOps({ chestLines, situation: undefined }), ["take"]);
  const part = leftPart({ chestLines, situation: undefined });
  assert.deepEqual([part.render(0), part.render(1), part.maxLevel], ["- you put it.", "", 1]);
  assert.equal(leftPart({ chestLines, situation: {} as never }).render(0), "");
});

test("from that line, ask_chest asks for the goods and the ask is one back", async () => {
  const h = asker([["Bo", 5, 3]]);
  const step = stepSchema.parse({ skill: "ask_chest", owner: "Bo", op: "take", items: cobble(3), say: "May I have my cobblestone back?" });
  const result = await runStep(step, contextFor(h.runtime, { self: "Ayla", chestBoard: h.board }));
  assert.equal(result.status, "done", JSON.stringify(result));
  assert.equal(h.board.ask("Bo", "Ayla")?.back, true);
});

test("chestSightSql on the real store: the chest as any bot last saw it in that dimension, with who saw it; no row for another cell or an unsafe name", (t) => {
  const data = temporaryBotData({ botId: "Ayla", closeAfter: t });
  recordContainerObservation(data, { dimension: "minecraft:overworld", x: 5, y: 64, z: 0, blockName: "chest", slotCount: 27, contents: [{ slot: 0, item: "cobblestone", count: 3 }], observedByBotId: "Bo", observedAt: PUT_AT });
  const read = (x: number, dimension = "overworld") => data.read(chestSightSql({ x, y: 64, z: 0 }, dimension)!).map((row) => Object.values(row));
  assert.deepEqual(read(5), [[5, 64, 0, "chest", 27, 1, JSON.stringify([{ slot: 0, item: "cobblestone", count: 3 }]), PUT_AT, "Bo"]]);
  assert.deepEqual([read(6), read(5, "the_nether")], [[], []]);
  assert.equal(chestSightSql(chest(5), "over'world"), null);
});

test("after part was taken back the rest is named and asked as their own; with none seen there the ask is an ordinary one", async () => {
  const half = asker([["Bo", 5, 3]]);
  const ask = async (h: ReturnType<typeof asker>, count: number) => {
    const step = stepSchema.parse({ skill: "ask_chest", owner: "Bo", op: "take", items: cobble(count), say: "My cobblestone?" });
    const result = await runStep(step, contextFor(h.runtime, { self: "Ayla", chestBoard: h.board }));
    assert.equal(result.status, "done", JSON.stringify(result));
    return h.board.ask("Bo", "Ayla")!;
  };
  await ask(half, 3);
  half.board.answer("Bo", "Ayla", { lend: "yes", places: [] }, monotonicNow());
  const loan = half.board.loansTo("Ayla")[0]!;
  half.board.took(loan, cobble(2), { position: chest(5), at: NEWER });
  half.board.endLoan(loan);
  assert.equal(await half.line(), lineOf(inChest(1, "Bo", 5)));
  assert.equal((await ask(half, 1)).back, true);

  const none = asker([["Bo", 5, 3]]);
  none.sights.set(5, { by: "Ayla", at: NEWER, count: 0 });
  assert.equal(await none.line(), undefined);
  assert.equal((await ask(none, 3)).back, undefined);
});

test("a put leave's deposit and a take back are each journaled; an ordinary take is not", async () => {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of ["Ayla", "Bo"]) board.join(name);
  const events: BrainEvent[] = [];
  const context = contextFor(new FakeRuntime(), { self: "Ayla", chestBoard: board, journal: (event) => events.push(event) });
  const use = async (op: "take" | "put", counted: readonly ItemCount[] | null = null) => {
    board.post({ owner: "Bo", asker: "Ayla", ...(op === "put" && { op }), items: cobble(3), say: "Please?", postedAt: NOW, dimension: "overworld" });
    board.answer("Bo", "Ayla", { lend: "yes", places: [] }, NOW);
    await recordLoanUse(context, board.loan("Bo", "Ayla", NOW, 60_000, op)!, chest(5), cobble(2), null, counted);
  };
  await use("take");
  assert.deepEqual(events, []);
  await use("put", cobble(3));
  await use("take");
  assert.deepEqual(events, [{ kind: "chest_left", owner: "Bo", items: cobble(3), back: false }, { kind: "chest_left", owner: "Bo", items: cobble(2), back: true }]);
  // A kind that did not go in is in the runtime's transfers with a count of 0: no row says it.
  await use("put", [...cobble(3), { item: "bread", count: 0 }]);
  assert.deepEqual(events.at(-1), { kind: "chest_left", owner: "Bo", items: cobble(3), back: false });
  await use("put", [{ item: "bread", count: 0 }]);
  assert.equal(events.length, 3, "nothing went in: no row");
});
