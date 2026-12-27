// The real runtime-process.ts reports its lost Minecraft connection to its supervisor, then stays up until the supervisor ends it.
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

/** A child that has not sent its report by then is not going to: the case takes about 1 s at a load of 16 on 24 cores. */
const REPORT_BOUND_MS = 20_000;
/** The real wait between the report and the ping (see `runUntilConnectionLost`). */
const PING_DELAY_MS = 50;

interface Report {
  readonly kind?: string;
  readonly reason?: string;
  readonly final?: string | null;
}

/**
 * Runs the runtime process on the fake bot and reports its connection lost: once it is ready (after the server's kick
 * `kick` when given), or, with `joinKick`, before its login (the join fails). Once the report arrives the process is asked
 * to ping: it answers only while it is still up, then the case kills it as the supervisor would. Returns the report,
 * whether the process answered the ping, and the process output.
 */
async function runUntilConnectionLost(t: TestContext, options: { kick?: string | object; joinKick?: string } = {}) {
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
    {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: options.joinKick === undefined ? process.env : { ...process.env, FIXTURE_JOIN_KICK: options.joinKick },
    },
  );
  let output = "";
  let report = null as Report | null; // A cast: the callback below assigns it, which narrowing cannot see.
  let answeredAfterReport = false;
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  child.on("message", (message: { kind?: string }) => {
    if (message.kind === "ready") child.send({ kind: "lose-connection", kick: options.kick });
    if (message.kind === "connection_lost") {
      report = message as Report;
      // A real wait of 50 ms, far under the process's 5 s exit wait: a process that exits right after its report is gone
      // by then. The wait only proves it stays up for a while, not the whole wait.
      setTimeout(() => {
        if (child.connected) child.send({ kind: "ping" });
      }, PING_DELAY_MS);
    }
    if (message.kind === "pong") {
      answeredAfterReport = report !== null;
      child.kill("SIGKILL"); // The supervisor's kill: it ends the process at once.
    }
  });
  const bound = setTimeout(() => child.kill("SIGKILL"), REPORT_BOUND_MS);
  await once(child, "close");
  clearTimeout(bound);
  return { report, answeredAfterReport, output };
}

test("a lost Minecraft connection reports to its supervisor and stays up until the supervisor ends it", async (t) => {
  const { report, answeredAfterReport, output } = await runUntilConnectionLost(t);
  assert.deepEqual(report, { kind: "connection_lost", reason: "Minecraft connection ended: socketClosed", final: null });
  assert.equal(answeredAfterReport, true, "the process did not answer after its report: it exited before its supervisor could end it");
  assert.match(
    output,
    /the Minecraft connection was lost \(Minecraft connection ended: socketClosed\): ending the runtime so its supervisor starts it again\./,
    output,
  );
});

test("a server kick after the join that names a refusal reports that refusal as final", async (t) => {
  // The play kick is an NBT compound, as the server sends it (facts: the raw kick values).
  const kick = { type: "compound", value: { translate: { type: "string", value: "multiplayer.disconnect.not_whitelisted" } } };
  const { report } = await runUntilConnectionLost(t, { kick });
  assert.equal(report?.final, "not_whitelisted");
});

test("a server kick before the login (a failed join) that names a refusal reports it as final and stays up", async (t) => {
  const joinKick = '{"translate":"multiplayer.disconnect.not_whitelisted"}';
  const { report, answeredAfterReport, output } = await runUntilConnectionLost(t, { joinKick });
  assert.equal(report?.kind, "connection_lost");
  assert.equal(report?.final, "not_whitelisted");
  assert.equal(answeredAfterReport, true, "the failed join exited before its supervisor could end it");
  assert.match(output, /the Minecraft join failed \(/, output);
});
