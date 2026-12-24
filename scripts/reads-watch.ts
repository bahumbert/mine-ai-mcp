/**
 * The inotify side of the read trace (Linux, `bun:ffi`): one watch per lane's copy, which lists the files and folders
 * opened in it, records a removed, moved or overflowed folder, and records a write in it. reads-audit.ts runs the tests and
 * reads the watch.
 */
import { dlopen } from "bun:ffi";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const IN_ATTRIB = 0x4;
const IN_MODIFY = 0x2;
const IN_OPEN = 0x20;
const IN_MOVED_FROM = 0x40;
const IN_MOVED_TO = 0x80;
const IN_CREATE = 0x100;
const IN_DELETE = 0x200;
const IN_DELETE_SELF = 0x400;
const IN_MOVE_SELF = 0x800;
const IN_Q_OVERFLOW = 0x4000;
const IN_IGNORED = 0x8000;
const IN_ISDIR = 0x40000000;
const IN_CLOEXEC = 0x80000;
const IN_NONBLOCK = 0x800;
/**
 * The events that change a folder's entries, a file's content or a file's attributes (a chmod, a timestamp): a run that
 * has one wrote in its copy.
 */
const WRITE_MASK = IN_ATTRIB | IN_MODIFY | IN_MOVED_FROM | IN_MOVED_TO | IN_CREATE | IN_DELETE;
const WATCH_MASK = IN_OPEN | IN_DELETE_SELF | IN_MOVE_SELF | WRITE_MASK;
const EVENT_HEADER_BYTES = 16;

/** The four libc functions inotify needs (a test replaces one with a failing function). */
export type Inotify = {
  inotify_init1(flags: number): number;
  inotify_add_watch(fd: number, path: string, mask: number): number;
  read(fd: number, buffer: Buffer, count: number): number;
  close(fd: number): number;
};

/** One lane's copy and its inotify instance: the folders it watches and what its run opened since the last drain. */
export interface Watch {
  copy: string;
  fd: number;
  dirs: Map<number, string>;
  files: Set<string>;
  folders: Set<string>;
  /** Queue overflow during the current run: its reads are not complete. */
  overflow: boolean;
  /** A watched folder was removed or moved: the copy is made again before the next file. */
  dirty: boolean;
  /** A file or folder of the copy was changed (`WRITE_MASK`) since the last reset: the copy is made again before the next file. */
  written: boolean;
  /** inotify could not start or watch a folder: no run of this lane can pass. */
  broken: boolean;
}

/** Loads the four libc functions inotify needs. */
export function loadInotify(): Inotify {
  const lib = dlopen("libc.so.6", {
    inotify_init1: { args: ["int"], returns: "int" },
    inotify_add_watch: { args: ["int", "cstring", "u32"], returns: "int" },
    read: { args: ["int", "ptr", "usize"], returns: "i64" },
    close: { args: ["int"], returns: "int" },
  });
  return lib.symbols as unknown as Inotify;
}

/** Watches every folder of the copy for opens, for removal or move, and for writes (inotify is not recursive). */
export function openWatch(libc: Inotify, copy: string): Watch {
  const fd = libc.inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
  const watch: Watch = { copy, fd, dirs: new Map(), files: new Set(), folders: new Set(), overflow: false, dirty: false, written: false, broken: fd < 0 };
  const add = (absolute: string, relative: string): void => {
    const wd = libc.inotify_add_watch(fd, absolute, WATCH_MASK);
    if (wd < 0) watch.broken = true;
    else watch.dirs.set(wd, relative);
  };
  const walk = (absolute: string, relative: string): void => {
    add(absolute, relative);
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(absolute, entry.name), relative === "" ? entry.name : `${relative}/${entry.name}`);
    }
  };
  walk(copy, "");
  return watch;
}

/**
 * Reads the queued events into the sets. An overflowed queue sets `overflow`; a watch that ends (its folder removed or
 * moved) sets `dirty`. A folder opened by itself (its event has no name) is a listing of that folder, the root's
 * included.
 */
export function drain(libc: Inotify, watch: Watch): void {
  const buffer = Buffer.alloc(64 * 1024);
  for (;;) {
    const count = Number(libc.read(watch.fd, buffer, buffer.length));
    if (count <= 0) return;
    let offset = 0;
    while (offset + EVENT_HEADER_BYTES <= count) {
      const wd = buffer.readInt32LE(offset);
      const mask = buffer.readUInt32LE(offset + 4);
      const length = buffer.readUInt32LE(offset + 12);
      const name = buffer.subarray(offset + EVENT_HEADER_BYTES, offset + EVENT_HEADER_BYTES + length).toString("utf8").replace(/\0[\s\S]*$/u, "");
      offset += EVENT_HEADER_BYTES + length;
      recordEvent(watch, { wd, mask, name });
    }
  }
}

/** Applies one inotify event to the watch. */
function recordEvent(watch: Watch, event: { wd: number; mask: number; name: string }): void {
  const { wd, mask, name } = event;
  if (mask & IN_Q_OVERFLOW) {
    watch.overflow = true;
    return;
  }
  if (mask & (IN_IGNORED | IN_DELETE_SELF | IN_MOVE_SELF)) {
    watch.dirty = true;
    return;
  }
  if (mask & WRITE_MASK) {
    watch.written = true;
    return;
  }
  const dir = watch.dirs.get(wd);
  if (!(mask & IN_OPEN) || dir === undefined) return;
  if (name === "") {
    if (mask & IN_ISDIR) watch.folders.add(dir === "" ? "." : dir);
    return;
  }
  const relative = dir === "" ? name : `${dir}/${name}`;
  (mask & IN_ISDIR ? watch.folders : watch.files).add(relative);
}
