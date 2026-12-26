import assert from "node:assert/strict";
import test from "node:test";
import type { Persona } from "../persona.ts";
import { testScoring, untrustingPersona } from "../testing.ts";
import { orderTaken, stockGiven, stockShare, type AskingCostDeps } from "./asking-cost.ts";
import { RelationBook } from "./book.ts";
import type { RelationEvent } from "./types.ts";

const t0 = 1_000_000;

/** A book, its saves and the journal rows of one character, for asking costs; the rows and writes land after one turn of the event loop. */
function setup(persona: Persona) {
  const rows: RelationEvent[] = [];
  const saves: unknown[] = [];
  const book = new RelationBook({ save: async (memory) => { saves.push(memory); }, remove: async () => {}, now: () => t0, log: () => {}, scoring: testScoring() });
  const deps: AskingCostDeps = { book, persona, journal: (row) => rows.push(row), clock: { now: () => t0 }, chargedTrades: new Set() };
  return { deps, book, rows, saves };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The untrusting persona of the tests, with `name` in its own trusted list. */
function trusting(name: string): Persona {
  const persona = untrustingPersona();
  return { ...persona, settings: { ...persona.settings, safety: { ...persona.settings.safety, trusted: [name] } } };
}

test("an order taken costs -2 and a stock gift costs by its share; each journals one scored row with its reason", async () => {
  const { deps, rows } = setup(untrustingPersona());
  assert.equal(orderTaken(deps, "Ana"), -2);
  assert.equal(stockGiven(deps, "Ana", 0.5, "dirt"), -2);
  await settle();
  assert.deepEqual(rows.map((row) => [row.event, row.partner, row.scoreKind, row.delta, row.why]), [
    ["scored", "Ana", "order_followed", -2, "they gave you an order"],
    ["scored", "Ana", "stock_given", -2, "you gave dirt"],
  ]);
});

test("two orders before the first write lands each return the cost they apply", async () => {
  const { deps, rows } = setup(untrustingPersona());
  assert.deepEqual([orderTaken(deps, "Ana"), orderTaken(deps, "Ana")], [-2, -1]);
  await settle();
  assert.deepEqual(rows.map((row) => row.delta), [-2, -1]);
});

test("a name in authority or in the trusted list costs nothing: no charge, no write, no row", async () => {
  const byAuthority = setup(untrustingPersona());
  assert.equal(orderTaken(byAuthority.deps, "Server"), 0);
  assert.equal(stockGiven(byAuthority.deps, "Server", 0.5, "dirt"), 0);

  const byList = setup(trusting("Mia"));
  assert.equal(orderTaken(byList.deps, "Mia"), 0);
  assert.equal(stockGiven(byList.deps, "Mia", 0.5, "dirt"), 0);

  await settle();
  assert.deepEqual([byAuthority.saves.length, byAuthority.rows.length, byList.saves.length, byList.rows.length], [0, 0, 0, 0]);
  assert.equal(byList.book.get("Mia"), null);
});

test("the share of a stock gift is what it gives of the stock the character held before it, fetched goods aside", () => {
  const before = [{ name: "dirt", count: 20 }];
  assert.equal(stockShare(before, () => 0, "dirt", 5), 0.25);
  assert.equal(stockShare(before, (item) => (item === "dirt" ? 10 : 0), "dirt", 5), 0.5);
  // All of the 5 held were fetched for the gift: no held stock is left, so the gift is the whole share.
  assert.equal(stockShare(before, (item) => (item === "dirt" ? 20 : 0), "dirt", 5), 1);
  assert.equal(stockShare([], () => 0, "dirt", 5), 1);
});

test("a second stock charge with the same trade id does nothing: no number, no write, no row", async () => {
  const { deps, rows, saves } = setup(untrustingPersona());
  assert.equal(stockGiven(deps, "Ana", 0.5, "dirt", "trade-1"), -2);
  assert.equal(stockGiven(deps, "Ana", 0.5, "dirt", "trade-1"), 0);
  await settle();
  assert.deepEqual(rows.map((row) => row.delta), [-2]);
  assert.equal(saves.length, 1);
});
