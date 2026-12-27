// The real runtime-process.ts ends itself when its Minecraft connection is lost, so its supervisor starts it again.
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

/** A child that has not ended by then is not going to: the case takes about 1 s at a load of 16 on 24 cores. */
const CHILD_BOUND_MS = 20_000;

/** Runs the runtime process on the fake bot, loses its connection once it is ready, and returns how it ended. */
async function runUntilConnectionLost(t: TestContext) {
  const root = await mkdtemp(path.join(tmpfsDirectory(), "runtime-process-lost-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bootstrap = runtimeBootstrap({
    source: { kind: "unavailable", reason: "Connection loss test" },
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
    if (message.kind === "ready") child.send({ kind: "lose-connection" });
  });
  const bound = setTimeout(() => child.kill("SIGKILL"), CHILD_BOUND_MS);
  const [exitCode] = (await once(child, "close")) as [number | null];
  clearTimeout(bound);
  return { exitCode, output };
}

test("a lost Minecraft connection ends the runtime process with 1 and says why", async (t) => {
  const { exitCode, output } = await runUntilConnectionLost(t);
  assert.equal(exitCode, 1, output);
  assert.match(output, /the Minecraft connection was lost \(Minecraft connection ended: socketClosed\): ending the runtime/, output);
});
