// The real runtime-process.ts reports its lost Minecraft connection to its supervisor, then stays up until the supervisor ends it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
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

interface LossCase {
  readonly kick?: string | object;
  readonly joinKick?: string;
  /** The fake bot's connection ends while the runtime starts, after its join. */
  readonly endInStart?: boolean;
  /** Faults in the fake bot's clean-up: leaving the server throws, ending the silence watch throws, or there is no `quit`. */
  readonly quitThrows?: boolean;
  readonly unwatchThrows?: boolean;
  readonly quitMissing?: boolean;
  /** A real address the runtime joins with Mineflayer's own client, in place of the fake bot. */
  readonly address?: { readonly host: string; readonly port: number };
}

/** The process's environment for a case: what tells the fixture which bot it gets. */
function fixtureEnvironment(options: LossCase): NodeJS.ProcessEnv {
  const { joinKick, endInStart, quitThrows, unwatchThrows, quitMissing, address } = options;
  return {
    ...process.env,
    ...(joinKick === undefined ? {} : { FIXTURE_JOIN_KICK: joinKick }),
    ...(endInStart ? { FIXTURE_END_IN_START: "1" } : {}),
    ...(quitThrows ? { FIXTURE_QUIT_THROWS: "1" } : {}),
    ...(unwatchThrows ? { FIXTURE_UNWATCH_THROWS: "1" } : {}),
    ...(quitMissing ? { FIXTURE_NO_QUIT: "1" } : {}),
    ...(address === undefined ? {} : { FIXTURE_REAL_BOT: "1" }),
  };
}

/** A port of this machine that nothing listens on: the system's pick, closed again. */
async function closedPort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

/**
 * Runs the runtime process and reports its connection lost. On the fake bot: once it is ready (after the server's kick
 * `kick` when given), or, with `joinKick` or `endInStart`, before it is ready (the join fails). With `address` the join
 * of that address fails by itself. Once the report arrives the process is asked to ping: it answers only while it is still up, then the
 * case kills it as the supervisor would. Returns the report, whether the process answered the ping, and its output.
 */
async function runUntilConnectionLost(t: TestContext, options: LossCase = {}) {
  const root = await mkdtemp(path.join(tmpfsDirectory(), "runtime-process-lost-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { address } = options;
  const addressFlags = address === undefined ? [] : ["--minecraft-host", address.host, "--minecraft-port", String(address.port)];
  const bootstrap = runtimeBootstrap({
    source: { kind: "unavailable", reason: "Connection loss test" },
    configuration: parseHostOptions(["--data-root", root, ...addressFlags]),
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
      env: fixtureEnvironment(options),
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

// A server that is down (live 2026-12-31: the refused join ended the process with no report, and three start-up
// retries later the bot stayed stopped).
for (const [name, host, loss] of [
  ["a join refused at a closed port", "127.0.0.1", /ECONNREFUSED/],
  // `.invalid` never resolves (RFC 2606); the port is not 25565, so the client looks up no SRV record first.
  ["a join to a host name that does not resolve", "no-such-server.invalid", /ENOTFOUND|EAI_AGAIN/],
] as const) {
  test(`${name} is a lost connection: reported with its cause, and the process stays up`, async (t) => {
    const address = { host, port: await closedPort() };
    const { report, answeredAfterReport, output } = await runUntilConnectionLost(t, { address });
    assert.equal(report?.kind, "connection_lost", output);
    assert.match(report?.reason ?? "", loss, output);
    assert.equal(report?.final, null);
    assert.equal(answeredAfterReport, true, "the failed join exited before its supervisor could end it");
  });
}

for (const [name, failedJoin, loss, failures] of [
  [
    "a kick before the login",
    { joinKick: '"Server closed"', quitThrows: true, unwatchThrows: true },
    /^Server closed$/,
    ["leaving the server failed", "stopping the silence watch failed"],
  ],
  [
    "a connection that ends while the runtime starts",
    { endInStart: true, quitThrows: true },
    /^Minecraft connection ended: socketClosed$/,
    ["leaving the server failed"],
  ],
] as const) {
  test(`after ${name}, a clean-up that throws does not hide the join's loss`, async (t) => {
    const { report, output } = await runUntilConnectionLost(t, failedJoin);
    assert.equal(report?.kind, "connection_lost", output);
    assert.match(report?.reason ?? "", loss, output);
    for (const failure of failures) {
      assert.match(output, new RegExp(`\\[mine-ai-mcp\\] cleaning up after the failed join failed too: Error: ${failure}`), output);
    }
  });
}

test("a failed join of a bot with no quit yet ends its client, and no clean-up fails", async (t) => {
  const { report, output } = await runUntilConnectionLost(t, { joinKick: '"Server closed"', quitMissing: true });
  assert.equal(report?.kind, "connection_lost", output);
  assert.match(output, /\[fixture\] client ended: Minecraft MCP server stopped\./, output);
  assert.doesNotMatch(output, /cleaning up after the failed join/, output);
});

test("a server that closes the connection before the login is a lost connection too", async (t) => {
  const server = createServer((socket) => {
    socket.resume();
    socket.end();
  }).listen(0, "127.0.0.1");
  t.after(() => void server.close());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const { report, answeredAfterReport, output } = await runUntilConnectionLost(t, { address: { host: "127.0.0.1", port } });
  assert.deepEqual(report, { kind: "connection_lost", reason: "Minecraft connection ended: socketClosed", final: null }, output);
  assert.equal(answeredAfterReport, true, "the failed join exited before its supervisor could end it");
});
