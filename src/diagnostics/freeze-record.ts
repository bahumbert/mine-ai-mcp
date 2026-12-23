/** The freeze record of one stall: its JSON line on the freeze pipe, then its file, written by the freeze watch worker. */
import fs from "node:fs";
import path from "node:path";

/**
 * The descriptor a runtime child gets for its freeze pipe: the fifth stdio entry after stdin, stdout, stderr and IPC.
 * The spike (`.agent/reports/2026-12-21-host-stall-spike.md`, section d) showed it works on WSL and on Windows.
 */
export const FREEZE_PIPE_FD = 4;

/** The record a freeze watch writes: the stall, its markers and sections, the memory and the thread's stack. */
export interface FreezeBody {
  readonly bot: string;
  readonly stallStart: string;
  readonly stalledForMs: number;
  readonly stallMs: number;
  readonly markers: readonly unknown[];
  readonly openSections: readonly unknown[];
  readonly sectionOverflow: number;
  /** `process.memoryUsage()` of the runtime. */
  readonly memory: object;
  /** The paused main thread's frames, or why they were not read. */
  readonly stack: string | readonly string[];
}

export interface FreezeRecord extends FreezeBody {
  /**
   * Milliseconds from the reading that crossed the stall bound to the pipe write (the same value on the pipe and in the
   * file). It includes the stack read before the write (up to 500 ms), so the pipe goes first only after that read.
   */
  readonly writtenAfterMs: number;
}

/** The file-system calls the writer makes; a test passes its own to see their order. */
export interface FreezeFs {
  writeSync(fd: number, bytes: Uint8Array, offset: number, length: number): number;
  mkdirSync(dir: string): void;
  writeFileSync(file: string, text: string): void;
  renameSync(from: string, to: string): void;
}

export interface FreezeWrite {
  readonly dir: string;
  /** The freeze pipe's descriptor in the runtime, or null when the runtime has none. */
  readonly pipeFd: number | null;
  /** The clock reading at the crossing that made this record. */
  readonly startedAtMs: number;
  readonly nowMs: () => number;
  readonly fs?: FreezeFs;
  /** Where a failed pipe write is reported (default: stderr). */
  readonly report?: (text: string) => void;
}

const nodeFs: FreezeFs = {
  writeSync: (fd, bytes, offset, length) => fs.writeSync(fd, bytes, offset, length),
  mkdirSync: (dir) => { fs.mkdirSync(dir, { recursive: true }); },
  writeFileSync: (file, text) => { fs.writeFileSync(file, text); },
  renameSync: (from, to) => { fs.renameSync(from, to); },
};

/**
 * Writes one stall's record: first one compact JSON line to the freeze pipe (the supervisor reads it even if the file
 * cannot be written), then the pretty file as `<name>.part` and renamed into place, so a reader never sees half a file.
 * A pipe that fails is not thrown: it is reported (EPIPE, a closed reader, included) and the file is still written.
 * Returns the file's path.
 */
export function writeFreezeRecord(body: FreezeBody, write: FreezeWrite): string {
  const io = write.fs ?? nodeFs;
  const record: FreezeRecord = { ...body, writtenAfterMs: write.nowMs() - write.startedAtMs };
  if (write.pipeFd !== null) {
    try {
      writePipeLine(io, write.pipeFd, `${JSON.stringify(record)}\n`);
    } catch (cause) {
      // The file below is the record then: the supervisor may be gone, or the descriptor is not a pipe.
      (write.report ?? reportToStderr)(`[mine-ai-mcp] freeze pipe write failed: ${String(cause)}\n`);
    }
  }
  const file = path.join(write.dir, `freeze-${body.stallStart.replace(/[:.]/g, "-")}.json`);
  io.mkdirSync(write.dir);
  io.writeFileSync(`${file}.part`, JSON.stringify(record, null, 2));
  io.renameSync(`${file}.part`, file);
  return file;
}

function reportToStderr(text: string): void {
  process.stderr.write(text);
}

/** A blocking pipe takes a partial write: the loop sends the rest of the line until every byte is in. */
function writePipeLine(io: FreezeFs, fd: number, line: string): void {
  const bytes = Buffer.from(line, "utf8");
  for (let sent = 0; sent < bytes.length;) sent += io.writeSync(fd, bytes, sent, bytes.length - sent);
}
