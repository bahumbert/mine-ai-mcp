/** The freeze-pipe reader on a PassThrough: split and joined lines, a replaced child, a cut last line, a stream error. */
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { PassThrough } from "node:stream";
import { afterFreezePipeDrained, FREEZE_PIPE_DRAIN_MS, readFreezePipe, type FreezePipeEvent } from "./runtime-freeze-pipe.js";

/** A reader on a fresh pipe, collecting what it delivers in order. */
function readerOf(isCurrent: () => boolean = () => true) {
  const events: FreezePipeEvent[] = [];
  const pipe = new PassThrough();
  const finish = readFreezePipe(pipe, isCurrent, (event) => events.push(event));
  return { pipe, events, finish };
}

/** Writes one chunk and resolves once the reader has taken it (its `data` listener runs before this one). */
async function send(pipe: PassThrough, text: string): Promise<void> {
  const taken = once(pipe, "data");
  pipe.write(text);
  await taken;
}

test("a line split over two chunks is delivered once, whole", async () => {
  const { pipe, events } = readerOf();
  await send(pipe, '{"bot":"Ken');
  await send(pipe, 'ji"}\n');
  assert.deepEqual(events, [{ kind: "record", record: { bot: "Kenji" } }]);
});

test("two lines in one chunk are two records, in order", async () => {
  const { pipe, events } = readerOf();
  await send(pipe, '{"a":1}\n{"a":2}\n');
  assert.deepEqual(events, [
    { kind: "record", record: { a: 1 } },
    { kind: "record", record: { a: 2 } },
  ]);
});

test("a replaced child's lines, and its cut last line, are not delivered", async () => {
  let current = true;
  const { pipe, events, finish } = readerOf(() => current);
  current = false;
  await send(pipe, '{"a":1}\n{"cut"');
  finish();
  assert.deepEqual(events, []);
});

test("a last line no newline completed is delivered once, by the first of finish calls", async () => {
  const { pipe, events, finish } = readerOf();
  await send(pipe, '{"cut"');
  finish();
  finish();
  assert.deepEqual(events, [{ kind: "unreadable", reason: "cut off before its newline", text: '{"cut"' }]);
});

test("a stream error is delivered as unreadable, and the next line is still read", async () => {
  const { pipe, events } = readerOf();
  pipe.emit("error", new Error("boom"));
  await send(pipe, '{"a":1}\n');
  assert.deepEqual(events, [
    { kind: "unreadable", reason: "freeze pipe error: boom", text: "" },
    { kind: "record", record: { a: 1 } },
  ]);
});

/** A manual `after`: records its timers so a test fires or counts them. */
function manualAfter() {
  const timers = new Map<number, { ms: number; fire: () => void }>();
  let next = 0;
  const after = (ms: number, fire: () => void) => {
    const id = next++;
    timers.set(id, { ms, fire });
    return () => { timers.delete(id); };
  };
  return { after, timers };
}

/** How many `end` and `close` listeners a pipe has (T6: the drain wait leaves none of its own). */
const endListeners = (pipe: PassThrough) => [pipe.listenerCount("end"), pipe.listenerCount("close")];

test("the drain wait ends with the pipe's end, once, and leaves no timer or listener", async () => {
  const { pipe } = readerOf();
  const { after, timers } = manualAfter();
  const before = endListeners(pipe);
  let calls = 0;
  afterFreezePipeDrained(pipe, after, () => { calls++; });
  assert.equal(calls, 0, "a pipe still open is waited for");
  assert.deepEqual([...timers.values()].map((timer) => timer.ms), [FREEZE_PIPE_DRAIN_MS]);
  pipe.end();
  await once(pipe, "close"); // `close` follows `end`: a second call by either would be seen by now
  assert.equal(calls, 1);
  assert.equal(timers.size, 0, "the bound's timer is cancelled by the end");
  assert.deepEqual(endListeners(pipe), before, "the wait's end and close listeners are removed");
});

test("the drain wait ends at its bound when the pipe never ends, once, and ignores a later end", async () => {
  const { pipe } = readerOf();
  const { after, timers } = manualAfter();
  const before = endListeners(pipe);
  let calls = 0;
  afterFreezePipeDrained(pipe, after, () => { calls++; });
  [...timers.values()][0]!.fire();
  assert.equal(calls, 1);
  assert.deepEqual(endListeners(pipe), before, "the timer path removes the listeners too");
  pipe.end();
  await once(pipe, "close");
  assert.equal(calls, 1, "the pipe's end after the bound calls nothing more");
});

// An already ended pipe and a destroyed one (an error closed it) are both drained: nothing is left to wait for.
for (const [name, close] of [["ended", (pipe: PassThrough) => pipe.end()], ["destroyed", (pipe: PassThrough) => pipe.destroy()]] as const) {
  test(`the drain wait of a pipe that has already ${name} calls at once and starts no timer`, async () => {
    const { pipe } = readerOf();
    close(pipe);
    await once(pipe, "close");
    const { after, timers } = manualAfter();
    let calls = 0;
    afterFreezePipeDrained(pipe, after, () => { calls++; });
    assert.equal(calls, 1);
    assert.equal(timers.size, 0);
  });
}
