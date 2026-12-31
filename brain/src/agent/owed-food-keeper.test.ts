// What the runtime is told to keep back from automatic eating, as open trades come and go.
import assert from "node:assert/strict";
import test from "node:test";
import type { OwedItem } from "../relations/items.ts";
import { DEFAULT_POLICY, FakeRuntime } from "../testing.ts";
import { onClock } from "./agent-fixtures.test.ts";
import { keepOwedFood } from "./owed-food-keeper.ts";

const owes = (item: string, count: number, tradeId = "t1"): OwedItem => ({ item, count, partner: "Theo", tradeId });

/** A runtime whose policy reports a kept list, what is owed (set by the test), and the keeper's log. */
function keeper() {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, policy: { ...DEFAULT_POLICY, foodKept: [] } };
  let reads = 0;
  const status = runtime.status.bind(runtime);
  runtime.status = () => { reads++; return status(); };
  const owed: OwedItem[] = [];
  const log: string[] = [];
  const look = () => keepOwedFood({ owed: () => owed }, runtime, (line) => log.push(line));
  return { runtime, owed, log, look, reads: () => reads };
}

test("what trades owe is sent summed per item, once, and the empty list after the last trade; nothing owed reads nothing", onClock(async () => {
  const { look, owed, runtime, reads } = keeper();
  await look();
  assert.equal(reads(), 0);
  owed.push(owes("bread", 3), owes("cooked_beef", 4), owes("bread", 2, "t2"));
  await look();
  await look();
  assert.deepEqual(runtime.foodKeptSettings, [[{ item: "bread", count: 5 }, { item: "cooked_beef", count: 4 }]]);
  assert.equal(reads(), 1);
  owed.length = 0;
  await look();
  assert.deepEqual(runtime.foodKeptSettings.at(-1), []);
}));

test("while something is owed the list is read again every 30 s and sent again when the runtime lost it", onClock(async (clock) => {
  const { look, owed, runtime, reads } = keeper();
  owed.push(owes("bread", 5));
  await look();
  // A death: the runtime's session override is gone.
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, foodKept: [] } };
  await clock.advance(29_999);
  await look();
  assert.equal(reads(), 1);
  await clock.advance(1);
  await look();
  assert.equal(runtime.foodKeptSettings.length, 2);
  await clock.advance(30_000);
  await look();
  assert.equal(reads(), 3);
  assert.equal(runtime.foodKeptSettings.length, 2, "a list the runtime still reports is not sent again");
}));

test("a refused send is made again at the next look and logged once", onClock(async () => {
  const { look, owed, runtime, log } = keeper();
  owed.push(owes("bread", 5));
  const send = runtime.setFoodKept.bind(runtime);
  runtime.setFoodKept = async () => false;
  await look();
  await look();
  assert.equal(log.length, 1);
  runtime.setFoodKept = send;
  await look();
  assert.deepEqual(runtime.foodKeptSettings, [[{ item: "bread", count: 5 }]]);
}));

test("a send refused at the 30 s recheck is made again at the next look", onClock(async (clock) => {
  const { look, owed, runtime } = keeper();
  owed.push(owes("bread", 5));
  await look();
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, foodKept: [] } };
  const send = runtime.setFoodKept.bind(runtime);
  runtime.setFoodKept = async () => false;
  await clock.advance(30_000);
  await look();
  runtime.setFoodKept = send;
  await look();
  assert.equal(runtime.foodKeptSettings.length, 2);
}));

test("a runtime that reports no kept list is sent nothing", onClock(async () => {
  const { look, owed, runtime } = keeper();
  runtime.snapshot = { ...runtime.snapshot, policy: { ...DEFAULT_POLICY } };
  owed.push(owes("bread", 5));
  await look();
  assert.deepEqual(runtime.foodKeptSettings, []);
}));

test("a failed status read is tried at the next look, and one send is under way at a time", onClock(async () => {
  const { look, owed, runtime, log } = keeper();
  owed.push(owes("bread", 5));
  const status = runtime.status;
  runtime.status = async () => { throw new Error("no answer"); };
  await look();
  assert.match(log[0]!, /no answer/u);
  runtime.status = status;
  await Promise.all([look(), look()]);
  assert.equal(runtime.foodKeptSettings.length, 1);
}));
