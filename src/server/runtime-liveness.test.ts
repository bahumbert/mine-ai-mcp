import assert from "node:assert/strict";
import test from "node:test";
import { executionChannel, type ExecutionEvent } from "../execution/execution-scope.js";
import { RUNTIME_HEARTBEAT_MS, reportRuntimeLiveness, type LivenessPort, type RuntimeMessage } from "./runtime-liveness.js";

/**
 * A liveness port with a manual clock and a captured timer tick: no real wait. `hold()` keeps each send's callback
 * until `release()`, as an IPC write still in flight (unverified in Bun: spec I1 reading 2).
 */
function recordingPort() {
  let now = 0;
  let holding = false;
  let tick: (() => void) | null = null;
  const sent: RuntimeMessage[] = [];
  const held: Array<() => void> = [];
  const port: LivenessPort = {
    send(message, done) {
      sent.push(message);
      if (holding) held.push(done);
      else done();
    },
    connected: () => true,
    now: () => now,
    every(fire, ms) {
      assert.equal(ms, RUNTIME_HEARTBEAT_MS);
      tick = fire;
      return () => {
        tick = null;
      };
    },
  };
  return {
    port,
    sent,
    at(ms: number) {
      now = ms;
    },
    fire(ms: number) {
      now = ms;
      tick?.();
    },
    hold() {
      holding = true;
    },
    release() {
      holding = false;
      for (const done of held.splice(0)) done();
    },
  };
}

function ofKind<K extends RuntimeMessage["kind"]>(sent: RuntimeMessage[], kind: K) {
  return sent.filter((message): message is Extract<RuntimeMessage, { kind: K }> => message.kind === kind);
}

function executionEvent(): ExecutionEvent {
  return {
    kind: "entered",
    reason: null,
    scopeId: "scope-1",
    owner: { bot: "Brea", operation: "route", targetId: null },
    at: 900,
    sequence: 1,
    phase: "route",
    activePhase: "route",
  };
}

test("lastLateMs is the gap past one period: 350 when late, 0 when on time or early, never negative", () => {
  const recorder = recordingPort();
  using _live = reportRuntimeLiveness(recorder.port);
  // Gaps: first fire (none), 250 (on time), 250 (on time), 600 (late by 350), 100 (early, clamped to 0).
  for (const ms of [0, 250, 500, 1100, 1200]) recorder.fire(ms);
  const beats = ofKind(recorder.sent, "heartbeat");
  assert.deepEqual(
    beats.map((beat) => beat.timer?.lastLateMs),
    [0, 0, 0, 350, 0],
  );
});

test("fires skipped behind a held send are counted", () => {
  const recorder = recordingPort();
  using _live = reportRuntimeLiveness(recorder.port);
  recorder.hold();
  for (const ms of [250, 500, 750, 1000, 1250]) recorder.fire(ms);
  assert.equal(ofKind(recorder.sent, "heartbeat").length, 1);
  recorder.release();
  recorder.fire(1500);
  recorder.fire(1750);
  const beats = ofKind(recorder.sent, "heartbeat");
  assert.equal(beats.length, 3);
  assert.equal(beats[1].timer?.skipped, 4);
  assert.equal(beats[2].timer?.skipped, 0);
});

test("disposing the liveness stops the beat and the execution feed", () => {
  const recorder = recordingPort();
  const live = reportRuntimeLiveness(recorder.port);
  recorder.fire(250);
  const sentBefore = recorder.sent.length;
  live[Symbol.dispose]();
  recorder.fire(500);
  executionChannel.publish(executionEvent());
  assert.equal(recorder.sent.length, sentBefore);
});

test("an execution message carries the timer", () => {
  const recorder = recordingPort();
  using _live = reportRuntimeLiveness(recorder.port);
  recorder.fire(250);
  recorder.at(900);
  executionChannel.publish(executionEvent());
  const executions = ofKind(recorder.sent, "execution");
  assert.equal(executions.length, 1);
  assert.equal(executions[0].timer?.sinceLastFireMs, 650);
});
