// Tests of the trade hint's facts: what it wants from a bot and why, which acquaintances it names and what of each.
import assert from "node:assert/strict";
import test from "node:test";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { testPersona } from "../testing.ts";
import { newRelation, withSaid } from "./record.ts";
import { scoringOf } from "./score.ts";
import { tradeHint, type TradeHintInput } from "./trade-hint.ts";
import { TradeAsks } from "./trading.ts";
import type { Relation } from "./types.ts";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const MIN = 60_000;
const scoring = scoringOf(testPersona().settings.relations);

/** An acquaintance talked with `minutes` ago, at `score`. */
const known = (partner: string, score = 0, minutes = 3): Relation => ({ ...newRelation(partner, NOW, score), talkedAt: NOW - minutes * MIN });

const at = (x: number): Position => ({ x, y: 64, z: 0 });
const snapshot = (players: readonly { username: string; position: Position | null }[], inventory: BotSnapshot["inventory"] = [{ name: "bread", count: 10 }]): BotSnapshot => ({
  position: at(0), dimension: "minecraft:overworld", health: 20, food: 20, inventory, foods: [], mobs: [], players: [...players], policy: null,
});
/** Every named bot listed online, out of view unless given a place. */
const online = (...names: string[]) => snapshot(names.map((username) => ({ username, position: null })));

const IRON = { item: "iron_ingot", count: 3, reason: "you could not get it" };

const input = (over: Partial<TradeHintInput> = {}): TradeHintInput => ({
  records: [known("Cleo")], snapshot: online("Cleo"), wants: [IRON], asks: new TradeAsks(), isBot: () => true,
  now: 0, wallNow: NOW, scoring, forgetMinutes: 60, bill: [], owed: [], ...over,
});

const names = (over: Partial<TradeHintInput>) => tradeHint(input(over))?.ask.map((bot) => bot.name) ?? [];

test("names three acquaintances, the best score first, then the latest talk; a disliked one with its words", () => {
  const records = [known("Dan", -40, 1), known("Ana", 30, 9), known("Bo", 30, 2), known("Cy", 70, 30)];
  const hint = tradeHint(input({ records, snapshot: online("Dan", "Ana", "Bo", "Cy") }));
  assert.deepEqual(hint?.ask.map((bot) => [bot.name, bot.opinion]), [["Cy", "you count Cy a friend"], ["Bo", "you like Bo"], ["Ana", "you like Ana"]]);
  assert.deepEqual(tradeHint(input({ records: [known("Dan", -40)], snapshot: online("Dan") }))?.ask.map((bot) => bot.opinion), ["you dislike Dan"]);
});

test("names no bot it never talked with, none offline, no player, and none that refused every item it wants; no hint with nothing wanted", () => {
  assert.equal(tradeHint(input({ wants: [] })), undefined);
  assert.deepEqual(names({ records: [{ ...newRelation("Cleo", NOW, 50), talkedAt: null }] }), []);
  assert.deepEqual(names({ snapshot: snapshot([{ username: "Other", position: at(2) }]) }), []);
  assert.deepEqual(names({ isBot: (name) => name !== "Cleo" }), []);
  const asks = new TradeAsks();
  asks.refused.add("Cleo", ["iron_ingot"], 0);
  assert.deepEqual(names({ asks }), []);
  // Refused one of the two items wanted: it can still be asked for the other.
  assert.deepEqual(names({ asks, wants: [IRON, { item: "coal", count: 1, reason: "you could not get it" }] }), ["Cleo"]);
  // The refusal is forgotten after ten minutes.
  assert.deepEqual(names({ asks, now: 11 * MIN }), ["Cleo"]);
});

test("says how far each is while in view, rounded up, else out of sight, and the whole minutes since their talk", () => {
  const hint = tradeHint(input({
    records: [known("Cleo", 10, 0), known("Theo", 0, 12)],
    snapshot: snapshot([{ username: "cleo", position: { x: 41, y: 64.5, z: 0 } }, { username: "Theo", position: null }]),
  }));
  assert.deepEqual(hint?.ask.map((bot) => [bot.name, bot.away, bot.talkedMinutes]), [["cleo", 42, 0], ["Theo", null, 12]]);
});

test("gives what an acquaintance said it has: the three newest said within the window, with their counts", () => {
  const said = (items: Parameters<typeof withSaid>[1], minutes: number, record: Relation) => withSaid(record, items, [], NOW - minutes * MIN);
  let record = said([{ item: "dirt", count: 1 }], 61, known("Cleo"));
  record = said([{ item: "coal", count: null as never }], 50, record);
  record = said([{ item: "bread", count: 3 }], 10, record);
  record = said(["oak_log"], 5, record);
  record = said([{ item: "apple", count: 2 }], 1, record);
  assert.equal(tradeHint(input({ records: [record] }))?.ask[0]?.has, "apple x2, oak_log, bread x3");
  assert.equal(tradeHint(input())?.ask[0]?.has, "");
  // With fewer than three, only the window leaves one out: at 60 minutes it is still said, at 61 no longer.
  const aged = said([{ item: "dirt", count: 1 }], 61, said([{ item: "coal", count: 2 }], 60, known("Cleo")));
  assert.equal(tradeHint(input({ records: [aged] }))?.ask[0]?.has, "coal x2");
});

test("said lists every item said within the window, the oldest too, before the three shown in has", () => {
  const said = (items: Parameters<typeof withSaid>[1], minutes: number, record: Relation) => withSaid(record, items, [], NOW - minutes * MIN);
  let record = said(["oak_log"], 50, known("Cleo"));
  record = said([{ item: "bread", count: 3 }], 10, record);
  record = said(["coal"], 5, record);
  record = said(["dirt"], 1, record);
  record = said(["apple"], 61, record);
  const ask = tradeHint(input({ records: [record] }))?.ask[0];
  assert.deepEqual(ask?.said, ["dirt", "coal", "bread", "oak_log"]);
  assert.equal(ask?.has, "dirt, coal, bread x3");
});

test("offers nothing an agreed trade is owed", () => {
  const bag = [{ name: "bread", count: 10 }, { name: "coal", count: 4 }];
  const owed = [{ item: "bread", count: 10, partner: "Bruno", tradeId: "b" }, { item: "coal", count: 1, partner: "Bruno", tradeId: "b" }];
  assert.deepEqual(tradeHint(input({ snapshot: { ...online("Cleo"), inventory: bag }, owed }))?.offer, [{ item: "coal", count: 3 }]);
});

test("offers its biggest stacks but what it wants and the house's bill", () => {
  const bag = [{ name: "cobblestone", count: 64 }, { name: "bread", count: 10 }, { name: "iron_ingot", count: 2 }, { name: "coal", count: 4 }];
  const hint = tradeHint(input({ snapshot: { ...online("Cleo"), inventory: bag }, bill: ["cobblestone"] }));
  assert.deepEqual(hint?.offer, [{ item: "bread", count: 10 }, { item: "coal", count: 4 }]);
});

const WOOD = "you hate cutting wood";
const want = (item: string, count: number, reason = WOOD) => ({ item, count, reason });

test("what it wants from a bot: the failed needs, then the house's, three at most, each with what is still missing", () => {
  const house = [want("oak_log", 24), want("iron_ingot", 2, "you hate mining"), want("oak_planks", 36), want("glass_pane", 3, "you know no place for it")];
  const logs = [want("oak_log", 24)];
  const rows = [
    // The failed needs alone (`current`) are what a player is told of, as before.
    { name: "failed first, then the house's, three at most", failed: [["iron_ingot", 3]], house, bag: [{ name: "iron_ingot", count: 1 }, { name: "oak_log", count: 4 }], wanted: [want("iron_ingot", 2, "you could not get it"), want("oak_log", 20), want("oak_planks", 36)], current: ["iron_ingot"] },
    { name: "a house need is gone once carried", failed: [], house: logs, bag: [{ name: "oak_log", count: 24 }], wanted: [], current: [] },
    { name: "one short of it", failed: [], house: logs, bag: [{ name: "oak_log", count: 23 }], wanted: [want("oak_log", 1)], current: [] },
    { name: "the house's larger count, the failure's reason", failed: [["oak_log", 4]], house: logs, bag: [], wanted: [want("oak_log", 24, "you could not get it")], current: ["oak_log"] },
  ] as const;
  for (const row of rows) {
    const asks = new TradeAsks();
    asks.failed(new Map(row.failed), row.bag, 0);
    asks.needs.setHouse(row.house);
    assert.deepEqual(asks.needs.wanted(0, row.bag), row.wanted, row.name);
    assert.deepEqual(asks.needs.current(0, row.bag), row.current, row.name);
  }
  const replaced = new TradeAsks();
  replaced.needs.setHouse(logs);
  replaced.needs.setHouse([]);
  assert.deepEqual(replaced.needs.wanted(0, []), [], "every goal draw replaces the list");
});
