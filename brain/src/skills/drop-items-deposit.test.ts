// What a drop_item still buries once its deposit into the bot's own chest ended short, was cut or was not confirmed.
import assert from "node:assert/strict";
import test from "node:test";
import { useContainerOutcomes } from "#src/actions/use-container/contract.ts";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { nextDropFinishes, OWN_CHEST } from "./drop-fixtures.test.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const CLOSED_WINDOW = useContainerOutcomes.windowClosedOnDeposit("16 cobblestone", true);
const UNCONFIRMED = useContainerOutcomes.countUnknown(true, "deposit");
const CUT_BODY = "Cancelled: the survival reflex took the body.";
const IN_CHEST = "stored 16 cobblestone in your chest at x=6 y=64 z=0";
const ROOM = "the inventory has room again: 35 of 36 slots free";

/** A deposit of 16 of 64 cobblestone that ends `status`, `left` then carried: the whole result, and the counts then buried. */
const DEPOSIT_ENDS = [
  { name: "all of it in before the window closed", status: "partial" as const, error: CLOSED_WINDOW, left: 48, ended: "done", buried: [], detail: `${IN_CHEST}; the chest at x=6 y=64 z=0: ${CLOSED_WINDOW}; ${ROOM}` },
  { name: "a part in", status: "partial" as const, error: "cut", left: 58, ended: "done", buried: [10], detail: `part of the deposit reached your chest at x=6 y=64 z=0 (cut); buried 10 cobblestone; ${ROOM}` },
  { name: "cut with all of it in", status: "cancelled" as const, error: CUT_BODY, left: 48, ended: "done", buried: [], detail: `${IN_CHEST}; ${ROOM}` },
  { name: "unconfirmed with all of it in", status: "failed" as const, error: UNCONFIRMED, left: 48, ended: "done", buried: [], detail: `${IN_CHEST}; ${ROOM}` },
  { name: "cut with a part in", status: "cancelled" as const, error: CUT_BODY, left: 58, ended: "failed", buried: [], detail: `${CUT_BODY} (the body was taken: a reflex or an event cut it short; send drop_item for the 10 cobblestone still to give up when it is over); stored 6 cobblestone in your chest at x=6 y=64 z=0` },
  { name: "cut before any of it went in", status: "cancelled" as const, error: CUT_BODY, left: 64, ended: "failed", buried: [], detail: `${CUT_BODY} (the body was taken: a reflex or an event cut it short; send drop_item for the 16 cobblestone still to give up when it is over)` },
  { name: "unconfirmed with the bag not resent", status: "failed" as const, error: UNCONFIRMED, left: 64, ended: "failed", buried: [], detail: `how much of the 16 cobblestone went into your chest at x=6 y=64 z=0 is not known (${UNCONFIRMED}); nothing was buried: check what you carry, then send drop_item for what you still mean to give up` },
];

/** A bot with 64 cobblestone and its own chest, whose next burial buries `buries`. */
function carryingCobblestone(buries: number): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 64 }] };
  runtime.containers = [OWN_CHEST];
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "cobblestone", dropped: buries }] });
  return runtime;
}

/** The next deposit ends `status` with `left` cobblestone then carried. */
function depositEnds(runtime: FakeRuntime, status: "partial" | "cancelled" | "failed", error: string, left: number): void {
  runtime.failNext.use_container = { status, error, effect: () => void (runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: left }] }) };
}

const drop = (runtime: FakeRuntime, items: readonly { readonly item: string; readonly count: number }[]) =>
  runStep(stepSchema.parse({ skill: "drop_item", items }), { ...contextFor(runtime), self: "Ayla" });

/** What each burial sent. */
const buriedBy = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "drop_item").flatMap((call) => call.input.items);

test("a deposit that ended short, cut or unconfirmed buries only what is surely still owed and says what is in the chest; the next drop runs", async () => {
  for (const row of DEPOSIT_ENDS) {
    const runtime = carryingCobblestone(row.buried[0] ?? 16);
    depositEnds(runtime, row.status, row.error, row.left);

    const result = await drop(runtime, [{ item: "cobblestone", count: 16 }]);

    assert.deepEqual([result.status, result.status === "stopped" ? "" : result.detail, buriedBy(runtime)], [row.ended, row.detail, row.buried.map((count) => ({ item_name: "cobblestone", count }))], row.name);
    await nextDropFinishes(runtime);
  }
});

/** A bot asked to drop one item in two entries of `count` each, and the one count then buried. */
const TWO_ENTRIES = [
  {
    name: "what a deposit in part still owes of both together is buried", item: "cobblestone", count: 16, buried: 16,
    bot: () => {
      const runtime = carryingCobblestone(16);
      depositEnds(runtime, "partial", "cut", 48);
      return runtime;
    },
  },
  {
    name: "both entries of a kept tool still keep one", item: "stone_pickaxe", count: 1, buried: 1,
    bot: () => {
      const runtime = new FakeRuntime();
      runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "stone_pickaxe", count: 2, families: ["pickaxe"] }] };
      return runtime;
    },
  },
];

test("two entries of one item are one count", async () => {
  for (const { name, item, count, buried, bot } of TWO_ENTRIES) {
    const runtime = bot();

    await drop(runtime, [{ item, count }, { item, count }]);

    assert.deepEqual(buriedBy(runtime), [{ item_name: item, count: buried }], name);
  }
});
