import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { daemonCommand, daemonEnv, daemonLockPath, ensureDaemon } from "./daemon-launch.ts";
import { daemonListens, exchange } from "./daemon-client.ts";
import { monotonicNow } from "../../../src/utils/monotonic-clock.ts";

// A stand-in daemon: listens on --socket, exits when a client sends "stop".
const STUB_DAEMON = `import net from "node:net";
const socket = process.argv[process.argv.indexOf("--socket") + 1];
const server = net.createServer(connection => {
  connection.on("error", () => {});
  connection.on("data", data => { if (String(data).includes("stop")) { server.close(); process.exit(0); } });
});
server.listen(socket);
`;

const DEFAULT_SOCKET = join(homedir(), ".cache", "mine-ai", "scenario-control", "daemon.sock");

test("every socket's daemon lock is the socket with .lock beside it: the default socket's, and a daemon of your own's so both can run", () => {
  for (const [socket, lock] of [[DEFAULT_SOCKET, `${DEFAULT_SOCKET}.lock`], ["/tmp/mine-w4.sock", "/tmp/mine-w4.sock.lock"]] as const) {
    assert.equal(daemonLockPath(socket), lock);
  }
});

test("the daemon is started under a non-blocking flock so a second start exits instead of waiting", () => {
  const [program, ...args] = daemonCommand("/repo/tests/minecraft/shared/daemon.ts", "/tmp/mine-w4.sock", 25_300, "/usr/bin/bun");
  assert.equal(program, "flock");
  assert.deepEqual(args, ["-n", "/tmp/mine-w4.sock.lock", "/usr/bin/bun", "/repo/tests/minecraft/shared/daemon.ts", "--socket", "/tmp/mine-w4.sock", "--port", "25300"]);
});

test("without a socket or port the daemon gets neither option", () => {
  const [, ...args] = daemonCommand("/d.ts", undefined, undefined, "bun");
  assert.deepEqual(args, ["-n", `${DEFAULT_SOCKET}.lock`, "bun", "/d.ts"]);
});

test("the first start creates a socket parent that does not exist yet, and the daemon it starts binds there", async () => {
  const root = await mkdtemp(join(tmpdir(), "mine-ai-launch-"));
  try {
    const socketPath = join(root, "absent", "nested", "d.sock");
    const stub = join(root, "stub-daemon.mjs");
    writeFileSync(stub, STUB_DAEMON);
    await ensureDaemon({ socketPath, port: undefined, daemonFile: stub, repoRoot: root });
    assert.equal(await daemonListens(socketPath), true);
    const stopping = await exchange(socketPath, { type: "stop" }, () => {});
    await stopping.closed;
    // wall bound: a stub process's exit, not server-paced; measured stop -> not listening 3-4 ms over 5 runs (WSL, 2026-11-27); 10 s is the hang detector, ~2500x that
    const deadline = monotonicNow() + 10_000;
    while (await daemonListens(socketPath)) {
      assert.ok(monotonicNow() < deadline, "the stub daemon did not stop after stop");
      // real wait: the stub is a real child process; its exit is polled through its socket state, not a fake clock
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the daemon starts without the first submitter's MINE_AI_* client variables, which would reach every later submitter's clients", () => {
  const env = daemonEnv({ MINE_AI_DIG_TRACE: "/tmp/t", MINE_AI_SCENARIO_EVIDENCE: "1", MINE_AI_SCENARIO_MSPT_ADMIT_MS: "30", PATH: "/bin" });
  assert.deepEqual(env, { MINE_AI_SCENARIO_MSPT_ADMIT_MS: "30", PATH: "/bin" });
});
