// The real runtime-process.ts ends itself when its bot-data store stops, so its supervisor starts it again.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { tmpfsDirectory } from "../test-support/bot-data.js";
import { parseHostOptions } from "./config.js";
import { runtimeBootstrap } from "./host.js";

/** A child that has not ended by then is not going to: each case takes about 1 s at a load of 16 on 24 cores. */
const CHILD_BOUND_MS = 20_000;

/** Runs the runtime process on the fake bot, has its store stopped once it is ready, and returns how it ended. */
async function runUntilStoreStops(t: TestContext, how: "deaths" | "silence") {
  const root = await mkdtemp(path.join(tmpfsDirectory(), "runtime-process-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bootstrap = runtimeBootstrap({
    source: { kind: "unavailable", reason: "Store stop test" },
    configuration: parseHostOptions(["--data-root", root]),
    freezeDirectory: path.join(root, "incidents"),
    freezePipe: false,
    embedded: false,
  });
  const file = (name: string) => fileURLToPath(new URL(name, import.meta.url));
  const child = spawn(
    process.execPath,
    ["--preload", file("./runtime-process-store.fixture.ts"), file("./runtime-process.ts"), JSON.stringify(bootstrap)],
    { stdio: ["ignore", "pipe", "pipe", "ipc"] },
  );
  let output = "";
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  child.on("message", (message: { kind?: string }) => {
    if (message.kind === "ready") child.send({ kind: "stop-store", how });
  });
  const bound = setTimeout(() => child.kill("SIGKILL"), CHILD_BOUND_MS);
  const [exitCode] = (await once(child, "close")) as [number | null];
  clearTimeout(bound);
  return { exitCode, output };
}

test("a store stopped by a second thread death ends the runtime process with 1 and says why", async (t) => {
  const { exitCode, output } = await runUntilStoreStops(t, "deaths");
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[mine-ai-mcp\] the bot-data store stopped \(second death: exit code 1\): ending the runtime/, output);
});

test("a store that never answers ends the runtime process with 1, its thread still inside the query", async (t) => {
  const { exitCode, output } = await runUntilStoreStops(t, "silence");
  assert.equal(exitCode, 1, output);
  assert.match(output, /\[mine-ai-mcp\] the bot-data store stopped \(no reply for 60 s\): ending the runtime/, output);
});
