// The store worker's thread half: it runs in the worker thread, opens one bot-data connection and answers the named calls
// one at a time. The main thread's client (`bot-data-worker.ts`) starts this file as the worker's script and keeps the
// call queue, the death and replacement rules and close. The message shapes are shared, so they live here.
import { type MessagePort, parentPort, workerData } from "node:worker_threads";
import { BotDataConnection, type BotDataCommitHold, type BotDataWorldSource, type CheckpointedFile } from "./bot-data-connection.js";
import { botDataOperationNames } from "./bot-data-operations.js";
import { BotDataLockError, type StorageConnection, type StorageLockFailure } from "./storage-diagnostics.js";

/** What a worker is started with: the file and metadata of its connection, the world file it opens beside it, and the commit hold seam. */
export interface BotDataWorkerData {
  readonly botDataWorker: true;
  readonly file: string;
  readonly metadata: ReadonlyMap<string, string>;
  readonly world: BotDataWorldSource;
  readonly commitHold?: BotDataCommitHold;
}

export type WorkerInbound =
  | { readonly kind: "run"; readonly id: number; readonly op: string; readonly args: unknown }
  | { readonly kind: "close"; readonly id: number }
  | { readonly kind: "restore-autocheckpoint"; readonly cause: string; readonly file: CheckpointedFile };

export type WorkerOutbound =
  | { readonly kind: "ready"; readonly info: StorageConnection; readonly names: string[] }
  | { readonly kind: "open-failed"; readonly message: string }
  | { readonly kind: "reply"; readonly id: number; readonly ok: true; readonly value: unknown }
  | {
      readonly kind: "reply";
      readonly id: number;
      readonly ok: false;
      readonly message: string;
      readonly lockFailure?: StorageLockFailure;
    }
  | { readonly kind: "closed"; readonly id: number };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Open the connection, answer `ready` with the operation names, then serve one message at a time. */
function serve(port: MessagePort, data: BotDataWorkerData): void {
  let connection: BotDataConnection;
  try {
    connection = BotDataConnection.open({ kind: "persistent", file: data.file }, data.metadata, {
      world: data.world,
      commitHold: data.commitHold,
    });
  } catch (error) {
    port.postMessage({ kind: "open-failed", message: messageOf(error) } satisfies WorkerOutbound);
    return;
  }
  port.postMessage({ kind: "ready", info: connection.info, names: botDataOperationNames() } satisfies WorkerOutbound);
  port.on("message", (message: WorkerInbound) => {
    if (message.kind === "run") {
      try {
        const value = connection.execute(message.op, message.args);
        port.postMessage({ kind: "reply", id: message.id, ok: true, value } satisfies WorkerOutbound);
      } catch (error) {
        port.postMessage({
          kind: "reply",
          id: message.id,
          ok: false,
          message: messageOf(error),
          lockFailure: error instanceof BotDataLockError ? error.details : undefined,
        } satisfies WorkerOutbound);
      }
    } else if (message.kind === "restore-autocheckpoint") {
      connection.restoreAutomaticCheckpoints(message.cause, message.file);
    } else {
      connection.close();
      port.postMessage({ kind: "closed", id: message.id } satisfies WorkerOutbound);
      port.close();
    }
  });
}

const entry = parentPort === null ? null : (workerData as Partial<BotDataWorkerData> | null);
if (parentPort !== null && entry?.botDataWorker === true) serve(parentPort, entry as BotDataWorkerData);
