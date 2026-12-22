// One bounded open of a window (plan 2026-12-22-level6-leftovers-runtime, Task T8). Mineflayer's `openBlock` takes no signal
// and waits for `windowOpen` with its own 20 s bound (`promise_utils.js:102`, `inventory.js:445`), so a station that opens no
// window held its caller that long; here an open gives up after 40 server ticks instead.
import type { Bot } from "mineflayer";
import { serverPacedSignal } from "../world/server-paced.js";

/** The server ticks an open may take to answer with a window (measured: at most 11 at 20 tps and 6 at 10 tps, contract check `window-open-ticks`). */
export const WINDOW_OPEN_TICKS = 40;

/** A window the open returns: it is closed with `close()`. */
export interface OpenedWindow {
  close(): void;
}

/** The open gave up: the server answered no window within the bound. */
export class WindowOpenTimeout extends Error {
  constructor() {
    super(`no window within ${WINDOW_OPEN_TICKS} server ticks`);
    this.name = "WindowOpenTimeout";
  }
}

/**
 * Each bot's watch after a give-up or a cancel, while a window the server still owes may arrive. A window names no block, so a
 * bot has one answer owed at a time: the next open of that bot waits for the watch to end.
 */
const watches = new WeakMap<Bot, Promise<void>>();

/**
 * Each bot's latest open: the token of the open that started last. An abandoned open may still resolve with a window after a newer
 * open has started; that window is the newer open's, and the abandoned open must not close it.
 */
const latest = new WeakMap<Bot, object>();

/**
 * Open a window, bounded by `WINDOW_OPEN_TICKS` server ticks and cancelled by `signal`. Resolves with the window; rejects with
 * the open's own failure, a `WindowOpenTimeout`, or the signal's reason. A give-up or a cancel leaves a watch behind (`watchLate`).
 */
export async function openWindow<W extends OpenedWindow>(bot: Bot, open: () => Promise<W>, signal?: AbortSignal): Promise<W> {
  signal?.throwIfAborted();
  const pending = watches.get(bot);
  if (pending) await untilWatchEnds(pending, signal);
  signal?.throwIfAborted();
  // Mineflayer's open starts now, synchronously, and cannot be cancelled: its promise is only observed here.
  const mine = {};
  latest.set(bot, mine);
  const attempt = open();
  using bound = serverPacedSignal(bot, WINDOW_OPEN_TICKS);
  const outcome = await settleOpen(attempt, bound.signal, signal);
  switch (outcome.kind) {
    case "window":
      return outcome.window;
    case "failed":
      throw outcome.cause;
    case "expired":
      watchLate(bot, attempt, mine);
      throw new WindowOpenTimeout();
    case "cancelled":
      watchLate(bot, attempt, mine);
      throw outcome.reason;
  }
}

type OpenOutcome<W> =
  | { readonly kind: "window"; readonly window: W }
  | { readonly kind: "failed"; readonly cause: unknown }
  | { readonly kind: "expired" }
  | { readonly kind: "cancelled"; readonly reason: unknown };

/** Whichever comes first: the open's window or failure, the bound's end, or the caller's cancel. */
function settleOpen<W>(attempt: Promise<W>, bound: AbortSignal, signal: AbortSignal | undefined): Promise<OpenOutcome<W>> {
  return new Promise((resolve) => {
    const onBound = () => finish({ kind: "expired" });
    const onCancel = () => finish({ kind: "cancelled", reason: signal?.reason });
    const finish = (outcome: OpenOutcome<W>) => {
      bound.removeEventListener("abort", onBound);
      signal?.removeEventListener("abort", onCancel);
      resolve(outcome);
    };
    attempt.then(
      (window) => finish({ kind: "window", window }),
      (cause: unknown) => finish({ kind: "failed", cause }),
    );
    bound.addEventListener("abort", onBound, { once: true });
    signal?.addEventListener("abort", onCancel, { once: true });
    if (bound.aborted) onBound();
    else if (signal?.aborted) onCancel();
  });
}

/** The watch's end, or the caller's cancel while it is waited for. */
function untilWatchEnds(watch: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return watch;
  return new Promise((resolve, reject) => {
    const onCancel = () => reject(signal.reason);
    signal.addEventListener("abort", onCancel, { once: true });
    watch.then(() => {
      signal.removeEventListener("abort", onCancel);
      resolve();
    });
  });
}

/**
 * After a give-up or a cancel: a window the server still answers is closed at once, by the abandoned open's own result (its
 * `once` resolves with the window, and it stays until Mineflayer's 20 s bound). That covers a window that arrives in the
 * same `windowOpen` event that cancelled the open, which the caller's listener runs before the open's promise settles. The
 * watch ends with the first `windowOpen` or `WINDOW_OPEN_TICKS` server ticks on, whichever is first, and drops its listener then.
 * A window that resolves the abandoned open after a newer open has started is closed only when this watch heard it; the
 * newer open's window is left to its caller.
 */
function watchLate(bot: Bot, attempt: Promise<OpenedWindow>, mine: object): void {
  const bound = serverPacedSignal(bot, WINDOW_OPEN_TICKS);
  let end!: () => void;
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  let heard: unknown;
  attempt.then(
    (window) => {
      if (window === heard || latest.get(bot) === mine) window.close();
    },
    () => undefined,
  );
  const onWindow = (window: unknown) => {
    heard = window;
    finish();
  };
  const finish = () => {
    bot.removeListener("windowOpen", onWindow);
    bound.signal.removeEventListener("abort", finish);
    bound[Symbol.dispose]();
    if (watches.get(bot) === ended) watches.delete(bot);
    end();
  };
  watches.set(bot, ended);
  bot.on("windowOpen", onWindow);
  bound.signal.addEventListener("abort", finish, { once: true });
  if (bound.signal.aborted) finish();
}
