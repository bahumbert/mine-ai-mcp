// Waits on a store answer for an action: a cut read or write answers at once, and with no cancel an answer or failure passes as it is.
import assert from "node:assert/strict";
import test from "node:test";
import { watch } from "../test-support/pending.js";
import { settleWrites } from "../test-support/stderr.js";
import { StoreWriteCut, waitForStore } from "./store-wait.js";

const never = () => new Promise<never>(() => {});

test("a store answer or failure that arrives with no cancel reaches the caller as it is, not as a cut", async () => {
  const failure = new Error("disk full");
  for (const kind of ["read", "write"] as const) {
    assert.equal(await waitForStore(Promise.resolve(7), new AbortController().signal, kind), 7);
    assert.equal(await waitForStore(Promise.resolve(8), undefined, kind), 8);
    const caught = await waitForStore(Promise.reject(failure), new AbortController().signal, kind).catch((e: unknown) => e);
    assert.equal(caught, failure);
  }
});

test("a read or write cut by its cancel rejects at once: a read with the signal's reason, a write as StoreWriteCut carrying it", async () => {
  for (const kind of ["read", "write"] as const) {
    const cut = new AbortController();
    const pending = waitForStore(never(), cut.signal, kind);
    const state = watch(pending);
    cut.abort("reflex");
    await settleWrites();
    assert.equal(state.over, true, `the ${kind} does not wait for the held store`);
    const error = await pending.catch((caught: unknown) => caught);
    if (kind === "write") {
      assert.ok(error instanceof StoreWriteCut);
      assert.equal(error.reason, "reflex");
    } else {
      assert.equal(error, "reflex");
    }
  }
});

test("a write whose signal is already aborted is cut before it waits, and its late failure is not unhandled", async () => {
  let rejectLate!: (error: Error) => void;
  const late = new Promise<number>((_resolve, reject) => (rejectLate = reject));
  const error = await waitForStore(late, AbortSignal.abort("gone"), "write").catch((caught: unknown) => caught);
  assert.ok(error instanceof StoreWriteCut);
  assert.equal(error.reason, "gone");
  rejectLate(new Error("disk full after the cut"));
  await settleWrites();
});
