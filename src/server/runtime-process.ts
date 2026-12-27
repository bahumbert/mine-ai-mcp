import { processIpcChannel, serveLinkSessions } from "./ipc-transport.js";
import { reportRuntimeLiveness } from "./runtime-liveness.js";
import { handleStopSignals } from "./runtime-stop-signals.js";
import { endLostRuntime } from "./end-lost-runtime.js";
import { ConnectionFailed, type ConnectionLoss } from "./lost-connection.js";
import { reportFaultToStderrAndParent, reportUnhandledRejections } from "./process-faults.js";
import { startFreezeWatch } from "../diagnostics/freeze-watch.js";
import type { RuntimeBootstrap } from "./host.js";

// This private entrypoint can only be booted by the package's supervising host.
if (!process.send) throw new Error("Start Mine AI MCP through startHost, not its private runtime process.");
// First: a promise left unhandled while the runtime loads or runs is reported to the supervisor, it does not end this process.
const faults = reportUnhandledRejections((fault) => reportFaultToStderrAndParent("mine-ai-mcp runtime", fault));
process.once("exit", () => faults[Symbol.dispose]());
const reporting = reportRuntimeLiveness();
/** The IPC channel to the supervisor as the link sees it; a send after the parent left is refused by `connected`, not thrown. */
const parentChannel = processIpcChannel();
process.once("disconnect", () => process.exit(1));
process.once("exit", () => reporting[Symbol.dispose]());

try {
  // Our parent serializes this typed bootstrap; it is not a public input boundary.
  const { source, configuration, freezeDirectory, freezePipeFd, embedded }: RuntimeBootstrap = JSON.parse(process.argv[2]!);
  const { startRuntimeHost } = await import("./runtime-host.js");
  // After the import: loading the modules blocks the loop for seconds (2.5 s measured, live 2026-10-11: four freeze files
  // with no markers at host start), and that is not a freeze of the running runtime.
  const freeze = startFreezeWatch({ dir: freezeDirectory, botName: configuration.instanceId, pipeFd: freezePipeFd });
  process.once("exit", () => freeze[Symbol.dispose]());
  const host = await startRuntimeHost(
    source,
    { ...configuration, listenHost: "127.0.0.1", listenPort: 0 },
    endOnStoppedStore,
    (loss) => {
      process.stderr.write(
        `[mine-ai-mcp] the Minecraft connection was lost (${loss.reason}): ending the runtime so its supervisor starts it again.\n`,
      );
      endLostRuntime(
        () => host.closeRuntime(),
        () => reportConnectionLost(loss),
        () => process.exit(1),
        (line) => process.stderr.write(line),
      );
    },
  );
  // Before `ready`: the parent opens its sessions only after it, and every one is answered by this server.
  const links = serveLinkSessions(
    parentChannel,
    () => host.createMcpSession(),
    (line) => process.stderr.write(`[mine-ai-mcp] ${line}\n`),
    host.links,
  );
  process.once("exit", () => links[Symbol.dispose]());
  const requestStop = (failure?: unknown) => {
    if (failure !== undefined) reportFailure(failure);
    links[Symbol.dispose]();
    void host.close().catch(reportFailure);
  };
  host.server.on("error", requestStop);
  handleStopSignals(process, { embedded, isConnected: () => process.connected, requestStop: () => requestStop() });
  const address = host.server.address();
  if (!address || typeof address === "string") throw new Error("Minecraft MCP requires a TCP listener.");
  process.send?.({ kind: "ready", port: address.port });
} catch (cause) {
  if (cause instanceof ConnectionFailed) {
    // The join failed: no host to close, so the report goes out at once and the supervisor's join-failure rule decides.
    process.stderr.write(
      `[mine-ai-mcp] the Minecraft join failed (${cause.loss.reason}): ending the runtime so its supervisor starts it again.\n`,
    );
    endLostRuntime(
      () => Promise.resolve(),
      () => reportConnectionLost(cause.loss),
      () => process.exit(1),
      (line) => process.stderr.write(line),
    );
  } else {
    process.stderr.write(`[mine-ai-mcp] ${cause instanceof Error ? cause.stack : String(cause)}\n`);
    process.exit(1);
  }
}

/**
 * Tells the supervisor the Minecraft connection was lost. A parent that has already left gets nothing: its disconnect
 * ends this process anyway.
 */
function reportConnectionLost(loss: ConnectionLoss): void {
  if (process.connected) process.send?.({ kind: "connection_lost", reason: loss.reason, final: loss.final });
}

/**
 * A store that stopped for good stays stopped for the life of the process: end it now, so the supervisor starts the
 * runtime again within its restart limit. No `host.close()`: it would wait on the store that does not answer.
 */
function endOnStoppedStore(cause: string): void {
  process.stderr.write(`[mine-ai-mcp] the bot-data store stopped (${cause}): ending the runtime so its supervisor starts it again.\n`);
  process.exit(1);
}

function reportFailure(cause: unknown): void {
  process.stderr.write(`[mine-ai-mcp] ${cause instanceof Error ? cause.stack : String(cause)}\n`);
  process.exitCode = 1;
}
