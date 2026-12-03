/** Launch committed regressions through the actual host without private proof inputs. */
import assert from "node:assert/strict";
import test from "node:test";
import { mock } from "bun:test";
import path from "node:path";
import { mkdtempDisposable } from "node:fs/promises";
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
  for (const kind of ["bucket/raised-step-fall-rescue", "dragon/supported-staging"]) for (const rate of [20, 10]) {
    for (const proof of [false, true]) test(`${kind}-${rate} ${proof ? "proof refuses missing input" : "clean catalog launch reaches first driver action"}`, async () => {
      await using root = await mkdtempDisposable("/dev/shm/regression-launch-");
      const scene = await loadScenario(`tests/minecraft/scenarios/${kind}-${rate}.yaml`);
      const { client, ...definition } = scene;
      const scenario = scenarioSchema.parse({ ...definition, client: { ...client, command: process.execPath, cwd: undefined,
        args: ["--preload", import.meta.filename, path.resolve("tests/minecraft", client.args[0]!),
          path.resolve("tests/minecraft", client.args[1]!)],
        env: { ...client.env, REGRESSION_LAUNCH_CONTROL: "1", REGRESSION_LAUNCH_RATE: String(rate),
          ...(proof ? { MINE_AI_RAISED_STEP_TERMINAL: "1" } : {}) } } });
      const previous = Object.entries(process.env).filter(([key]) => key.startsWith("MINE_AI_") || key.startsWith("MINE_LABS_"));
      const completion = Promise.withResolvers<ClientCompletion>(), logs: string[] = [];
      const child = (() => {
        try {
          for (const [key] of previous) delete process.env[key];
          return launchScenarioClient({ client: scenario.client, scenario: definition, host: "127.0.0.1", port: 1,
            username: "Actor", version: "1.21.4", artifactsDirectory: root.path, log: line => logs.push(line),
            onChat() {}, onCompletion: completion.resolve });
        } finally { for (const [key, value] of previous) process.env[key] = value; }
      })();
      try {
        await child.ready; child.arranged(); await child.prepared; child.start();
        const answer = await completion.promise;
        assert.equal(answer.status, "failed", logs.join("\n"));
        assert.match(answer.detail ?? "", proof ? kind.startsWith("bucket") ? /requires.*instrument/iu : /requires residual artifacts and manifest/u :
          kind.startsWith("bucket") ? /FIRST_DRIVER_ACTION \/spawnpoint/u : /FIRST_DRIVER_ACTION \/item replace/u, logs.join("\n"));
      } finally { await child.stop("launch control complete"); }
    });
  }
}
