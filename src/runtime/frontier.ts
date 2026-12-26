import type { Bot } from "mineflayer";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { Vec3 } from "vec3";
import { monotonicNow } from "../utils/monotonic-clock.js";
import { sleepMs } from "../utils/wall-timers.js";
import { findLoadedBlockPositions } from "../world/loaded-block-scan.js";
import { SqlBotData, worldWriteRetryDelayMs } from "../bot-data/index.js";
import { chunkKey, chunkScannedAtOperation, type ChunkStateReply } from "../bot-data/operations/frontier.js";
import { FrontierCounts, onceMoreIfLost } from "./frontier-counts.js";
import { ExecutionScope } from "../execution/execution-scope.js";
import { sourcesOf } from "../world/block-drops.js";
import { CHUNK_WIDTH, chunkPosition, loadedColumns, ownColumnReady } from "../world/chunks.js";
import { startLegacyFrontierImport, type LegacyFrontierImport } from "./legacy-frontier-import.js";
import { stateObservation, type LoadedBlock } from "../navigation/index.js";
import { materialSkyMarks, type SkyMark, type WindowGround } from "../world/chunk-sky.js";
import { treePartTest } from "../world/target-situation.js";

export interface SessionFrontierStatus {
  observedChunks: number;
  pendingChunks: number;
  /** What failed in recording (the spawn ring, the scans, the writes). A failed start count is `countError`. */
  error: string | null;
  /**
   * Why the start did not read the material counts: they then hold only the chunks recorded since. Health reports it;
   * exploration is not refused for it, since the recording itself works.
   */
  countError: string | null;
  /** Chunks of the old per-bot frontier not yet moved into the world file (0 when none): the map lacks them until then. */
  legacyLeft: number;
  /**
   * Why the move of the old frontier stopped (the next start resumes it), or null. Not part of `error`: exploring stops
   * on any `error`, and the chunks it records do not depend on the old ones.
   */
  legacyImportError: string | null;
}

export interface FrontierChunk {
  readonly dimension: string;
  readonly chunkX: number;
  readonly chunkZ: number;
}

export interface SessionFrontier extends Disposable {
  status(): SessionFrontierStatus;
  /** Resolves once the session's start has read the store (also when it failed, which `status` then reports). */
  started(): Promise<void>;
  idle(): Promise<void>;
  /** Settles when the move of the old per-bot frontier into the world file ended and the counts were read again after it. */
  whenLegacyImported(): Promise<void>;
  boundary(dimension: string, direction: { readonly x: number; readonly z: number }): Promise<number | null>;
  /**
   * How many recorded chunks of the bot's dimension hold this block. The scan leaves out the blocks found nearly
   * everywhere (stone, dirt, water...): none are recorded, so they count 0. `null` before the start has counted them.
   */
  chunksWithMaterial(material: string): number | null;
  onRecorded(listener: (chunk: FrontierChunk) => void): () => void;
  /** Tells `listener` each chunk seen before this call and not yet written, as it is written; never a later one. */
  onPendingRecorded(listener: (chunk: FrontierChunk) => void): void;
  close(): void;
}

interface PaletteContainer {
  palette?: number[];
  value?: number;
  get(index: number): number;
}

interface LoadedColumn {
  sections: Array<{ data: PaletteContainer }>;
  biomes: Array<{ data: PaletteContainer }>;
}

interface PendingChunk extends FrontierChunk {
  firstObservedAt: string;
  column: LoadedColumn;
  /** The monotonic time before which a busy world write is not tried again; 0 for a chunk not yet tried. */
  retryAt: number;
  busyTries: number;
  /** What one scan of the column found: kept across the retries of a busy world write. */
  scan?: ScannedChunk;
}

/** A world write another connection holds is tried again at most this many times, then the chunk reports an error. */
const WORLD_WRITE_TRIES = 20;

/** Clocks and waits of the recorder; tests give their own so a retry wait costs no real time. */
export interface FrontierTiming {
  /** Monotonic milliseconds: deadlines and retry times. */
  readonly now?: () => number;
  readonly random?: () => number;
  /** Waits `ms` and rejects when the signal aborts (the session closed). */
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * A recorded chunk loaded again after this long is scanned again: the world changes (trees cut, houses built), and a
 * material list kept from the first sight sent bots to logs long gone (live 2026-10-04).
 */
export const RESCAN_AFTER_MS = 10 * 60_000;

type SurfaceKind = "air" | "water" | "other";

/** How a recorder reads a palette state for the sky marks: its observation and whether its block is a tree part. */
interface SkyReaders {
  readonly observe: (stateId: number) => LoadedBlock;
  readonly isTreePart: (block: LoadedBlock) => boolean;
}

const SECTION_HEIGHT = 16;
const CHUNK_SURFACE_CELLS = CHUNK_WIDTH * CHUNK_WIDTH;
const AIR_BLOCKS = new Set(["air", "cave_air", "void_air"]);
const SURFACE_WATER_BLOCKS = new Set(["water", "bubble_column"]);

export const ROUTINE_MATERIALS = new Set([
  "air",
  "cave_air",
  "void_air",
  "stone",
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "deepslate",
  "cobbled_deepslate",
  "dirt",
  "grass_block",
  "bedrock",
  "water",
  "cobblestone",
  "coal_ore",
  "deepslate_coal_ore",
  "iron_ore",
  "deepslate_iron_ore",
  "gravel",
  "copper_ore",
  "deepslate_copper_ore",
  "gold_ore",
  "deepslate_gold_ore",
  "redstone_ore",
  "deepslate_redstone_ore",
  "lapis_ore",
  "deepslate_lapis_ore",
  "deepslate_diamond_ore",
]);

/** How far around the bot (3D, from the floored feet) a loaded block counts as seen for the crafting planner; the scan reaches this far horizontally through the whole column, so `nearest` can be farther (spec 2026-11-28-craft-source-by-distance D1). */
export const SEEN_RADIUS = 32;
/** Loaded blocks of one kind counted at most: enough to tell near from none, cheap to ask. */
export const SEEN_CAP = 64;
/** The answers of {@link seenInWorld} are kept this long, and until the bot moves {@link SEEN_MOVED} blocks. */
export const SEEN_TTL_MS = 20_000;
export const SEEN_MOVED = 8;

export interface SeenSource {
  readonly count: number;
  readonly nearest: number | null;
}

/**
 * How much of an item the explored world has, for the crafting planner's ties: over the blocks it is gathered from,
 * the most of the loaded blocks of that kind within {@link SEEN_RADIUS} of the bot (up to {@link SEEN_CAP}) or the
 * recorded chunks that hold it (the frontier leaves out stone, deepslate and the like, so those count by what is
 * near). Run 10: a stone pickaxe planned cobbled_deepslate at the surface, Mira dug toward it for 18 minutes, with
 * stone underfoot. The count uses 3D distance from floored feet. Answers read while the bot's own column has no blocks
 * are not cached (r51: 37 plans in the 9-11 seconds after respawn named cobbled_deepslate). Each block kind is otherwise scanned once per {@link SEEN_TTL_MS}.
 */
export function seenInWorld(
  bot: Bot,
  frontier: Pick<SessionFrontier, "chunksWithMaterial">,
  now: () => number = monotonicNow,
): (item: string) => SeenSource {
  let byBlock = new Map<string, SeenSource>();
  let askedAt = Number.NEGATIVE_INFINITY;
  let askedFrom: Vec3 | null = null;
  let askedDimension: string | null = null;
  // The planner asks for every wood kind of every recipe, and the brain asks again within seconds: the answers are
  // kept while the bot stays about where it was (run 12: 70 of 86 runtime stalls were this scan, 0.4-0.5 s a call).
  const refresh = (): Vec3 | null => {
    const position = bot.entity?.position ?? null;
    const moved = position !== null && askedFrom !== null && position.distanceTo(askedFrom) > SEEN_MOVED;
    if (moved || bot.game.dimension !== askedDimension || now() - askedAt > SEEN_TTL_MS) {
      byBlock = new Map();
      askedAt = now();
      askedFrom = position?.clone() ?? null;
      askedDimension = bot.game.dimension;
    }
    return position;
  };
  const blockSeen = (block: string, position: Vec3 | null): SeenSource => {
    let seen = byBlock.get(block);
    if (seen === undefined) {
      const definition = bot.registry.blocksByName[block];
      let near = 0;
      let nearest: number | null = null;
      if (definition !== undefined && position !== null) {
        const stateIds = new Set<number>();
        for (let stateId = definition.minStateId!; stateId <= definition.maxStateId!; stateId += 1) stateIds.add(stateId);
        const positions = findLoadedBlockPositions(bot, { center: position, radius: SEEN_RADIUS, stateIds, limit: SEEN_CAP });
        const feet = position.floored();
        near = positions.filter((cell) => cell.distanceTo(feet) <= SEEN_RADIUS).length;
        if (positions[0]) nearest = positions[0].distanceTo(feet);
      }
      const ready = ownColumnReady(bot);
      // A count the session has not read yet is 0 for this answer only: it is not kept (as an unready column is not).
      const chunks = frontier.chunksWithMaterial(block);
      seen = { count: Math.max(near, chunks ?? 0), nearest };
      if (ready && chunks !== null) byBlock.set(block, seen);
    }
    return seen;
  };
  return (item) => {
    const position = refresh();
    const sources = sourcesOf(item, bot.version).map(({ block }) => blockSeen(block, position));
    const distances = sources.flatMap(({ nearest }) => nearest === null ? [] : [nearest]);
    return { count: Math.max(0, ...sources.map(({ count }) => count)), nearest: distances.length ? Math.min(...distances) : null };
  };
}

/**
 * The queue behind a session frontier: chunks wait here, are scanned one at a time off the packet path, and the ones
 * that commit are told to the listeners. One recorder per session.
 */
class ChunkRecorder {
  private readonly counts: FrontierCounts;
  private storageError: string | null = null;
  /** Why the start did not read the material counts: kept until close, since nothing retries it. */
  private countError: string | null = null;
  /** Why the spawn ring was not read at attach: kept until close. */
  private readonly attachErrors: string[] = [];
  private readonly pending = new Map<string, PendingChunk>();
  /** The chunks whose last scan time the store is being asked for: not asked again until its answer. */
  private readonly checks = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(chunk: FrontierChunk) => void>();
  /** True once the start has answered: a count is `null` before that. After a failed start the counts hold only this session's writes. */
  private counted = false;
  private closed = false;
  private processing: Promise<void> | undefined;
  /** The chunk being scanned and written: it is in neither `checks` nor `pending`. */
  private writing: string | undefined;
  private readonly scanErrors = new Map<string, string>();
  private readonly bot: Bot;
  private readonly data: SqlBotData;
  private readonly sky: SkyReaders;
  private readonly start: Promise<void>;
  private readonly abort = new AbortController();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly wait: (ms: number, signal: AbortSignal) => Promise<void>;

  constructor(bot: Bot, data: SqlBotData, private readonly legacyImport: LegacyFrontierImport, timing: FrontierTiming) {
    this.bot = bot;
    this.data = data;
    this.now = timing.now ?? monotonicNow;
    this.random = timing.random ?? Math.random;
    this.wait = timing.wait ?? sleepMs;
    this.counts = new FrontierCounts(data);
    this.sky = { observe: (stateId) => stateObservation(bot, stateId), isTreePart: treePartTest(bot) };
    this.start = this.begin();
  }

  /**
   * The session's start: the counts. A failure does not stop the session, and is reported in health. (No flag is
   * rechecked any more: `is_frontier` is computed at each read from this bot's sightings, frontier-views.sql.)
   */
  private async begin(): Promise<void> {
    try {
      await this.counts.read();
    } catch (cause) {
      // Nothing retries the start: the counts then hold only the chunks written since (a lower bound), and health says so.
      this.countError = `Frontier material counts were not read at attach (crafting counts only the chunks recorded since, and a restart reads them again): ${message(cause)}`;
    }
    this.counted = true;
  }

  /**
   * Asks the store about the chunk, then queues it when the world has no scan of it, or one older than
   * {@link RESCAN_AFTER_MS} (by any bot of the world), or when this bot has no sighting of it. A chunk pending, or whose
   * answer is awaited, is not asked again. The scan and the writes run off the packet path.
   */
  remember(chunk: FrontierChunk, column: LoadedColumn | undefined): void {
    if (this.closed || !column) return;
    const key = chunkKey(chunk);
    if (this.pending.has(key) || this.checks.has(key)) return;
    const check: Promise<void> = this.chunkState(key)
      .then(
        (state) => {
          if (!this.closed && (worldScanIsStale(state) || !state.seen)) {
            this.queue({ ...chunk, firstObservedAt: new Date().toISOString(), column, retryAt: 0, busyTries: 0 });
          }
          this.storageError = null;
        },
        (cause) => {
          this.storageError = message(cause);
        },
      )
      .finally(() => this.checks.delete(key));
    this.checks.set(key, check);
  }

  /** The world's scan time of the chunk and this bot's sighting of it, read on the store. */
  private chunkState(key: string): Promise<ChunkStateReply> {
    return onceMoreIfLost(() => this.data.run(chunkScannedAtOperation, { key, botId: this.bot.username }));
  }

  /**
   * Reads the counts from the store again: the legacy import added to this bot's map after the start counted. A failure
   * leaves the counts as they were (they hold what this session counted) and is reported as the start's would be; a failed start keeps its own reason.
   */
  recount(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return this.start
      .then(() => this.counts.read())
      .catch((cause: unknown) => {
        this.countError ??= `Frontier material counts were not read again after the legacy import (a restart reads them again): ${message(cause)}`;
      });
  }

  /** What failed at attach, and why: kept until close, since nothing retries it. */
  recordAttachError(what: string, cause: unknown): void {
    this.attachErrors.push(`${what}: ${message(cause)}`);
  }

  onRecorded(listener: (chunk: FrontierChunk) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onPendingRecorded(listener: (chunk: FrontierChunk) => void): void {
    const seen = new Set([...this.checks.keys(), ...this.pending.keys(), this.writing]);
    const remove = this.onRecorded((chunk) => {
      if (seen.has(chunkKey(chunk))) listener(chunk);
    });
    void this.idle().then(remove, remove);
  }

  started(): Promise<void> {
    return this.start;
  }

  /** Resolves once the start, the checks in flight and the queued writes are all done. */
  async idle(): Promise<void> {
    await this.start;
    while (this.processing !== undefined || this.checks.size > 0) {
      await Promise.all([this.processing, ...this.checks.values()]);
    }
  }

  /** The recorded chunks of the bot's dimension that hold `material`; `null` until the start has counted them. */
  chunksWithMaterial(material: string): number | null {
    if (!this.counted) return null;
    return this.counts.of(this.bot.game.dimension, material);
  }

  status(): SessionFrontierStatus {
    return {
      observedChunks: this.counts.observedChunks,
      pendingChunks: this.pending.size,
      error: this.storageError ?? (this.attachErrors.join("; ") || null) ?? this.scanErrors.values().next().value ?? null,
      countError: this.countError,
      legacyLeft: this.legacyImport.left(),
      legacyImportError: this.legacyImport.error(),
    };
  }

  close(): void {
    this.closed = true;
    this.abort.abort();
    this.legacyImport.stop();
    this.pending.clear();
    this.listeners.clear();
  }

  private queue(chunk: PendingChunk): void {
    const key = chunkKey(chunk);
    if (!this.pending.has(key)) this.pending.set(key, chunk);
    this.processing ??= this.processPending();
  }

  private async processPending(): Promise<void> {
    // The counts come first: a write's change is counted on top of them.
    await this.start;
    await yieldToEventLoop();
    while (!this.closed && this.pending.size > 0) {
      const due = this.nextDue();
      if (due === null) {
        await this.waitForEarliestRetry();
        continue;
      }
      await this.processOne(...due);
      await yieldToEventLoop();
    }
    this.processing = undefined;
  }

  /**
   * Records one due chunk: done (told to the listeners when it is a new sighting), back in the queue when the world
   * file was busy, or an error. While it is written the chunk is in neither `checks` nor `pending` (`writing`).
   */
  private async processOne(key: string, chunk: PendingChunk): Promise<void> {
    this.pending.delete(key);
    this.writing = key;
    using execution = new ExecutionScope({ bot: this.bot.username, operation: "frontier", targetId: null });
    try {
      const outcome = await this.record(execution, key, chunk);
      if (outcome === "busy") {
        this.retryLater(key, chunk);
      } else {
        this.scanErrors.delete(key);
        if (outcome === "new sighting") {
          this.notifyRecorded({ dimension: chunk.dimension, chunkX: chunk.chunkX, chunkZ: chunk.chunkZ });
        }
      }
    } catch (cause) {
      this.scanErrors.set(key, `Chunk ${key}: ${message(cause)}`);
    }
    this.writing = undefined;
  }

  /**
   * Scans the chunk into the world file unless another bot's scan is fresh (it may have landed while this waited), then
   * records this bot's sighting. Only a sighting this bot did not have is a new chunk (a rescan is not). The scan is
   * the CPU part, on this thread; the reads and the writes are store calls.
   */
  private async record(execution: ExecutionScope, key: string, chunk: PendingChunk): Promise<"busy" | "new sighting" | "known"> {
    const state = await execution.run(`check:${key}`, () => this.chunkState(key));
    if (this.closed) return "known";
    if (worldScanIsStale(state)) chunk.scan ??= execution.runSync(`scan:${key}`, () => scanChunk(this.bot, chunk, this.sky));
    const scan = worldScanIsStale(state) ? chunk.scan! : null;
    const sighting = {
      botId: this.bot.username, key, dimension: chunk.dimension, chunkX: chunk.chunkX, chunkZ: chunk.chunkZ,
      firstSeenAt: chunk.firstObservedAt,
    };
    return execution.run(`write:${key}`, () => this.counts.record(sighting, scan, state.seen));
  }

  /** The first queued chunk whose retry time has come, or null when every one is waiting out a busy world write. */
  private nextDue(): [string, PendingChunk] | null {
    const now = this.now();
    for (const entry of this.pending) if (entry[1].retryAt <= now) return entry;
    return null;
  }

  private async waitForEarliestRetry(): Promise<void> {
    const earliest = Math.min(...Array.from(this.pending.values(), (chunk) => chunk.retryAt));
    // Closing aborts the wait: the loop then ends on `closed`.
    await this.wait(Math.max(0, earliest - this.now()), this.abort.signal).catch(() => {});
  }

  /**
   * A world write another connection held: the chunk goes back with a retry time, or reports the error after the last
   * try. The wait is this thread's timer: the store's thread never waits on the world file.
   */
  private retryLater(key: string, chunk: PendingChunk): void {
    chunk.busyTries += 1;
    if (chunk.busyTries >= WORLD_WRITE_TRIES) {
      this.scanErrors.set(key, `Chunk ${key}: world data busy for ${WORLD_WRITE_TRIES} tries`);
      return;
    }
    chunk.retryAt = this.now() + worldWriteRetryDelayMs(this.random);
    // The same chunk loaded again while this one was written is already asked for or queued: that one stands.
    if (!this.closed && !this.pending.has(key)) this.pending.set(key, chunk);
  }

  /**
   * The transaction has committed. Consumers can therefore treat this notification as persisted evidence from this
   * bot, rather than a chunk-load packet or a write made by another process.
   */
  private notifyRecorded(recorded: FrontierChunk): void {
    for (const listener of this.listeners) {
      try {
        listener(recorded);
      } catch {
        // A consumer cannot turn an already committed chunk into a scan
        // failure or prevent the remaining consumers from seeing it.
      }
    }
  }
}

/** True when the world file has no scan of the chunk, or one old enough to scan again. */
function worldScanIsStale(state: ChunkStateReply): boolean {
  return state.scannedAt === null || Date.now() - Date.parse(state.scannedAt) >= RESCAN_AFTER_MS;
}

/** The farthest recorded chunk of `dimension` along `direction`, or null when none is recorded. */
export async function recordedBoundary(
  data: SqlBotData,
  dimension: string,
  direction: { readonly x: number; readonly z: number },
): Promise<number | null> {
  const row = (
    await data.query(
      `
    SELECT MAX(chunk_x * ? + chunk_z * ?) AS boundary
    FROM frontier_chunks
    WHERE dimension = ?
  `,
      direction.x,
      direction.z,
      dimension,
    )
  )[0];
  return row?.boundary === null || row?.boundary === undefined ? null : Number(row.boundary);
}

/**
 * Records loaded chunks, useful material sets, and counted biome samples.
 * Work is queued so packet delivery never performs a scan.
 */
export function attachSessionFrontier(bot: Bot, data: SqlBotData, timing: FrontierTiming = {}): SessionFrontier {
  // A bot file that still holds the frontier of the old per-bot shape moves it into the world file in the background.
  const legacyImport = startLegacyFrontierImport(data, bot.username);
  let recorder: ChunkRecorder;
  try {
    recorder = new ChunkRecorder(bot, data, legacyImport, timing);
  } catch (error) {
    legacyImport.stop(); // nobody owns the import yet: a failed attach must not leave it running
    throw error;
  }
  // The import added to this bot's map after the start counted: the counts are read again.
  const legacyImported = legacyImport.done.then(() => recorder.recount());

  const loaded = (corner: Vec3) => {
    const { chunkX, chunkZ } = chunkPosition(corner);
    recorder.remember(
      {
        dimension: bot.game.dimension,
        chunkX,
        chunkZ,
      },
      bot.world.getColumn(chunkX, chunkZ) as unknown as LoadedColumn | undefined,
    );
  };
  bot.on("chunkColumnLoad", loaded);

  // The bot is already spawned when the session is built, so its spawn ring may
  // have arrived before this listener existed.
  try {
    for (const { chunkX, chunkZ, column } of loadedColumns<LoadedColumn>(bot.world)) {
      recorder.remember({ dimension: bot.game.dimension, chunkX, chunkZ }, column);
    }
  } catch (cause) {
    // A column list Prismarine changed under us (a coordinate that is no integer) must not stop the session from
    // starting: no spawn-ring chunk is recorded, health says why, and the chunk-load events go on.
    recorder.recordAttachError("Spawn-ring chunks are not recorded", cause);
  }

  const close = (): void => {
    recorder.close();
    bot.off("chunkColumnLoad", loaded);
  };

  return {
    status: () => recorder.status(),
    started: () => recorder.started(),
    idle: () => recorder.idle(),
    whenLegacyImported: () => legacyImported,
    chunksWithMaterial: (material) => recorder.chunksWithMaterial(material),
    boundary: (dimension, direction) => recordedBoundary(data, dimension, direction),
    onRecorded: (listener) => recorder.onRecorded(listener),
    onPendingRecorded: (listener) => recorder.onPendingRecorded(listener),
    close,
    [Symbol.dispose]: close,
  };
}

/**
 * What one scan of a loaded chunk found: plain data, so it can be written later (`recordWorldScanOperation`), kept across
 * the retries of a busy world write, or sent elsewhere.
 */
export interface ScannedChunk extends FrontierChunk {
  readonly key: string;
  readonly firstObservedAt: string;
  readonly materials: string[];
  /** Each material's sky mark (`open`, `under_water` or `roofed`), by material name. */
  readonly skyMarks: Array<[string, SkyMark]>;
  readonly biomes: Array<readonly [name: string, count: number]>;
  readonly ground: WindowGround | null;
  readonly surfaceWaterFraction: number;
  readonly scannedAt: string;
}

/** The CPU part of a chunk's record: reads the loaded column, writes nothing. */
function scanChunk(bot: Bot, chunk: PendingChunk, readers: SkyReaders): ScannedChunk {
  const blockNameFor = (stateId: number) => bot.registry.blocksByStateId[stateId]?.name;
  const materials = namesFromPalettes(chunk.column.sections, 4096, blockNameFor, ROUTINE_MATERIALS);
  // The game plugin supplies the world's floor; Mineflayer's type omits it (as target-ground.ts reads it).
  const worldFloor = (bot.game as typeof bot.game & { minY: number }).minY;
  const sky = materialSkyMarks(chunk.column.sections, blockNameFor, readers.observe, readers.isTreePart, materials, worldFloor);
  return {
    key: chunkKey(chunk), dimension: chunk.dimension, chunkX: chunk.chunkX, chunkZ: chunk.chunkZ,
    firstObservedAt: chunk.firstObservedAt,
    materials, skyMarks: [...sky.marks], ground: sky.ground,
    biomes: countNamesFromPalettes(chunk.column.biomes, 64, (biomeId) => bot.registry.biomes[biomeId]?.name),
    surfaceWaterFraction: measureSurfaceWaterFraction(chunk.column.sections, blockNameFor),
    scannedAt: new Date().toISOString(),
  };
}

function measureSurfaceWaterFraction(
  sections: Array<{ data: PaletteContainer }>,
  nameFor: (stateId: number) => string | undefined,
): number {
  const resolved = new Uint8Array(CHUNK_SURFACE_CELLS);
  const kinds = new Map<number, SurfaceKind>();
  let unresolvedCells = CHUNK_SURFACE_CELLS;
  let waterCells = 0;

  const kindFor = (stateId: number): SurfaceKind => {
    const known = kinds.get(stateId);
    if (known !== undefined) return known;
    const name = nameFor(stateId);
    let kind: SurfaceKind = "other";
    if (name !== undefined && AIR_BLOCKS.has(name)) kind = "air";
    else if (name !== undefined && SURFACE_WATER_BLOCKS.has(name)) kind = "water";
    kinds.set(stateId, kind);
    return kind;
  };

  for (let sectionIndex = sections.length - 1; sectionIndex >= 0 && unresolvedCells > 0; sectionIndex -= 1) {
    const { data } = sections[sectionIndex]!;
    if (typeof data.value === "number") {
      const kind = kindFor(data.value);
      if (kind === "air") continue;
      if (kind === "water") waterCells += unresolvedCells;
      break;
    }
    if (data.palette?.every((stateId) => kindFor(stateId) === "air")) continue;

    for (let y = SECTION_HEIGHT - 1; y >= 0 && unresolvedCells > 0; y -= 1) {
      for (let horizontalIndex = 0; horizontalIndex < CHUNK_SURFACE_CELLS; horizontalIndex += 1) {
        if (resolved[horizontalIndex]) continue;
        const kind = kindFor(data.get((y << 8) | horizontalIndex));
        if (kind === "air") continue;
        resolved[horizontalIndex] = 1;
        unresolvedCells -= 1;
        if (kind === "water") waterCells += 1;
      }
    }
  }

  return waterCells / CHUNK_SURFACE_CELLS;
}

function namesFromPalettes(
  sections: Array<{ data: PaletteContainer }>,
  capacity: number,
  nameFor: (id: number) => string | undefined,
  excluded: ReadonlySet<string> = new Set(),
): string[] {
  const ids = new Set<number>();
  for (const { data } of sections) {
    if (typeof data.value === "number") {
      ids.add(data.value);
    } else if (data.palette) {
      for (const id of data.palette) ids.add(id);
    } else {
      for (let index = 0; index < capacity; index += 1) ids.add(data.get(index));
    }
  }
  const names = new Set<string>();
  for (const id of ids) {
    const name = nameFor(id);
    if (name !== undefined && !excluded.has(name)) names.add(name);
  }
  return [...names].sort();
}

function countNamesFromPalettes(
  sections: Array<{ data: PaletteContainer }>,
  capacity: number,
  nameFor: (id: number) => string | undefined,
): Array<readonly [name: string, count: number]> {
  const counts = new Map<string, number>();
  for (const { data } of sections) {
    if (typeof data.value === "number") {
      const name = nameFor(data.value);
      if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + capacity);
      continue;
    }

    for (let index = 0; index < capacity; index += 1) {
      const name = nameFor(data.get(index));
      if (name !== undefined) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
  }
  return [...counts].sort(([left], [right]) => left.localeCompare(right));
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
