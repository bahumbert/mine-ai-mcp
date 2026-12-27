// Ends a Minecraft connection after 30 s with no packet from the server; it replaces the client's own check, which counts from the last keep-alive only (`keepalive.js:15-21`).
import type { EventEmitter } from "node:events";
import { monotonicNow } from "../utils/monotonic-clock.js";

/** The silence after which the connection is ended. A server that sends nothing for this long is lost (2026-12-27, the lost-connection plan). */
export const SILENCE_MS = 30_000;
/** How often the silence is read. */
const CHECK_INTERVAL_MS = 1_000;
/** Two checks this far apart mean the host itself slept (WSL, a suspended PC), not the server: the count restarts. */
const HOST_SLEPT_GAP_MS = 5_000;

/** What the watch needs of the client: its packets, its `error` and `end` events, and `end` itself (`client.js` `end`). */
export type SilenceClient = Pick<EventEmitter, "on" | "off" | "emit"> & { end(reason: string): void };

export interface SilenceWatchOptions {
  /** The silence that ends the connection; 30 s when not given. */
  readonly silenceMs?: number;
  /** The clock the silence is counted on; the monotonic clock when not given. */
  readonly now?: () => number;
}

/**
 * Watches `client` for silence from the server. The count starts at the first packet (the connect timeout covers the
 * time before it); when `silenceMs` pass with no packet the watch reports it as an error and ends the client. The
 * client's `end` or the returned disposal stops the watch and removes its listeners and timer.
 */
export function watchSilence(client: SilenceClient, options: SilenceWatchOptions = {}): Disposable {
  const silenceMs = options.silenceMs ?? SILENCE_MS;
  const now = options.now ?? monotonicNow;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastPacketAt = 0;
  let lastCheckAt = 0;

  const stopWatching = () => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) clearInterval(timer);
    timer = null;
    client.off("packet", onPacket);
    client.off("end", stopWatching);
  };

  const checkSilence = () => {
    const at = now();
    const hostSlept = at - lastCheckAt >= HOST_SLEPT_GAP_MS;
    lastCheckAt = at;
    if (hostSlept) {
      lastPacketAt = at;
      return;
    }
    if (at - lastPacketAt < silenceMs) return;
    stopWatching();
    client.emit("error", new Error(`no data from the server for ${silenceMs / 1_000} s`));
    client.end("silence");
  };

  function onPacket() {
    lastPacketAt = now();
    if (timer !== null) return;
    lastCheckAt = lastPacketAt;
    timer = setInterval(checkSilence, CHECK_INTERVAL_MS);
  }

  client.on("packet", onPacket);
  client.on("end", stopWatching);
  return { [Symbol.dispose]: stopWatching };
}
