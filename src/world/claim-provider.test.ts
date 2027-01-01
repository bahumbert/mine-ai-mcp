// The judge's sign scan: a throwing scanner is logged, and the scan still waits for the claims to settle.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { type SignClaimsReader, scanSigns, setSignClaimsProvider, setSignScanner } from "./claim-provider.js";

test("a throwing scanner is logged as a failed scan, and the scan still waits for the claims to settle", async () => {
  const { bot } = createFakeBot();
  let settled = 0;
  const reader: SignClaimsReader = {
    all: () => [],
    others: () => [],
    at: () => null,
    settled: async () => {
      settled += 1;
    },
  };
  setSignClaimsProvider(bot, () => reader);
  setSignScanner(bot, () => {
    throw new Error("boom");
  });
  const lines: string[] = [];

  await scanSigns(bot, (line) => lines.push(line));

  assert.deepEqual(lines, ["[sign-scan] scan failed: boom"]);
  assert.equal(settled, 1, "the claims settle once after the failed scan");
});
