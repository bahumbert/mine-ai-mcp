/** Launch committed regressions through the actual host without private proof inputs. */
import assert from "node:assert/strict";
import test from "node:test";
import { mock } from "bun:test";
import path from "node:path";
import { mkdtempDisposable } from "node:fs/promises";
import { mkdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { launchScenarioClient, loadScenario, scenarioSchema } from "mine-labs";
import type { ClientCompletion, NodeClientSession } from "mine-labs/client";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";

if (process.env.REGRESSION_LAUNCH_CONTROL === "1") {
  const clock = createFakeClock({ mode: "manual" });
  const h = createFakeBot({ clock, groundY: null, server: { ticksPerSecond: Number(process.env.REGRESSION_LAUNCH_RATE) },
    cells: { "8,-60,0": "obsidian", "7,-61,0": "stone" } });
  h.bot.setMaxListeners(50);
  // The transport stops at the first fixture command; driver loading and preflight remain real.
  h.bot.chat = command => { throw new Error(`FIRST_DRIVER_ACTION ${command}`); };
  mock.module(path.resolve(import.meta.dirname, "../scenario-bot.ts"), () => ({
    createScenarioBot: () => h.bot,
    prepareScenarioBot: async (_bot: unknown, session: NodeClientSession) => { session.ready(); await session.arranged; },
    closeScenarioBot: () => h.server.stop(),
  }));
} else {
  test("catalog launches reach the first action and proof launches refuse unusable inputs at both rates", async () => {
  for (const kind of ["bucket/raised-step-fall-rescue", "dragon/supported-staging"]) for (const rate of [20, 10]) {
    for (const proof of [false, true, ...(kind.startsWith("dragon") ? ["corrupt"] : [])]) {
      await using root = await mkdtempDisposable("/dev/shm/regression-launch-");
      const artifacts = path.join(root.path, "artifacts"); mkdirSync(artifacts);
      const corrupt = path.join(root.path, "manifest.json"); writeFileSync(corrupt, "{");
      const scene = await loadScenario(`tests/minecraft/scenarios/${kind}-${rate}.yaml`);
      const { client, ...definition } = scene;
      const scenario = scenarioSchema.parse({ ...definition, client: { ...client, command: process.execPath, cwd: undefined,
        args: ["--preload", import.meta.filename, path.resolve("tests/minecraft", client.args[0]!),
          path.resolve("tests/minecraft", client.args[1]!)],
        env: { ...client.env, REGRESSION_LAUNCH_CONTROL: "1", REGRESSION_LAUNCH_RATE: String(rate),
          ...(proof ? { MINE_AI_RAISED_STEP_TERMINAL: "1" } : {}),
          ...(proof === "corrupt" ? { MINE_AI_RESIDUAL_INPUT: corrupt, MINE_AI_RESIDUAL_MANIFEST_DIGEST: createHash("sha256").update("{").digest("hex") } : {}) } } });
      const previous = Object.entries(process.env).filter(([key]) => key.startsWith("MINE_AI_") || key.startsWith("MINE_LABS_"));
      const completion = Promise.withResolvers<ClientCompletion>(), logs: string[] = [];
      const child = (() => {
        try {
          for (const [key] of previous) delete process.env[key];
          return launchScenarioClient({ client: scenario.client, scenario: definition, host: "127.0.0.1", port: 1,
            username: "Actor", version: "1.21.4", artifactsDirectory: artifacts, log: line => logs.push(line),
            onChat() {}, onCompletion: completion.resolve });
        } finally { for (const [key, value] of previous) process.env[key] = value; }
      })();
      try {
        await child.ready; child.arranged(); await child.prepared; child.start();
        const answer = await completion.promise;
        assert.equal(answer.status, "failed", logs.join("\n"));
        assert.match(answer.detail ?? "", proof ? proof === "corrupt" ? /JSON/u : kind.startsWith("bucket") ? /requires.*instrument/iu : /requires residual artifacts and manifest/u :
          kind.startsWith("bucket") ? /FIRST_DRIVER_ACTION \/spawnpoint/u : /FIRST_DRIVER_ACTION \/item replace/u, logs.join("\n"));
        const negative = path.join(artifacts, "trial-terminal-rejected.json");
        if (proof) {
          const record = JSON.parse(readFileSync(negative, "utf8"));
          assert.equal(record.runDir, root.path); assert.equal(record.scenario, scene.name);
          assert.ok(record.error.includes(answer.detail!.split("; duration")[0]!));
        } else assert.equal(existsSync(negative), false);
      } finally { await child.stop("launch control complete"); }
    }
  }
  });
}
