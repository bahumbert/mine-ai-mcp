/** The supervisor's reader of a runtime child's freeze pipe: one JSON line per freeze record, anything else unreadable. */
import type { Readable } from "node:stream";

/**
 * How long the supervisor waits, after a child's exit, for the last bytes of its freeze pipe before it declares the
 * failure. Measured on WSL with Bun 1.4.2 (120 runs of a child that wrote 0.3, 16 and 200 KB and exited at once, report
 * `2026-12-21-host-restart-window-t4-exit-before-drain.md`): the pipe's end came at most 0.44 ms after the exit event,
 * and in 2 of 120 runs the data came after it. Windows is not measured. A pipe a grandchild keeps open never ends
 * (POSIX semantics, unmeasured on Bun): this bound decides then.
 */
export const FREEZE_PIPE_DRAIN_MS = 100;

/**
 * Calls `then` once, when `pipe` has ended or closed (every byte of a child that exited is read) or {@link FREEZE_PIPE_DRAIN_MS}
 * have passed on `after`'s clock, whichever comes first.
 */
export function afterFreezePipeDrained(
  pipe: Readable,
  after: (ms: number, fire: () => void) => () => void,
  then: () => void,
): void {
  if (pipe.readableEnded || pipe.destroyed) {
    then();
    return;
  }
  const settle = () => {
    pipe.off("end", settle);
    pipe.off("close", settle);
    cancel();
    then();
  };
  const cancel = after(FREEZE_PIPE_DRAIN_MS, settle);
  pipe.once("end", settle);
  pipe.once("close", settle);
}

/** One line of a freeze pipe as the supervisor takes it: a record, or a line it cannot read. */
export type FreezePipeEvent =
  | { readonly kind: "record"; readonly record: object }
  | { readonly kind: "unreadable"; readonly reason: string; readonly text: string };

/**
 * Reads the freeze records one runtime child writes on its freeze pipe and hands each line to `deliver`, while
 * `isCurrent()` says the child is still the runtime (a replaced child's lines are dropped). A line that is not a JSON
 * object, or a last line no newline completed (the child was killed mid-write), is delivered as unreadable. Returns
 * `finish`, which delivers that last line: the child's exit calls it before the failure captures its rows, and the
 * pipe's end calls it too (a second call finds nothing left).
 */
export function readFreezePipe(
  pipe: Readable,
  isCurrent: () => boolean,
  deliver: (event: FreezePipeEvent) => void,
): () => void {
  let pending = "";
  const unreadable = (reason: string, text: string) => {
    if (isCurrent()) deliver({ kind: "unreadable", reason, text: text.slice(0, 200) });
  };
  const accept = (line: string) => {
    if (!isCurrent()) return;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Not JSON: reported as unreadable below.
    }
    if (typeof parsed === "object" && parsed !== null) deliver({ kind: "record", record: parsed });
    else unreadable("not a JSON object", line);
  };
  const finish = () => {
    if (pending === "") return;
    const cut = pending;
    pending = "";
    unreadable("cut off before its newline", cut);
  };
  pipe.setEncoding("utf8");
  pipe.on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) accept(line);
  });
  pipe.on("end", finish);
  pipe.on("error", (error) => unreadable(`freeze pipe error: ${error.message}`, ""));
  return finish;
}
