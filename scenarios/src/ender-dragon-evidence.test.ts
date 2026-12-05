import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock } from "../../src/test-support/fake-bot/index.ts";
import { createMinecraftRuntime } from "../../src/runtime/minecraft-runtime.ts";
import { createCombatController } from "../../src/survival/control/combat/controller.ts";
import { defineAction, actionResultSchema } from "../../src/actions/action.ts";
import { z } from "zod";
import * as driver from "./ender-dragon.ts";
for (const rate of [20, 10]) for (const exit of ["cancel", "run_throw", "disposal_throw", "fulfilled_then_cancel", "success", "disconnect", "open_failure"] as const)
  test(`the actual driver keeps call identity through ${exit} at ${rate} tps`, async () => {
  const run = (driver as unknown as { runWithRuntime?: (context: unknown, open: unknown, create: unknown) => Promise<unknown> }).runWithRuntime;
  assert.ok(run, "missing injectable driver wiring");
  const artifacts = mkdtempSync("/dev/shm/perch-evidence-"), previous = process.env.MINE_LABS_ARTIFACTS_DIR;
  process.env.MINE_LABS_ARTIFACTS_DIR = artifacts;
  const h = createFakeBot({ dimension: "the_end", clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate },
    entities: { 42: { name: "ender_dragon", position: { x: 0, y: 70, z: 0 }, metadata: { 9: 200, 16: 0 } } } });
  using _timers = h.clock.install();
  const controller = new AbortController(), failure = new Error("failed call"), disposalFailure = new Error("failed disposal");
  let attacks = 0, listener: ((event: unknown) => void) | undefined, detachments = 0, release!: () => void, disposing!: () => void, attacked!: () => void;
  const attackSeen = new Promise<void>(resolve => { attacked = resolve; });
  const deferred = new Promise<void>(resolve => { release = resolve; });
  const disposalStarted = new Promise<void>(resolve => { disposing = resolve; });
  const combat = { onDecision(fn: (event: unknown) => void) { listener = fn; return () => { listener = undefined; detachments++; }; } };
  const event = (reason: string) => listener?.({ kind: "response", evidence: { boundary: "dragon_perch", reason, details: { requestId: 7 } } });
  const open = async (_context: unknown, _id: string, options: { createCombatController: (...args: never[]) => unknown }) => {
    if (exit === "disconnect") {
      const runtime = await createMinecraftRuntime(h.bot, { botData: { storage: { kind: "temporary" }, identity: { worldId: "e3", scope: { kind: "bot", botId: "e3" } } },
        createCombatController: options.createCombatController as typeof createCombatController });
      const action = defineAction({ name: "prepare_dragon_perch", description: "disconnect during cleanup", inputSchema: z.object({}),
        resultSchema: actionResultSchema({}), formatResult: r => r.status, parse: () => ({}), execution: { kind: "task" },
        execute: async () => { event("entrance_attempt_started"); h.bot.quit("socket closed"); await deferred; event("entrance_attempt_released"); return { status: "succeeded" as const }; } });
      return { actions: [action], status: () => runtime.status(), run: () => runtime.run(action, {}),
        async [Symbol.asyncDispose]() { disposing(); await runtime.close(); } };
    }
    options.createCombatController();
    if (exit === "open_failure") throw failure;
    return { actions: [{ name: "prepare_dragon_perch" }, { name: "attack_dragon_perch" }], status: () => ({ busy: false }),
      async run(action: { name: string }) {
        if ((exit === "fulfilled_then_cancel" || exit === "success") && action.name === "prepare_dragon_perch")
          return { action: action.name, durationMs: 0, result: { status: "succeeded", combat: {
            outcome: "perch_ready", attacks: 0, healthBefore: null, healthAfter: null, reason: null } } };
        if (exit === "fulfilled_then_cancel" && ++attacks === 1) {
          event("entrance_attempt_started"); return { action: action.name, durationMs: 0, result: { status: "succeeded", combat: {
            outcome: "perch_ended", attacks: 0, healthBefore: null, healthAfter: null, reason: null } } };
        }
        event("entrance_attempt_started"); await h.clock.advance(250);
        if (exit === "success") {
          h.combat.updateEntityHealth(42, 0); attacked();
          return { action: action.name, durationMs: 0, result: { status: "succeeded", combat: {
            outcome: "dragon_died", attacks: 0, healthBefore: 200, healthAfter: 0, reason: null } } };
        }
        if (exit === "cancel" || exit === "fulfilled_then_cancel") controller.abort(failure); throw failure;
      },
      async [Symbol.asyncDispose]() { disposing(); await deferred; event("entrance_attempt_released");
        if (exit === "disposal_throw") throw disposalFailure; } };
  };
  const context = { bot: h.bot, signal: controller.signal, log() {}, progress() {},
    scenario: scenarioDefinitionSchema.parse({ params: { phase: "perch", call_gap_ticks: 0 }, goal: { kind: "completion" } }) };
  try {
    const pending = run(context, open, exit === "disconnect" ? (...args: Parameters<typeof createCombatController>) => {
      const real = createCombatController(...args); return { ...real, onDecision(fn: (event: unknown) => void) { const recorder = !listener; if (recorder) listener = fn; const off = real.onDecision(fn); return () => { if (recorder) { listener = undefined; detachments++; } off(); }; } };
    } : () => combat).catch(error => error);
    if (exit === "open_failure") { assert.equal(await pending, failure); assert.equal(detachments, 1); return; }
    if (exit === "success") { await attackSeen; await h.clock.settle(disposalStarted, 30_000); }
    else await disposalStarted;
    assert.equal(detachments, 0); release(); const outcome = await pending;
    if (exit === "cancel" || exit === "fulfilled_then_cancel") assert.equal(outcome, failure);
    else if (exit === "success") assert.equal((outcome as { status: string }).status, "succeeded");
    else if (exit === "disposal_throw") assert.equal(outcome, disposalFailure);
    else assert.equal((outcome as { status: string }).status, "failed");
    const rows = readFileSync(path.join(artifacts, "perch-decisions.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const sequence = exit === "fulfilled_then_cancel" ? 3 : exit === "success" ? 2 : 1;
    const action = exit === "fulfilled_then_cancel" || exit === "success" ? "attack_dragon_perch" : "prepare_dragon_perch";
    const originalSequence = exit === "fulfilled_then_cancel" ? 2 : sequence;
    assert.deepEqual(rows.map(row => [row.callSequence, row.action, row.reason]), [
      [originalSequence, action, "entrance_attempt_started"],
      ...(exit === "fulfilled_then_cancel" ? [[originalSequence, action, "entrance_attempt_started"]] : []),
      [originalSequence, action, "entrance_attempt_released"]]);
    const calls = readFileSync(path.join(artifacts, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const terminal = calls.at(-1); assert.deepEqual([calls.length, terminal.callSequence, terminal.name, terminal.cause],
      [sequence * 2, sequence, action, exit === "success" || exit === "disconnect" ? undefined : String(failure)]);
    assert.equal(terminal.durationMs, exit === "disconnect" ? 0 : 250);
    if (exit === "success") assert.equal(terminal.output.result.combat.outcome, "dragon_died");
    if (exit === "disconnect") { assert.equal(terminal.output.result.status, "failed"); assert.match(terminal.output.result.error, /MINECRAFT_DISCONNECTED/); }
    if (exit === "fulfilled_then_cancel") assert.equal(calls[1].output.result.status, "succeeded");
    assert.equal(detachments, 1);
  } finally {
    release();
    if (previous === undefined) delete process.env.MINE_LABS_ARTIFACTS_DIR; else process.env.MINE_LABS_ARTIFACTS_DIR = previous;
    rmSync(artifacts, { recursive: true, force: true });
  }
});
