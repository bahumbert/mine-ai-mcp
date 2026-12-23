/** The region provider of a runtime: its own regions plus the other bots', refreshed on a timer (ADR-012). */
import type { ProtectedRegion } from "../world/protected-regions.js";
import type { BotDataScope } from "./bot-data-identity.js";
import { PEER_REGION_REFRESH_MS, StorePeerRegions } from "./peer-regions.js";
import type { ProtectedRegionStore } from "./protected-regions.js";
import type { SqlBotData } from "./sql-bot-data.js";

const NO_REGIONS: readonly ProtectedRegion[] = Object.freeze([]);

const logToStderr = (line: string) => void process.stderr.write(`${line}\n`);

/** The other bots' regions as of now: read on the store, so awaited (`StorePeerRegions`); a test may answer at once. */
export interface PeerRegionSource {
  read(): Promise<readonly ProtectedRegion[]> | readonly ProtectedRegion[];
}

/**
 * The provider the runtime hands to the guards (ADR-012). Temporary storage has no other bot to share with, so it is
 * the store's own list with no timer. A persistent file is refreshed every `PEER_REGION_REFRESH_MS` (other hosts of a
 * shared file write into it); with the per-bot scope the sibling bot files of its world are read too, when the host
 * shares regions. Disposed with `resources`. Resolves once the peers were read a first time.
 *
 * `sharing` is the host's setting (`--share-regions`, off by default: a bot reads no other bot's data, ADR-035
 * point 6). This is the one place it is checked: off, no peer reader is made, so no sibling file is listed or opened and
 * every reader of the provider gets the bot's own regions only (no `peer` region of another file ever exists).
 */
export async function regionProviderFor(
  store: ProtectedRegionStore,
  botData: SqlBotData,
  scope: BotDataScope,
  resources: AsyncDisposableStack,
  sharing: boolean,
): Promise<() => readonly ProtectedRegion[]> {
  if (botData.location.kind !== "persistent") return () => store.list();
  const peers = sharing && scope.kind === "bot" ? new StorePeerRegions(botData, botData.location.file, logToStderr) : null;
  const shared = resources.use(shareRegions(store, peers, logToStderr));
  await shared.ready;
  return shared.provider;
}

export interface SharedRegions extends Disposable {
  /** The regions the guards read, per priced break: this bot's own, then the other bots'. */
  readonly provider: () => readonly ProtectedRegion[];
  /** Resolves once the peers were read a first time (at once with no peers); never rejects. */
  readonly ready: Promise<void>;
}

/**
 * The region provider of a bot whose regions other bots can share: its own store plus the other bots' regions
 * (`peers`, the sibling files of its world; null when there are none to read), refreshed on a real-time interval.
 * The provider returns one frozen array, rebuilt only when the own list or the peers' changed, so a caller may keep it
 * and compare by identity. The interval is `unref`'d and cleared on dispose; a failed refresh is logged, never thrown
 * (it runs outside any action). Both refreshes are awaited store reads: one still running at the next tick is not
 * started again.
 */
export function shareRegions(
  store: ProtectedRegionStore,
  peers: PeerRegionSource | null,
  log: (line: string) => void,
  intervalMs: number = PEER_REGION_REFRESH_MS,
): SharedRegions {
  let peerRegions = NO_REGIONS;
  let ownSeen: readonly ProtectedRegion[] | null = null;
  let peersSeen: readonly ProtectedRegion[] | null = null;
  let merged: readonly ProtectedRegion[] = NO_REGIONS;
  let disposed = false;

  const provider = () => {
    const own = store.list();
    if (own !== ownSeen || peerRegions !== peersSeen) {
      ownSeen = own;
      peersSeen = peerRegions;
      merged = peerRegions.length === 0 ? own : Object.freeze([...own, ...peerRegions]);
    }
    return merged;
  };

  // Each part alone: one failing must not stop the other (a busy own file must not freeze the peers' regions).
  const refreshing: readonly { readonly what: string; readonly refresh: () => Promise<unknown>; running: boolean }[] = [
    { what: "its own file", refresh: () => store.refresh(), running: false },
    { what: "the other bots' files", refresh: async () => void (peerRegions = (await peers?.read()) ?? NO_REGIONS), running: false },
  ];
  const refreshEach = () =>
    Promise.all(refreshing.map(async (part) => {
      if (part.running) return;
      part.running = true;
      try {
        await part.refresh();
      } catch (error) {
        // A store closed at shutdown is no news.
        if (!disposed) log(`[minecraft-peer-regions] refreshing ${part.what} failed, its regions stay as they were: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        part.running = false;
      }
    }));
  const ready = peers === null ? Promise.resolve() : refreshEach().then(() => {});
  const timer = setInterval(() => void refreshEach(), intervalMs);
  timer.unref();

  return {
    provider,
    ready,
    [Symbol.dispose]: () => {
      disposed = true;
      clearInterval(timer);
    },
  };
}
