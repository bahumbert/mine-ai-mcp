/**
 * Per-column revisions for readers that memoize loaded world cells.
 *
 * A revision is kept only for the loaded chunks a reader asked about, and dropped at that chunk's unload or at a
 * respawn. A serial is never used twice, so a memo made before an unload never looks valid after the chunk loads
 * again. Not seen: a chunk sent again without an unload (as before this change; whether the server ever does is unverified).
 */
import type { Bot } from "mineflayer";

type Revision = (x: number, z: number) => string;
interface Watch { readonly revision: Revision; readonly held: () => number }
interface ChunkEntry { readonly serial: number; readonly columns: Map<string, number> }
interface ColumnWorld {
  getColumn(x: number, z: number): unknown | undefined;
}

const watchers = new WeakMap<Bot, Watch>();
const key = (x: number, z: number) => `${x},${z}`;

/** Share one bot-lifetime listener set across all readers of its columns. */
export function columnRevision(bot: Bot): Revision {
  return watch(bot).revision;
}

/** The entries the revisions of a bot hold now: a test or a later run reads it to see the memory stays small. */
export function columnRevisionsHeld(bot: Bot): number {
  return watch(bot).held();
}

/** The bot's one watcher: installs its three listeners on first use. */
function watch(bot: Bot): Watch {
  const existing = watchers.get(bot);
  if (existing) return existing;
  const chunks = new Map<string, ChunkEntry>();
  let serial = 0;
  let forgotten = 0;
  bot.on("blockUpdate", (before, after) => {
    const position = (after ?? before)?.position;
    if (!position) return;
    const entry = chunks.get(key(position.x >> 4, position.z >> 4));
    if (!entry) return;
    const column = key(position.x, position.z);
    entry.columns.set(column, (entry.columns.get(column) ?? 0) + 1);
  });
  bot._client.on("unload_chunk", ({ chunkX, chunkZ }: { chunkX: number; chunkZ: number }) => {
    forgotten++;
    chunks.delete(key(chunkX, chunkZ));
  });
  bot.on("respawn", () => { forgotten++; chunks.clear(); });
  const revision = (x: number, z: number): string => {
    let entry = chunks.get(key(x >> 4, z >> 4));
    if (!entry) {
      const column = (bot.world as unknown as ColumnWorld).getColumn(x >> 4, z >> 4);
      if (!column) return `unloaded/${forgotten}`;
      entry = { serial: ++serial, columns: new Map() };
      chunks.set(key(x >> 4, z >> 4), entry);
    }
    return `${entry.serial}/${entry.columns.get(key(x, z)) ?? 0}`;
  };
  const held = () => {
    let total = chunks.size;
    for (const entry of chunks.values()) total += entry.columns.size;
    return total;
  };
  const watcher: Watch = { revision, held };
  watchers.set(bot, watcher);
  return watcher;
}
