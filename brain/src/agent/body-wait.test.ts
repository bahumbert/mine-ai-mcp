// Tests of the wait for a stopped body: its bound per try, the once-only log and journal, and the once-only return.
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_ERROR_WAIT_MS } from "../model-wait.ts";
import { BodyStopped } from "../runtime-stopped.ts";
import { BodyWait } from "./body-wait.ts";

function recordedWait() {
  const lines: string[] = [], steps: (string | null)[] = [], waits: number[] = [];
  const wait = new BodyWait((line) => lines.push(line), (step) => steps.push(step), async (ms) => { waits.push(ms); });
  return { wait, lines, steps, waits };
}

test("a body that met no stop says nothing when a call is answered", () => {
  const { wait, lines, steps } = recordedWait();
  wait.back();
  assert.deepEqual([lines, steps], [[], []]);
});

test("each try of a stopped body waits MAX_ERROR_WAIT_MS, and the stop is logged and journaled once", async () => {
  const { wait, lines, steps, waits } = recordedWait();
  const stopped = new BodyStopped("[RUNTIME_STOPPED] x");
  for (let tries = 0; tries < 3; tries += 1) await wait.enter(stopped);
  assert.deepEqual(waits, [MAX_ERROR_WAIT_MS, MAX_ERROR_WAIT_MS, MAX_ERROR_WAIT_MS], "a minute per try, not less");
  assert.deepEqual(lines, ["body stopped: [RUNTIME_STOPPED] x; waiting for the host to be restarted"]);
  assert.deepEqual(steps, ["body stopped"]);
});

test("the return is said once and clears the state; a stop after it is said again", async () => {
  const { wait, lines, steps } = recordedWait();
  const stopped = new BodyStopped("[RUNTIME_STOPPED] x");
  await wait.enter(stopped);
  wait.back();
  wait.back();
  assert.equal(lines.filter((line) => /^body back after \d+ s$/u.test(line)).length, 1, "back is said once");
  assert.deepEqual(steps, ["body stopped", null]);
  await wait.enter(stopped);
  assert.equal(lines.filter((line) => line.startsWith("body stopped:")).length, 2, "a second stop after the return is said again");
});
