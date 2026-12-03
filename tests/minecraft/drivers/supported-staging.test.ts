import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import path from "node:path";
import { compileScenario, launchScenarioClient, loadScenario, scenarioDefinitionSchema, scenarioSchema } from "mine-labs";
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { createTerminalEvidence } from "../../../node_modules/mine-labs/src/trial/terminal-evidence.ts";
import { installNativeDigClock } from "../../../src/navigation/index.ts";
import { createMinecraftRuntime } from "../../../src/runtime/minecraft-runtime.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { useNativeDigging } from "../../../src/test-support/fake-bot/native-digging.ts";
import { carriedCount } from "../../../src/world/inventory-count.ts";
import { returnToStaging } from "../../../scenarios/src/dragon-first-entry.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import * as staging from "./supported-staging.ts";
import * as condition from "./supported-staging-condition.ts";
import { residualDigest, verifyResidual } from "./residual-verification.ts";
import * as residualVerification from "./residual-verification.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

/** Deliver software-control input through the same external manifest boundary as native runs. */
function stagingInput(artifacts: string, scenario: string, rate: number): void {
  const input = path.join(artifacts, "input"), frozen = path.join(input, "residual-source");
  mkdirSync(frozen, { recursive: true });
  const source = readFileSync(path.join(import.meta.dirname, "supported-staging-condition.ts"), "utf8");
  writeFileSync(path.join(frozen, "supported-staging-condition.ts"), source);
  const manifest = JSON.stringify({ version: 1, sourceHead: "a".repeat(40), scenario, rate,
    conditionEntry: "supported-staging-condition.ts", files: { "supported-staging-condition.ts": residualDigest(source) } });
  process.env.MINE_AI_RESIDUAL_INPUT = path.join(input, "manifest.json");
  writeFileSync(process.env.MINE_AI_RESIDUAL_INPUT, manifest);
  process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST = residualDigest(manifest);
}

test("supported staging translates both the column and crystal into the actor's arena", () => {
  const scenario = scenarioDefinitionSchema.parse({
    players: [{ name: "Actor", pos: [12.5, 64, 0.5] }],
    params: { column: [12, 61, 0], crystal: [0.5, 67, 20.5], rate: 10 },
    goal: { kind: "completion" },
  });
  assert.deepEqual(staging.supportedStagingCoordinates({ scenario, arena: arenaFrame({ x: 64, z: -1536 }) }), {
    column: [76, 61, -1536], crystal: [64.5, 67, -1515.5], rate: 10,
  });
});

test("the fixture translates every declared staircase cell without changing its recorded loadout", () => {
  const scenario = scenarioDefinitionSchema.parse({
    players: [{ name: "Actor", pos: [12.5, 64, 0.5] }],
    params: { column: [12, 61, 0], crystal: [0.5, 64, 20.5], rate: 10,
      staircase: [{ position: [1, 60, 18], blockName: "end_stone" }], loadout: [[39, "end_stone", 9, 0]] },
    goal: { kind: "completion" },
  });
  assert.deepEqual(staging.supportedStagingCoordinates({ scenario, arena: arenaFrame({ x: 64, z: -1536 }) }), {
    column: [76, 61, -1536], crystal: [64.5, 64, -1515.5], rate: 10,
    staircase: [{ position: [65, 60, -1518], blockName: "end_stone" }], loadout: [[39, "end_stone", 9, 0]],
  });
});

test("the two exclusive End scenes differ only in name and actual/reset tick rate", async () => {
  const [fast, slow] = await Promise.all([20, 10].map(rate =>
    loadScenario(`tests/minecraft/scenarios/dragon/supported-staging-${rate}.yaml`)));
  const normalize = (scene: typeof fast, rate: number) => {
    assert.deepEqual(scene.tags, ["regression", "exclusive"]);
    assert.equal(scene.world.dimension, "the_end");
    assert.ok(scene.setup?.includes(`tick rate ${rate}`));
    assert.ok(scene.reset?.includes(`tick rate ${rate}`));
    assert.equal(scene.client.env.MINE_AI_RAISED_STEP_TERMINAL, undefined);
    const region = compileScenario(scene).region;
    assert.ok(region, "fixture geometry must be pinned");
    assert.ok(region.minX <= -15 && region.maxX >= 15 && region.minZ <= -6 && region.maxZ >= 36,
      `compiled pin omits fixture cells: ${JSON.stringify(region)}`);
    return { ...scene, name: "same-scene", params: { ...scene.params, rate: 0 },
      setup: scene.setup?.filter(line => !line.startsWith("tick rate ")),
      reset: scene.reset?.filter(line => !line.startsWith("tick rate ")) };
  };
  assert.deepEqual(normalize(fast, 20), normalize(slow, 10));
});

test("the actual host loads the declared driver and passes the frozen witness identity at both rates", async () => {
  for (const rate of [20, 10]) for (const fault of ["none", "missing", "digest", "source", "json"] as const) {
    await using root = await mkdtempDisposable("/dev/shm/staging-host-");
    const artifacts = path.join(root.path, "artifacts"), frozen = path.join(root.path, "residual-source");
    mkdirSync(artifacts); mkdirSync(frozen);
    const source = readFileSync(path.join(import.meta.dirname, "supported-staging-condition.ts"), "utf8");
    writeFileSync(path.join(frozen, "supported-staging-condition.ts"), source);
    const scene = await loadScenario(`tests/minecraft/scenarios/dragon/supported-staging-${rate}.yaml`);
    const manifest = JSON.stringify({ version: 1, scenario: scene.name, rate, sourceHead: "a".repeat(40),
      conditionEntry: "supported-staging-condition.ts", files: { "supported-staging-condition.ts": residualDigest(source) } });
    const manifestFile = path.join(root.path, "residual-manifest.json");
    writeFileSync(manifestFile, manifest);
    if (fault === "json") writeFileSync(manifestFile, "{");
    if (fault === "source") writeFileSync(path.join(frozen, "supported-staging-condition.ts"), "altered\n");
    const driver = path.resolve("tests/minecraft", scene.client.args[1]!);
    const scenario = scenarioSchema.parse({ ...scene, params: { ...scene.params, loadout: [[0, "end_stone", 1, 0]] },
      client: { ...scene.client, cwd: undefined, command: process.execPath,
        args: ["--preload", path.join(import.meta.dirname, "residual-host-lifetime.test.ts"),
          path.resolve("tests/minecraft/client-host.ts"), driver],
        env: { ...scene.client.env, MINE_AI_RAISED_STEP_TERMINAL: "1", RESIDUAL_HOST_CONTROL: "1", RESIDUAL_HOST_RATE: String(rate), RESIDUAL_HOST_FAULT: "none",
          MINE_AI_RESIDUAL_INPUT: fault === "missing" ? "" : manifestFile,
          MINE_AI_RESIDUAL_MANIFEST_DIGEST: fault === "digest" ? "0".repeat(64) :
            residualDigest(fault === "json" ? "{" : manifest) } } });
    const stop = new AbortController(), completion = Promise.withResolvers<ClientCompletion>();
    const producer = createTerminalEvidence({ scenario, runDir: root.path, signal: stop.signal })!;
    producer.measurementStarted = true;
    const { client, ...definition } = scenario;
    const logs: string[] = [];
    const child = launchScenarioClient({ client, scenario: definition, host: "127.0.0.1", port: 1, username: "Actor",
      version: "1.21.4", artifactsDirectory: artifacts, log: line => logs.push(line), onChat() {},
      onCompletion: result => completion.resolve(result) });
    try {
      await child.ready; child.arranged(); await child.prepared; child.start();
      const answer = await completion.promise;
      assert.equal(answer.status, "failed", logs.join("\n"));
      if (fault !== "none") {
        assert.match(answer.detail ?? "", fault === "missing" ? /absolute frozen manifest/u : fault === "json" ? /JSON/u : /digest/u);
        assert.equal(logs.some(line => line.includes("CALL ")), false);
        assert.throws(() => readFileSync(path.join(artifacts, "residual.jsonl")), /ENOENT/u);
        continue;
      }
      assert.match(answer.detail ?? "", /Invalid recorded inventory slot 0/u);
      assert.equal(readFileSync(path.join(artifacts, "residual-manifest.json"), "utf8"), manifest);
      assert.equal(readFileSync(path.join(artifacts, "residual-source/supported-staging-condition.ts"), "utf8"), source);
      const result = { scenario: scene.name!, outcome: "fail" as const, elapsedMs: 0,
        goal: { state: "failed" as const, detail: "invalid loadout" }, goalText: "completion" };
      await producer.cutoff(result); await producer.attempt(() => child.stop("native cleanup")); await producer.finalize(result);
      writeFileSync(path.join(root.path, "results.json"), JSON.stringify(result));
      const rows = readFileSync(path.join(artifacts, "residual.jsonl"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
      assert.equal(rows[0].data.manifestDigest, residualDigest(manifest));
      assert.deepEqual(await verifyResidual(root.path, manifestFile), { complete: true, runtimeBoundary: "ended",
        exercised: false, condition: false, success: false, deaths: 0 });
    } finally { stop.abort(); await child.stop("control complete"); }
  }
});

test("the physical driver refuses an already-cancelled trial without taking the body", async () => {
  const h = createFakeBot();
  const controller = new AbortController();
  controller.abort(new Error("preflight cancelled"));
  const scenario = scenarioDefinitionSchema.parse({ players: [{ name: "Actor", pos: [12, 64, 0] }], goal: { kind: "completion" } });
  let calls = 0;
  const context = scenarioTestContext({ bot: h.bot, scenario, call: async () => { calls++; throw new Error("unexpected call"); } });
  try {
    await assert.rejects(staging.run({ ...context, signal: controller.signal }), /preflight cancelled/u);
    assert.equal(calls, 0);
  } finally { h.server.stop(); }
});

test("the physical driver preserves a setup failure when observer cleanup also fails", async () => {
  await using artifacts = await mkdtempDisposable("/dev/shm/staging-cleanup-");
  const previous = [process.env.MINE_LABS_ARTIFACTS_DIR, process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST, process.env.MINE_AI_RESIDUAL_INPUT] as const;
  const h = createFakeBot();
  const controller = new AbortController();
  const scenario = scenarioDefinitionSchema.parse({ name: "staging-cleanup",
    params: { column: [12, 61, 0], crystal: [0.5, 64, 20.5], rate: 20,
      staircase: [], loadout: [[0, "end_stone", 1, 0]] }, goal: { kind: "completion" } });
  const context = scenarioTestContext({ bot: h.bot, scenario, call: async () => { throw new Error("unexpected call"); } });
  process.env.MINE_LABS_ARTIFACTS_DIR = artifacts.path;
  stagingInput(artifacts.path, scenario.name!, 20);
  try {
    await assert.rejects(staging.run({ ...context, signal: controller.signal,
      onNavigationEvent: () => () => { throw new Error("cleanup failed"); } }), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.match(String(error.errors[0]), /Invalid recorded inventory slot 0/u);
      assert.match(String(error.errors[1]), /residual cleanup failed/u);
      return true;
    });
  } finally {
    controller.abort();
    h.server.stop();
    for (const [index, key] of ["MINE_LABS_ARTIFACTS_DIR", "MINE_AI_RESIDUAL_MANIFEST_DIGEST", "MINE_AI_RESIDUAL_INPUT"].entries()) {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    }
  }
});

for (const rate of [20, 10]) for (const mode of [
  "normal", "hunger", "capture-nav", "capture-crystal", "capture-reflex", "abort-nav", "abort-crystal", "abort-reflex",
  "timeout-nav", "timeout-crystal", "timeout-reflex", "stock", "death", "footing-stalled",
] as const) {
  test(`the physical driver reaches a settled next crystal action after ${mode} on the real runtime at ${rate} tps`, async () => {
    await using directory = await mkdtempDisposable("/dev/shm/staging-next-");
    const artifacts = { path: path.join(directory.path, "artifacts") }; mkdirSync(artifacts.path);
    const previous = [process.env.MINE_LABS_ARTIFACTS_DIR, process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST, process.env.MINE_AI_RESIDUAL_INPUT] as const;
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const cells: Record<string, string> = {};
    for (let x = -15; x <= 15; x++) for (let z = -6; z <= 36; z++) cells[`${x},60,${z}`] = "end_stone";
    for (let y = 61; y <= 63; y++) cells[`12,${y},0`] = "end_stone";
    for (let x = -1; x <= 1; x++) for (let z = 19; z <= 21; z++)
      for (let y = 55; y <= 62; y++) cells[`${x},${y},${z}`] = "obsidian";
    cells["0,63,20"] = "bedrock";
    const h = createFakeBot({ clock, username: "Actor", server: { ticksPerSecond: rate }, dimension: "the_end",
      position: { x: 12.5, y: 64, z: 0.5 }, groundY: null, simulatePhysics: true, cells,
      carried: { end_stone: 9, stone_pickaxe: 1, diamond_sword: 1, cooked_beef: 2 },
      entities: { 42: { name: "end_crystal", position: new Vec3(0.5, 64, 20.5) } } });
    h.bot.setMaxListeners(50);
    useNativeDigging(h);
    installNativeDigClock(h.bot);
    const receipts: SurvivalReceipt[] = [], observers = new Set<(receipt: SurvivalReceipt) => void>();
    const botListeners = listenersAddedSince(h.bot), clientListeners = listenersAddedSince(h.bot._client);
    let injected = false;
    let stoppedAt: { age: number; tick: number } | undefined;
    const respawn = mode === "death" ? new Promise<void>(resolve => h.bot.once("spawn", resolve)) : undefined;
    const runtime = await createMinecraftRuntime(h.bot, { botData: { storage: { kind: "temporary" },
      identity: { worldId: "staging-next", scope: { kind: "bot", botId: h.bot.username } } },
      onSurvivalReceipt: receipt => {
        receipts.push(receipt);
        for (const observer of observers) observer(receipt);
        const target = mode.endsWith("-nav") ? "navigate" : mode.endsWith("-crystal") ? "destroy_end_crystal" : null;
        const reflex = mode.endsWith("-reflex") && receipt.source === "hunger_reflex" && receipt.kind === "claim";
        if (!injected && (reflex || (target && receipt.source === "body" && receipt.kind === "claim" && receipt.status.owner.current === target))) {
          injected = true;
          queueMicrotask(() => {
            if (mode.startsWith("timeout-")) setTimeout(() => controller.abort(new Error("host deadline during action")), 50);
            else if (mode.startsWith("abort-")) controller.abort(new Error("trial cancelled during action"));
            else {
              renameSync(`${artifacts.path}/residual.jsonl`, `${artifacts.path}/saved.jsonl`);
              mkdirSync(`${artifacts.path}/residual.jsonl`);
              h.bot.emit("physicsTick");
            }
          });
        }
      } });
    const scene = await loadScenario(`tests/minecraft/scenarios/dragon/supported-staging-${rate}.yaml`);
    const { client: _client, ...definition } = scene;
    scene.client.env.MINE_AI_RAISED_STEP_TERMINAL = "1";
    const scenario = scenarioDefinitionSchema.parse({ ...definition, params: { ...scene.params, loadout: [] } });
    const controller = new AbortController(), calls: ScenarioCall[] = [];
    let requestId = 100;
    // The injected query answer only lets this software control exercise the runtime; native qualification is separate.
    h.bot.chat = message => {
      const id = /resume_probe_Actor_(\w+) /u.exec(message)?.[1];
      if (!id) return;
      const p = h.bot.entity.position;
      h.bot.emit("messagestr", `resume_probe_Actor_${id} 1 ${h.bot.time.age} [${p.x}d,${p.y}d,${p.z}d]`, "system", {} as never);
      if ((mode === "hunger" || mode.endsWith("-reflex")) && id === "staging63") h.combat.setHealth(20, 6);
      if (mode === "footing-stalled" && id === "staging63") {
        h.server.stop(); h.bot.physicsEnabled = false; h.bot.entity.onGround = false;
        stoppedAt = { age: h.bot.time.age, tick: h.server.gameTime };
        injected = true;
      }
      if (id === "footing2" && (mode === "stock" || mode === "death")) {
        injected = true;
        if (mode === "stock") h.inventory.clearAll();
        else h.combat.setHealth(0);
      }
    };
    const context = scenarioTestContext({ bot: h.bot, scenario, call: async (name, input) => {
      // Start this cancellation control away from the now-satisfied target, after preparation validation,
      // so real navigation remains active when its host deadline arrives.
      if (name === "navigate" && mode === "timeout-nav") h.bot.entity.position.set(9.5, 61, 0.5);
      const action = runtime.actions.find(candidate => candidate.name === name);
      assert.ok(action);
      const id = ++requestId;
      const answer = await runtime.run(action, input, controller.signal, id);
      if (mode.startsWith("timeout-") && controller.signal.aborted)
        await new Promise<void>(resolve => setTimeout(resolve, 50)); // A host response can arrive one client tick after cancellation.
      const output = { ...answer, requestId: id, summary: JSON.stringify(answer.result) };
      calls.push(output);
      return output;
    } });
    process.env.MINE_LABS_ARTIFACTS_DIR = artifacts.path;
    stagingInput(artifacts.path, scenario.name!, rate);
    let runtimeClosed = false;
    try {
      let settlements = 0;
      const work = staging.run({ ...context, signal: controller.signal,
        onSurvivalReceipt: observer => { observers.add(observer); return () => { observers.delete(observer); }; } })
        .finally(() => { settlements++; });
      if (mode.startsWith("capture-") || mode.startsWith("abort-") || mode.startsWith("timeout-") ||
        mode === "stock" || mode === "death" || mode === "footing-stalled") {
        await assert.rejects(clock.settle(work, 400_000), mode === "stock" ? /SHORTFALL/u :
          mode === "death" ? /Actor died/u : mode === "footing-stalled" ? /Staging footing did not settle: stalled/u :
          mode.startsWith("timeout-") ? /host deadline/u : mode.startsWith("abort-") ? /trial cancelled/u : /EISDIR/u);
        assert.equal(settlements, 1);
        assert.ok(injected);
        if (mode.startsWith("capture-")) assert.ok(calls.some(call => call.action === "cancel_foreground_action" && call.result.status === "succeeded"),
          "capture failure must cancel the live foreground request");
        const target = mode.endsWith("-nav") ? "navigate" : mode.endsWith("-crystal") ? "destroy_end_crystal" : "collect_block";
        if (mode.endsWith("-reflex")) {
          assert.ok(receipts.some(receipt => receipt.source === "hunger_reflex" && receipt.kind === "outcome"), "the reflex finishes its own handback");
          assert.ok(h.bot.food > 6, "cancelling the objective must not interrupt the meal");
        }
        if (mode === "stock" || mode === "death" || mode === "footing-stalled") {
          assert.deepEqual(calls.map(call => call.action), mode === "footing-stalled" ? ["collect_block"] : ["collect_block", "collect_block"]);
          for (const [index, call] of calls.entries()) assert.ok(condition.confirmsCollection(call.result,
            { x: 12, y: 63 - index, z: 0 }), "the real collection receipt confirms each removed cell even when pickup is partial");
          assert.equal(h.bot.blockAt(new Vec3(12, 63, 0))?.name, "air");
          assert.equal(h.bot.blockAt(new Vec3(12, 62, 0))?.name, mode === "footing-stalled" ? "end_stone" : "air");
          if (mode === "stock") assert.equal(h.bot.inventory.items().length, 0, "stock stays absent for the next action");
          if (respawn) {
            await clock.settle(respawn, 2_000);
            assert.equal(h.bot.health, 20, "the next action follows the shared fake's measured respawn handshake");
          }
          if (stoppedAt) assert.deepEqual({ age: h.bot.time.age, tick: h.server.gameTime }, stoppedAt);
        } else assert.equal(calls.filter(call => call.action === target).at(-1)?.result.status, "cancelled", "the original request must settle");
        if (mode === "stock" || mode === "footing-stalled") {
          assert.equal(observers.size, 0, "runtime capture ends on driver refusal");
          assert.ok(botListeners("physicsTick") > 0, "raw capture outlives the driver until the producer cutoff");
          const producer = createTerminalEvidence({ scenario: scene, runDir: directory.path, signal: controller.signal })!;
          producer.measurementStarted = true;
          const result = { scenario: scene.name!, outcome: "fail" as const, elapsedMs: 0,
            goal: { state: "failed" as const, detail: mode }, goalText: "completion" };
          await producer.cutoff(result); await producer.attempt(() => {}); await producer.finalize(result);
          const rows = readFileSync(`${artifacts.path}/residual.jsonl`, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
          assert.equal(rows.filter(row => row.kind === "runtime-ended").length, 1);
          assert.equal(rows.at(-1).kind, "cutoff", "the producer seals the retained raw capture");
        }
        assert.equal(runtime.status().survival.owner.current, null);
        assert.equal(runtime.status().survival.owner.reserved, null);
        const nextAction = runtime.actions.find(candidate => candidate.name === "navigate");
        assert.ok(nextAction);
        const captureFile = `${artifacts.path}/${mode.startsWith("capture-") ? "saved" : "residual"}.jsonl`;
        const sealed = readFileSync(captureFile, "utf8");
        const nextInput = mode === "stock" || mode === "death" || mode === "footing-stalled" ?
          { x: 10, y: 61, z: 0, range: 0.5, build: false } : { x: 12, y: 62, z: 0, range: 1, build: true };
        let nextSettlements = 0;
        const next = await clock.settle(runtime.run(nextAction, nextInput,
          new AbortController().signal, ++requestId).finally(() => { nextSettlements++; }), 120_000);
        assert.notEqual(next.result.status, "cancelled", "a fresh request must not inherit the previous cancellation");
        assert.equal(nextSettlements, 1);
        if (stoppedAt) {
          assert.ok(next.result.status === "failed", "the next real navigation refuses the still-stopped airborne state");
          assert.ok(next.result.error.includes("[NAVIGATION_STOPPED]"));
          assert.deepEqual({ age: h.bot.time.age, tick: h.server.gameTime }, stoppedAt, "the next action cannot restart the server");
          assert.equal(h.bot.physicsEnabled, false);
        } else if (mode === "stock" || mode === "death") assert.equal(next.result.status, "succeeded", "the next action reaches the loaded pad without replenishment");
        assert.equal(runtime.status().survival.owner.current, null);
        assert.equal(runtime.status().survival.owner.reserved, null);
        const handbacks = receipts.filter(receipt => receipt.source === "body" && receipt.kind === "claim" &&
          receipt.status.request?.requestId === requestId && receipt.status.owner.current === null && receipt.status.owner.reserved === null);
        assert.equal(handbacks.length, 1, "the next request hands the body back exactly once");
        assert.equal(observers.size, 0);
        const count = calls.length;
        await clock.advance(5_000);
        assert.equal(calls.length, count, "no late action response follows cleanup");
        assert.equal(settlements, 1);
        assert.equal(nextSettlements, 1);
        await runtime.close(); runtimeClosed = true; h.server.stop();
        for (const event of ["physicsTick", "blockUpdate", "messagestr", "death", "end"]) assert.equal(botListeners(event), 0, event);
        for (const event of ["packet", "block_change", "multi_block_change", "damage_event", "update_health"])
          assert.equal(clientListeners(event), 0, event);
        await clock.advance(40_000, 1_000);
        assert.equal(readFileSync(captureFile, "utf8"), sealed, "next-action work never appends to the ended capture");
        assert.equal(clock.pendingGlobalTimers(), 0);
        return;
      }
      const result = await clock.settle(work, 400_000);
      assert.ok(calls.some(call => call.action === "destroy_end_crystal"),
        JSON.stringify({ result, calls: calls.map(call => [call.action, call.result.status]) }));
      const crystal = calls.find(call => call.action === "destroy_end_crystal")!;
      const combat: unknown = Reflect.get(crystal.result, "combat");
      assert.ok(combat && typeof combat === "object");
      assert.equal(Reflect.get(combat, "attacks"), 1, "the real action swings at the declared crystal");
      assert.equal(Reflect.get(combat, "outcome"), "shot_missed", "the fake does not model crystal destruction");
      assert.equal(result.status, "failed");
      if (mode === "hunger") {
        const second = calls.filter(call => call.action === "collect_block")[1]!;
        assert.ok(receipts.some(receipt => receipt.source === "hunger_reflex" && receipt.kind === "claim" &&
          receipt.status.request?.requestId === second.requestId));
        assert.ok(receipts.some(receipt => receipt.source === "hunger_reflex" && receipt.kind === "outcome" &&
          receipt.status.request?.requestId === second.requestId));
      }
      const rows = readFileSync(`${artifacts.path}/residual.jsonl`, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
      const snapshot = rows[0].data.snapshot;
      assert.ok(snapshot, "recorder must capture its own initial client snapshot");
      assert.deepEqual(snapshot.cells.map((cell: { name: string | null }) => cell.name),
        ["end_stone", "end_stone", "end_stone", "air", "air"]);
      assert.ok(snapshot.entities.some((entity: { id: number; name: string }) => entity.id === 42 && entity.name === "end_crystal"));
      const validate: unknown = Reflect.get(residualVerification, "verifyInitialSnapshot");
      assert.equal(typeof validate, "function", "the verifier must validate snapshot structure");
      if (typeof validate !== "function") throw new Error("snapshot verifier missing");
      validate(snapshot);
      const broken = structuredClone(snapshot);
      broken.entities[0].id = "forged";
      assert.throws(() => validate(broken), /snapshot/u);
      assert.deepEqual(condition.judge(rows), { condition: true, exercised: true, success: false });
      for (const call of calls.filter(call => call.action === "navigate" || call.action === "destroy_end_crystal")) {
        const releases = receipts.filter(receipt => receipt.source === "body" && receipt.kind === "claim" &&
          receipt.status.request?.requestId === call.requestId && receipt.status.owner.current === null &&
          receipt.status.owner.reserved === null);
        assert.equal(releases.length, 1, `${call.action} releases its own request exactly once`);
      }
      assert.equal(runtime.status().survival.owner.current, null);
      assert.equal(runtime.status().survival.owner.reserved, null);
    } finally {
      controller.abort();
      try { if (!runtimeClosed) await runtime.close(); } finally { h.server.stop(); }
      for (const [index, key] of ["MINE_LABS_ARTIFACTS_DIR", "MINE_AI_RESIDUAL_MANIFEST_DIGEST", "MINE_AI_RESIDUAL_INPUT"].entries()) {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      }
    }
  });
}

for (const rate of [20, 10]) for (const exit of ["cancel", "pending-cancel"] as const) {
  test(`the driver refuses ${exit} before the stale return at ${rate} tps`, async () => {
    await using artifacts = await mkdtempDisposable("/dev/shm/staging-stock-");
    const previous = [process.env.MINE_LABS_ARTIFACTS_DIR, process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST, process.env.MINE_AI_RESIDUAL_INPUT] as const;
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const cells: Record<string, string> = { "12,61,0": "end_stone", "12,62,0": "end_stone", "12,63,0": "end_stone" };
    for (let x = -15; x <= 15; x++) for (let z = 4; z <= 36; z++) cells[`${x},60,${z}`] = "end_stone";
    for (let x = -1; x <= 1; x++) for (let z = 19; z <= 21; z++)
      for (let y = 55; y <= 62; y++) cells[`${x},${y},${z}`] = "obsidian";
    cells["0,63,20"] = "bedrock";
    const h = createFakeBot({ clock, username: "Actor", server: { ticksPerSecond: rate }, dimension: "the_end",
      position: { x: 12.5, y: 64, z: 0.5 }, groundY: null, simulatePhysics: true, cells, carried: { end_stone: 1 } });
    useNativeDigging(h);
    installNativeDigClock(h.bot);
    const added = listenersAddedSince(h.bot), clientAdded = listenersAddedSince(h.bot._client);
    const scene = await loadScenario(`tests/minecraft/scenarios/dragon/supported-staging-${rate}.yaml`);
    const { client: _client, ...definition } = scene;
    const scenario = scenarioDefinitionSchema.parse({ ...definition, params: { ...scene.params, loadout: [] } });
    const controller = new AbortController(), calls: string[] = [];
    let finishPending!: (value: ScenarioCall) => void;
    const pending = new Promise<ScenarioCall>(resolve => { finishPending = resolve; });
    // This injected query answer tests ordering only; it is not native server evidence.
    h.bot.chat = message => {
      const id = /resume_probe_Actor_(\w+) /u.exec(message)?.[1];
      if (!id) return;
      const p = h.bot.entity.position;
      h.bot.emit("messagestr", `resume_probe_Actor_${id} 1 ${h.bot.time.age} [${p.x}d,${p.y}d,${p.z}d]`, "system", {} as never);
      if (id === "footing2") {
        if (exit === "cancel") controller.abort(new Error("trial cancelled"));
      }
    };
    const context = scenarioTestContext({ bot: h.bot, scenario, call: async (action, input) => {
      calls.push(action);
      if (action !== "collect_block") return { action, durationMs: 0, summary: "unexpected", result: { status: "failed", error: "unexpected navigation" } };
      if (exit === "pending-cancel") {
        controller.abort(new Error("trial cancelled while collecting"));
        finishPending({ action: "collect_block", durationMs: 0, summary: "cancelled", result: { status: "cancelled", error: "cancelled" } });
        return pending;
      }
      await h.bot.dig(h.bot.blockAt(new Vec3(Number(input.x), Number(input.y), Number(input.z)))!, "ignore");
      return { action, durationMs: 0, summary: "done", result: { status: "succeeded" } };
    } });
    process.env.MINE_LABS_ARTIFACTS_DIR = artifacts.path;
    stagingInput(artifacts.path, scenario.name!, rate);
    try {
      await assert.rejects(clock.settle(staging.run({ ...context, signal: controller.signal }), 80_000), /trial cancelled/u);
      if (exit === "pending-cancel") {
        assert.deepEqual(calls, ["collect_block"]);
        const before = readFileSync(`${artifacts.path}/residual.jsonl`, "utf8");
        finishPending({ action: "collect_block", durationMs: 0, summary: "late", result: { status: "succeeded" } });
        await Promise.resolve();
        await Promise.resolve();
        await clock.advance(2_000);
        assert.equal(readFileSync(`${artifacts.path}/residual.jsonl`, "utf8"), before, "a late response cannot append to the aborted capture");
        for (const event of ["messagestr", "blockUpdate", "physicsTick", "death", "end"]) assert.equal(added(event), 0, event);
        for (const event of ["packet", "block_change", "multi_block_change", "damage_event", "update_health"])
          assert.equal(clientAdded(event), 0, event);
      } else assert.deepEqual(calls, ["collect_block", "collect_block"]);
    } finally {
      controller.abort();
      h.server.stop();
      for (const [index, key] of ["MINE_LABS_ARTIFACTS_DIR", "MINE_AI_RESIDUAL_MANIFEST_DIGEST", "MINE_AI_RESIDUAL_INPUT"].entries()) {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      }
    }
  });
}

test("staging captures the intact grounded starting cell and refuses a different starting height", () => {
  const { bot } = createFakeBot({
    dimension: "the_end", groundY: null, position: { x: 12.5, y: 64, z: 0.5 },
    cells: { "12,61,0": "end_stone", "12,62,0": "end_stone", "12,63,0": "end_stone" },
  });
  assert.deepEqual(staging.captureStaging(bot, [12, 61, 0]), new Vec3(12, 64, 0));
  bot.entity.position.y = 63;
  assert.throws(() => staging.captureStaging(bot, [12, 61, 0]), /staging footing/u);
});

for (const rate of [20, 10]) {
  test(`the first-entry seam uses observed footing and settles real navigation at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end", groundY: null,
      simulatePhysics: true, position: { x: 12.5, y: 62, z: 0.5 }, cells: { "12,61,0": "end_stone" } });
    h.bot.setMaxListeners(50);
    const runtime = await createMinecraftRuntime(h.bot, { botData: { storage: { kind: "temporary" },
      identity: { worldId: "staging-seam", scope: { kind: "bot", botId: h.bot.username } } } });
    try {
      const navigate = runtime.actions.find(action => action.name === "navigate");
      assert.ok(navigate);
      let output: Awaited<ReturnType<typeof runtime.run>> | undefined;
      const requests: unknown[] = [];
      await clock.settle(returnToStaging(async (name, input) => {
        assert.equal(name, "navigate");
        requests.push(input);
        output = await runtime.run(navigate, input);
        return output;
      }, new Vec3(12, 64, 0), h.bot), 120_000);
      assert.deepEqual(requests, [{ x: 12, y: 62, z: 0, range: 1, build: true }]);
      assert.ok(output, "the real navigation action settled");
      assert.equal(output.result.status, "succeeded");
      assert.equal(carriedCount(h.bot, "end_stone"), 0);
      assert.equal(runtime.status().survival.owner.current, null);
      assert.equal(runtime.status().survival.owner.reserved, null);
    } finally {
      try { await runtime.close(); } finally { h.server.stop(); }
    }
  });
}

test("the declared crystal staircase exactly matches the loaded planner cells and carried stock", () => {
  const cells: Record<string, string> = {};
  for (let x = -15; x <= 15; x++) for (let z = 4; z <= 36; z++) cells[`${x},60,${z}`] = "end_stone";
  for (let x = -1; x <= 1; x++) for (let z = 19; z <= 21; z++)
    for (let y = 55; y <= 62; y++) cells[`${x},${y},${z}`] = "obsidian";
  cells["0,63,20"] = "bedrock";
  const expected = [
    { position: [1, 60, 18], blockName: "end_stone" }, { position: [2, 61, 18], blockName: "end_stone" },
    { position: [2, 60, 18], blockName: "end_stone" }, { position: [1, 61, 18], blockName: "air" },
    { position: [1, 62, 18], blockName: "air" }, { position: [1, 63, 18], blockName: "air" },
    { position: [2, 62, 18], blockName: "air" }, { position: [2, 63, 18], blockName: "air" },
    { position: [0, 63, 20], blockName: "bedrock" },
  ] as const;
  const h = createFakeBot({ dimension: "the_end", groundY: null, cells, carried: { end_stone: 11 } });
  try {
    assert.doesNotThrow(() => staging.validateCrystalPlan(h.bot, [0.5, 64, 20.5], expected));
    assert.throws(() => staging.validateCrystalPlan(h.bot, [0.5, 64, 20.5], expected.slice(1)), /staircase plan/u);
    h.world.setCell(new Vec3(1, 62, 18), "stone");
    assert.throws(() => staging.validateCrystalPlan(h.bot, [0.5, 64, 20.5], expected), /staircase clearance/u);
    h.world.setCell(new Vec3(1, 62, 18), "air");
    const empty = createFakeBot({ dimension: "the_end", groundY: null, cells });
    try { assert.throws(() => staging.validateCrystalPlan(empty.bot, [0.5, 64, 20.5], expected), /SHORTFALL/u); }
    finally { empty.server.stop(); }
  } finally { h.server.stop(); }
});

for (const rate of [20, 10]) test(`footing predicate and driver require clear supported ground at ${rate} tps`, () => {
  for (const [support, removed, head, expected] of [
    ["end_stone", 0, "air", true], ["end_stone", 1, "air", true], ["end_stone", 2, "air", true],
    ["stone_slab", 2, "air", false], ["magma_block", 2, "air", false], ["void", 2, "air", false],
    ["air", 2, "air", false], ["end_stone", 2, "stone", false],
  ] as const) {
    const h = createFakeBot({
      dimension: "the_end", groundY: null, server: { ticksPerSecond: rate },
      position: { x: 12.5, y: 64 - removed, z: 0.5 },
      cells: { "12,61,0": support, "12,62,0": removed < 2 ? "end_stone" : "air",
        "12,63,0": removed < 1 ? "end_stone" : "air", [`12,${65 - removed},0`]: head },
    });
    try {
      assert.equal(condition.matchesStagingFooting(staging.stagingFootingInput(h.bot, [12, 61, 0], removed)), expected, support);
      assert.equal(staging.hasStagingFooting(h.bot, [12, 61, 0], removed), expected, support);
      if (expected) assert.doesNotThrow(() => staging.assertStagingFooting(h.bot, [12, 61, 0], removed));
      else assert.throws(() => staging.assertStagingFooting(h.bot, [12, 61, 0], removed), /staging footing/u);
      h.bot.entity.onGround = false;
      assert.equal(condition.matchesStagingFooting(staging.stagingFootingInput(h.bot, [12, 61, 0], removed)), false);
      assert.throws(() => staging.assertStagingFooting(h.bot, [12, 61, 0], removed), /staging footing/u);
    } finally { h.server.stop(); }
  }
});

test("the frozen stream judge requires ordered native removals and the settled staging call", () => {
  const rows: { kind: string; data: unknown }[] = [];
  const snapshot = { kind: "start", data: { snapshot: { dimension: "the_end", health: 20, onGround: true,
    position: { x: 12.5, y: 64, z: 0.5 }, cells: [61, 62, 63, 64, 65].map(y => ({
      position: { x: 12, y, z: 0 }, name: y < 64 ? "end_stone" : "air", stateId: y < 64 ? 1 : 0 })),
    entities: [{ id: 42, name: "end_crystal", position: { x: 0.5, y: 64, z: 20.5 } }] } } };
  const judge = (stream: typeof rows) => condition.judge([snapshot, ...stream]);
  const add = (kind: string, data: unknown) => rows.push({ kind, data });
  const footing = (removed: 0 | 1 | 2) => {
    const y = 64 - removed;
    const blocks = [0, 1, 2].map(i => `block 12 ${61 + i} 0 minecraft:${i < 3 - removed ? "end_stone" : "air"}`);
    const query = ["entity @s[nbt={OnGround:1b}]", ...blocks,
      `block 12 ${y} 0 minecraft:air`, `block 12 ${y + 1} 0 minecraft:air`].join(" if ");
    add("query", { id: `footing${removed}`, condition: query });
    add("answer", { id: `footing${removed}`, answer: { matched: true, position: { x: 12.5, y, z: 0.5 }, tick: 20 } });
  };
  const remove = (y: number, id: number) => {
    add("call", { id, action: "collect_block", input: { block_name: "end_stone", x: 12, y, z: 0 } });
    add("packet", { name: "block_change", value: { location: { x: 12, y, z: 0 }, type: 0 } });
    add("response", { id, result: { requestId: id, result: { status: "succeeded" } } });
    add("query", { id: `staging${y}`, condition: `block 12 ${y} 0 minecraft:air` });
    add("answer", { id: `staging${y}`, answer: { matched: true, tick: 20 } });
  };
  footing(0); remove(63, 1); footing(1); remove(62, 2); footing(2);
  add("call", { id: 3, action: "navigate", input: { x: 12, y: 64, z: 0, range: 1, build: true } });
  assert.deepEqual(condition.judge(rows), { condition: false, exercised: false, success: false },
    "server answers cannot substitute for the recorder's initial client snapshot");
  assert.deepEqual(judge(rows), { condition: true, exercised: true, success: false });
  const damage = (index: number, kind: string, data: unknown) => {
    const copy = structuredClone(rows); copy[index] = { kind, data }; return judge(copy);
  };
  assert.equal(damage(3, "prediction", rows[3]!.data).condition, false, "prediction cannot stand in for a server packet");
  assert.equal(damage(10, "packet", { name: "block_change", value: { location: { x: 12, y: 63, z: 0 }, type: 0 } }).condition, false);
  assert.equal(damage(15, "answer", { id: "footing2", answer: { matched: true, position: { x: 12.5, y: 63, z: 0.5 } } }).condition, false);
  assert.equal(damage(16, "call", { id: 3, action: "read_recent_events", input: {} }).exercised, false);
  assert.equal(damage(4, "response", { id: 1, result: { requestId: 31,
    result: { status: "partial", collected: { brokenAt: [{ x: 12, y: 63, z: 0 }] } } } }).condition, true,
  "a confirmed exact break remains usable if its item is lost");
  assert.equal(damage(4, "response", { id: 1, result: { requestId: 31,
    result: { status: "partial", collected: { brokenAt: [{ x: 13, y: 63, z: 0 }] } } } }).condition, false);
  rows[16] = { kind: "call", data: { id: 3, action: "navigate", input: { x: 12, y: 62, z: 0, range: 1, build: true } } };
  add("receipt", { source: "body", kind: "claim", status: { request: { requestId: 33 }, owner: { current: null, reserved: null } } });
  add("response", { id: 3, result: { requestId: 33, result: { status: "succeeded" } } });
  add("call", { id: 4, action: "destroy_end_crystal", input: { entity_id: 42, weapon: "melee", approach: "staircase" } });
  add("packet", { name: "entity_destroy", value: { entityIds: [42] } });
  add("receipt", { source: "body", kind: "claim", status: { request: { requestId: 44 }, owner: { current: null, reserved: null } } });
  add("response", { id: 4, result: { requestId: 44, result: { status: "succeeded", combat: { outcome: "crystal_destroyed" } } } });
  add("query", { id: "crystal-ground", condition: "entity @s[nbt={OnGround:1b}]" });
  add("answer", { id: "crystal-ground", answer: { matched: true, position: { x: 2.5, y: 61, z: 18.5 }, tick: 40 } });
  assert.equal(judge(rows).success, false, "handback requires observed request-owned acquisition");
  const claim = (requestId: number, current: string) => ({ kind: "receipt", data: { source: "body", kind: "claim",
    status: { request: { requestId }, owner: { current, reserved: null } } } });
  rows.splice(17, 0, claim(33, "navigate"));
  rows.splice(21, 0, claim(44, "destroy_end_crystal"));
  assert.deepEqual(judge(rows), { condition: true, exercised: true, success: true });
  const wrongCrystal = structuredClone(snapshot);
  wrongCrystal.data.snapshot.entities[0]!.id = 99;
  assert.equal(condition.judge([wrongCrystal, ...rows]).success, false, "the native loaded entity ID must match");
  const misplacedCrystal = structuredClone(snapshot);
  misplacedCrystal.data.snapshot.entities[0]!.position.x = 1.5;
  assert.equal(condition.judge([misplacedCrystal, ...rows]).success, false, "the declared crystal position must match");
  const missingSupport = structuredClone(snapshot);
  missingSupport.data.snapshot.cells[0]!.name = "unknown";
  assert.equal(condition.judge([missingSupport, ...rows]).condition, false, "an unloaded support is not eligible");
  for (const index of [17, 21]) {
    const missing = structuredClone(rows); missing.splice(index, 1);
    assert.equal(judge(missing).success, false, "each action must acquire its own body");
  }
  assert.equal(damage(22, "prediction", rows[22]!.data).success, false, "a predicted removal is not a crystal packet");
  assert.equal(damage(23, "receipt", { source: "body", kind: "claim", status: { owner: { current: "recover", reserved: null } } }).success, false);
  assert.equal(damage(23, "receipt", { source: "body", kind: "claim", status: { request: { requestId: 33 },
    owner: { current: null, reserved: null } } }).success, false, "the previous request cannot release the crystal");
  for (const input of [
    { entity_id: 42, weapon: "bow", approach: "staircase" },
    { entity_id: 42, weapon: "melee", approach: "pillar" },
  ]) assert.equal(damage(20, "call", { id: 4, action: "destroy_end_crystal", input }).success, false,
    `the witnessed next action must use the declared melee staircase: ${JSON.stringify(input)}`);
  const duplicateRelease = structuredClone(rows);
  duplicateRelease.splice(24, 0, duplicateRelease[23]!);
  assert.equal(judge(duplicateRelease).success, false, "duplicate crystal handback is not exactly once");
  const held = structuredClone(rows);
  held.splice(19, 0, claim(33, "hunger_reflex"));
  assert.equal(judge(held).success, false, "another owner after handback leaves the body held");
  const reserved = structuredClone(rows);
  reserved.splice(24, 0, { kind: "receipt", data: { source: "body", kind: "claim",
    status: { request: { requestId: 44 }, owner: { current: null, reserved: "hunger_reflex" } } } });
  assert.equal(judge(reserved).success, false, "a reservation after handback is not a released body");
  const interrupted = structuredClone(rows);
  interrupted.splice(18, 0, claim(33, "hunger_reflex"), interrupted[18]!, claim(33, "navigate"));
  assert.equal(judge(interrupted).success, true, "an intermediate reflex handback precedes resumed navigation");
  assert.equal(judge([...rows, { kind: "death", data: {} }]).success, false);
});

for (const rate of [20, 10]) {
  test(`preparation uses actual collection and navigation from the recorded column at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const cells: Record<string, string> = {};
    for (let x = 7; x <= 17; x++) for (let z = -5; z <= 5; z++) cells[`${x},60,${z}`] = "end_stone";
    for (let y = 61; y <= 63; y++) cells[`12,${y},0`] = "end_stone";
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end", groundY: null,
      simulatePhysics: true, position: { x: 12.5, y: 64, z: 0.5 }, cells, carried: { stone_pickaxe: 1 } });
    h.bot.setMaxListeners(50);
    useNativeDigging(h);
    installNativeDigClock(h.bot);
    const runtime = await createMinecraftRuntime(h.bot, { botData: { storage: { kind: "temporary" },
      identity: { worldId: "staging-collection", scope: { kind: "bot", botId: h.bot.username } } } });
    const controller = new AbortController();
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    const context = scenarioTestContext({ bot: h.bot, scenario, call: async (name, input) => {
      const action = runtime.actions.find(candidate => candidate.name === name);
      assert.ok(action);
      const answer = await runtime.run(action, input, controller.signal);
      return { ...answer, summary: JSON.stringify(answer.result) };
    } });
    try {
      const work = staging.prepareStaging({ ...context, signal: controller.signal }, [12, 61, 0],
        async () => ({ matched: true, position: h.bot.entity.position.clone() }));
      assert.deepEqual(await clock.settle(work, 120_000), new Vec3(12, 64, 0));
      assert.equal(h.bot.entity.position.floored().y, 62);
      assert.equal(runtime.status().survival.owner.current, null);
      assert.equal(runtime.status().survival.owner.reserved, null);
    } finally {
      controller.abort();
      try { await runtime.close(); } finally { h.server.stop(); }
    }
  });

  test(`cancelling an unanswered collection releases its watcher at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      cells: { "12,63,0": "end_stone" } });
    const added = listenersAddedSince(h.bot._client), controller = new AbortController();
    const response = Promise.withResolvers<ScenarioCall>();
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    const context = scenarioTestContext({ bot: h.bot, scenario, call: () => response.promise });
    let settled = false;
    const pending = staging.collectStagingCell({ ...context, signal: controller.signal }, new Vec3(12, 63, 0),
      async () => ({ matched: true })).then(() => null, error => error).finally(() => { settled = true; });
    try {
      controller.abort(new Error("cancelled while pending"));
      await clock.advance(50);
      assert.equal(settled, false, "the host-owned collection must be joined before returning");
      response.reject(new Error("action stopped after abort"));
      const error: unknown = await clock.settle(pending, 2_000);
      assert.ok(error instanceof Error);
      assert.match(error.message, /cancelled while pending/u);
      for (const event of ["block_change", "multi_block_change", "map_chunk"]) assert.equal(added(event), 0);
      await clock.advance(40_000, 1_000);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } finally {
      response.resolve({ action: "collect_block", durationMs: 0, summary: "late", result: { status: "succeeded" } });
      h.server.stop();
    }
  });

  for (const hostAbort of [false, true]) test(`settled request joins while a reflex owns the body at ${rate} tps, host abort ${hostAbort}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      cells: { "12,63,0": "end_stone" } });
    h.bot.setMaxListeners(50);
    const runtime = await createMinecraftRuntime(h.bot, { botData: { storage: { kind: "temporary" },
      identity: { worldId: "staging-owner-settle", scope: { kind: "bot", botId: h.bot.username } } } });
    const local = new AbortController(), host = new AbortController(), response = Promise.withResolvers<ScenarioCall>();
    const observers = new Set<(receipt: SurvivalReceipt) => void>();
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    let cancellations = 0, settlements = 0;
    const context = { ...scenarioTestContext({ bot: h.bot, scenario, call: name => {
      if (name === "cancel_foreground_action") cancellations++;
      return response.promise;
    } }), signal: host.signal, onSurvivalReceipt: (observer: (receipt: SurvivalReceipt) => void) => {
      observers.add(observer); return () => { observers.delete(observer); };
    } };
    const status = runtime.status().survival;
    const emitOwner = (current: string | null) => {
      const receipt: SurvivalReceipt = { source: "body", kind: "claim", evidence: null,
        status: { ...status, owner: { ...status.owner, current } } };
      for (const observer of observers) observer(receipt);
    };
    const pending = staging.collectStagingCell({ ...context, signal: local.signal }, new Vec3(12, 63, 0),
      async () => ({ matched: true }), context).then(() => null, error => error).finally(() => { settlements++; });
    const reason = new Error("capture failed");
    try {
      emitOwner("hunger_reflex");
      local.abort(reason);
      await clock.advance(0);
      if (hostAbort) host.abort(new Error("host deadline"));
      response.resolve({ action: "collect_block", durationMs: 0, summary: "stopped", result: { status: "cancelled", error: "cancelled" } });
      assert.equal(await clock.settle(pending, 1_000), reason);
      assert.equal(settlements, 1);
      assert.equal(cancellations, 0, "a completed request does not interrupt the reflex");
      assert.equal(observers.size, 0);
    } finally {
      emitOwner(null);
      local.abort(); host.abort();
      await clock.advance(0);
      try { await runtime.close(); } finally { h.server.stop(); }
    }
  });

  test(`a failed foreground cancellation preserves the capture error at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      cells: { "12,63,0": "end_stone" } });
    const local = new AbortController(), response = Promise.withResolvers<ScenarioCall>();
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    const context = scenarioTestContext({ bot: h.bot, scenario, call: name => {
      if (name !== "cancel_foreground_action") return response.promise;
      response.resolve({ action: "collect_block", durationMs: 0, summary: "stopped", result: { status: "cancelled", error: "cancelled" } });
      return Promise.resolve({ action: name, durationMs: 0, summary: "cancel refused", result: { status: "failed", error: "cancel refused" } });
    } });
    const reason = new Error("capture failed");
    const pending = staging.collectStagingCell({ ...context, signal: local.signal }, new Vec3(12, 63, 0),
      async () => ({ matched: true }), context);
    try {
      local.abort(reason);
      await clock.settle(assert.rejects(pending, error => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors[0], reason);
        assert.match(String(error.errors[1]), /Foreground cancellation failed: cancel refused/u);
        return true;
      }), 1_000);
    } finally { local.abort(); h.server.stop(); }
  });

  test(`foreground observer cleanup cannot mask the capture error at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      cells: { "12,63,0": "end_stone" } });
    const local = new AbortController(), response = Promise.withResolvers<ScenarioCall>();
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    const context = { ...scenarioTestContext({ bot: h.bot, scenario, call: name => {
      if (name !== "cancel_foreground_action") return response.promise;
      response.resolve({ action: "collect_block", durationMs: 0, summary: "stopped", result: { status: "cancelled", error: "cancelled" } });
      return Promise.resolve({ action: name, durationMs: 0, summary: "cancelled", result: { status: "succeeded" } });
    } }), onSurvivalReceipt: () => () => { throw new Error("unsubscribe failed"); } };
    const reason = new Error("capture failed");
    const pending = staging.collectStagingCell({ ...context, signal: local.signal }, new Vec3(12, 63, 0),
      async () => ({ matched: true }), context);
    try {
      local.abort(reason);
      await clock.settle(assert.rejects(pending, error => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors[0], reason);
        assert.match(String(error.errors[1]), /unsubscribe failed/u);
        return true;
      }), 1_000);
    } finally { local.abort(); h.server.stop(); }
  });

  test(`preparation requests both real dig operations in order and checks each settled footing at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      position: { x: 12.5, y: 64, z: 0.5 }, groundY: null, simulatePhysics: true,
      cells: { "12,61,0": "end_stone", "12,62,0": "end_stone", "12,63,0": "end_stone" } });
    useNativeDigging(h);
    installNativeDigClock(h.bot);
    try {
      const controller = new AbortController(), order: string[] = [], settling: number[] = [];
      let removalTick = 0;
      const scenario = scenarioDefinitionSchema.parse({ players: [{ name: "Actor", pos: [12, 64, 0] }], goal: { kind: "completion" } });
      const context = scenarioTestContext({ bot: h.bot, scenario, call: async (name, input) => {
        assert.equal(name, "collect_block");
        order.push(`dig${input.y}`);
        const target = new Vec3(Number(input.x), Number(input.y), Number(input.z));
        await h.bot.dig(h.bot.blockAt(target)!, "ignore");
        removalTick = h.server.gameTime;
        return { action: name, durationMs: 0, summary: "done", result: { status: "succeeded" } };
      } });
      const start = h.server.gameTime;
      const work = staging.prepareStaging({ ...context, signal: controller.signal }, [12, 61, 0], async (_query, id) => {
        order.push(id);
        if (id === "footing1" || id === "footing2") settling.push(h.server.gameTime - removalTick);
        return { matched: true, tick: h.bot.time.age, position: h.bot.entity.position.clone() };
      });
      assert.deepEqual(await clock.settle(work, 70_000), new Vec3(12, 64, 0));
      assert.deepEqual(order, ["footing0", "dig63", "staging63", "footing1", "dig62", "staging62", "footing2"]);
      assert.ok(h.server.gameTime - start >= 600);
      assert.equal(settling.length, 2);
      assert.ok(settling.every(ticks => ticks * 3 <= 40), JSON.stringify(settling));
    } finally { h.server.stop(); }
  });

  for (const mode of ["ticks", "stalled"] as const) test(`the ${mode} boundary bounds the post-removal footing wait at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end", groundY: null,
      simulatePhysics: true, position: { x: 12.5, y: 64, z: 0.5 },
      cells: { "12,61,0": "end_stone", "12,62,0": "end_stone", "12,63,0": "end_stone" } });
    useNativeDigging(h); installNativeDigClock(h.bot);
    const controller = new AbortController(), stopped = Promise.withResolvers<void>();
    const added = listenersAddedSince(h.bot), clientAdded = listenersAddedSince(h.bot._client);
    const scenario = scenarioDefinitionSchema.parse({ goal: { kind: "completion" } });
    let calls = 0, finished = false;
    const context = scenarioTestContext({ bot: h.bot, scenario, call: async (name, input) => {
      calls++;
      await h.bot.dig(h.bot.blockAt(new Vec3(Number(input.x), Number(input.y), Number(input.z)))!, "ignore");
      return { action: name, durationMs: 0, summary: "done", result: { status: "succeeded" } };
    } });
    const pending = staging.prepareStaging({ ...context, signal: controller.signal }, [12, 61, 0], async (_query, id) => {
      if (id === "staging63") {
        if (mode === "stalled") h.server.stop();
        h.bot.physicsEnabled = false; h.bot.entity.onGround = false; stopped.resolve();
      }
      return { matched: true, position: h.bot.entity.position.clone() };
    }).then(() => null, error => error).finally(() => { finished = true; });
    try {
      await clock.settle(stopped.promise, 70_000);
      const age = h.bot.time.age;
      if (mode === "stalled") {
        await clock.advance(DRIVER_CLOCK_STOPPED_MS - 50);
        assert.equal(h.bot.time.age, age);
      } else {
        while (h.bot.time.age < age + 40) await clock.advance(1_000 / rate);
        assert.equal(h.bot.time.age, age + 40);
      }
      assert.equal(finished, false);
      const error: unknown = await clock.settle(pending, mode === "stalled" ? 100 : 10_000);
      assert.ok(error instanceof Error);
      assert.match(error.message, new RegExp(`Staging footing did not settle: ${mode === "ticks" ? "moved" : "stalled"}`, "u"));
      if (mode === "ticks") assert.equal(h.bot.time.age, age + 60);
      assert.equal(calls, 1, "the second removal is never started on stalled footing");
      for (const event of ["physicsTick", "time", "messagestr"]) assert.equal(added(event), 0, event);
      for (const event of ["block_change", "multi_block_change", "map_chunk"]) assert.equal(clientAdded(event), 0, event);
    } finally { controller.abort(); h.server.stop(); }
  });

  test(`collection waits for the native removal before a correlated query at ${rate} tps`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
      position: { x: 11.5, y: 64, z: 0.5 }, cells: { "12,63,0": "end_stone" } });
    useNativeDigging(h);
    installNativeDigClock(h.bot);
    try {
      const added = listenersAddedSince(h.bot._client);
      const target = new Vec3(12, 63, 0), controller = new AbortController();
      const scenario = scenarioDefinitionSchema.parse({ players: [{ name: "Actor", pos: [12, 64, 0] }], goal: { kind: "completion" } });
      const context = scenarioTestContext({ bot: h.bot, scenario, call: async (name, input) => {
        assert.equal(name, "collect_block");
        assert.deepEqual(input, { block_name: "end_stone", x: 12, y: 63, z: 0 });
        await h.bot.dig(h.bot.blockAt(target)!, "ignore");
        return { action: name, durationMs: 0, summary: "done", result: { status: "succeeded" } };
      } });
      const queried: string[] = [];
      const work = staging.collectStagingCell({ ...context, signal: controller.signal }, target, async (query, id) => {
        assert.equal(h.bot.blockAt(target)?.name, "air");
        queried.push(`${id}: ${query}`);
        return { matched: true, tick: h.bot.time.age, position: h.bot.entity.position };
      });
      // Hand-mining end stone is 300 server ticks, plus the native answer allowance.
      await clock.settle(work, 35_000);
      assert.deepEqual(queried, ["staging63: block 12 63 0 minecraft:air"]);
      for (const event of ["block_change", "multi_block_change", "map_chunk"]) assert.equal(added(event), 0);
      await clock.advance(40_000, 1_000);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } finally { h.server.stop(); }
  });
}

for (const rate of [20, 10]) {
  for (const exit of ["refusal", "abort", "stopped clock", "query mismatch"] as const) {
    test(`collection rejects ${exit} and cleans its watcher at ${rate} tps`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, dimension: "the_end",
        position: { x: 11.5, y: 64, z: 0.5 }, cells: { "12,63,0": "end_stone" } });
      useNativeDigging(h);
      installNativeDigClock(h.bot);
      try {
        const added = listenersAddedSince(h.bot._client), controller = new AbortController();
        const target = new Vec3(12, 63, 0);
        const scenario = scenarioDefinitionSchema.parse({ players: [{ name: "Actor", pos: [12, 64, 0] }], goal: { kind: "completion" } });
        const context = scenarioTestContext({ bot: h.bot, scenario, call: async name => {
          if (exit === "abort") controller.abort(new Error("cancelled"));
          if (exit === "query mismatch") await h.bot.dig(h.bot.blockAt(target)!, "ignore");
          return { action: name, durationMs: 0, summary: "refused",
            result: exit === "refusal" ? { status: "failed", error: "refused" } : { status: "succeeded" } };
        } });
        if (exit === "stopped clock") h.server.stop();
        let probes = 0;
        const outcome = staging.collectStagingCell({ ...context, signal: controller.signal }, target, async () => {
          probes++;
          return { matched: false };
        }).then(() => null, error => error);
        const error: unknown = await clock.settle(outcome, 45_000);
        assert.ok(error instanceof Error);
        assert.match(error.message, exit === "abort" ? /cancelled/ : exit === "refusal" ? /collection failed/ :
          exit === "stopped clock" ? /unconfirmed: stalled/ : /did not confirm/);
        assert.equal(probes, exit === "query mismatch" ? 1 : 0);
        for (const event of ["block_change", "multi_block_change", "map_chunk"]) assert.equal(added(event), 0);
        await clock.advance(40_000, 1_000);
        assert.equal(clock.pendingGlobalTimers(), 0);
      } finally { h.server.stop(); }
    });
  }
}
