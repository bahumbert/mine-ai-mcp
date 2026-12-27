// The grant rows the brain reads before it sends a grant again: the statement runs on the runtime's own grant store
// (`setGrant`), so a column or a key it names wrong turns these red (plan 2026-12-23-collab-s2a-chests Task 10b).
import assert from "node:assert/strict";
import test from "node:test";
import { setGrant } from "../../src/bot-data/index.js";
import { temporaryBotData } from "../../src/test-support/bot-data.js";
import { grantRow, grantSql } from "./bot-data-sql.ts";

const END = Date.parse("2026-12-24T12:00:00.000Z");
const bread = [{ itemName: "bread", count: 3 }];

test("the grant rows read are this bot's take rows of that owner, with item, remaining and end", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  await setGrant(data, "Ayla", "Theo", "take", [...bread, { itemName: "dirt", count: 1 }], END);
  await setGrant(data, "Ayla", "Theo", "put", [{ itemName: "oak_log", count: 5 }], END);
  await setGrant(data, "Ayla", "Finn", "take", [{ itemName: "torch", count: 2 }], END);
  await setGrant(data, "Vex", "Theo", "take", [{ itemName: "apple", count: 4 }], END);
  const rows = (await data.query(grantSql("Ayla", "THEO", "take")!)).map((row) => grantRow(Object.values(row) as (string | number | null)[]));
  assert.deepEqual(rows.toSorted((a, b) => a!.item.localeCompare(b!.item)), [
    { item: "bread", remaining: 3, expiresAt: "2026-12-24T12:00:00.000Z" },
    { item: "dirt", remaining: 1, expiresAt: "2026-12-24T12:00:00.000Z" },
  ]);
});

test("the put grant rows read are this bot's put rows of that owner only", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  await setGrant(data, "Ayla", "Theo", "take", bread, END);
  await setGrant(data, "Ayla", "Theo", "put", [{ itemName: "oak_log", count: 5 }], END);
  const rows = (await data.query(grantSql("Ayla", "THEO", "put")!)).map((row) => grantRow(Object.values(row) as (string | number | null)[]));
  assert.deepEqual(rows, [{ item: "oak_log", remaining: 5, expiresAt: "2026-12-24T12:00:00.000Z" }]);
  assert.equal(grantSql("Ayla", "Theo'", "put"), null);
});

test("a name that could break the statement gives none", () => {
  assert.equal(grantSql("Ayla", "Theo'", "take"), null);
  assert.equal(grantSql("Ay'la", "Theo", "take"), null);
  assert.equal(grantSql("Ayla", "", "take"), null);
  assert.equal(grantSql("Ayla", "a".repeat(17), "take"), null);
  assert.notEqual(grantSql("Ayla", "a".repeat(16), "take"), null);
});

test("a row that is no grant row reads as none", () => {
  const end = "2026-12-24T12:00:00.000Z";
  assert.deepEqual(grantRow(["bread", 0, end]), { item: "bread", remaining: 0, expiresAt: end });
  for (const row of [[], [null, 3, end], ["bread", null, end], ["bread", "3", end], ["bread", 3, null]]) assert.equal(grantRow(row), null, JSON.stringify(row));
});
