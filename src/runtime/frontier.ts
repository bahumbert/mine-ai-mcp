import type { Bot } from "mineflayer";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { Vec3 } from "vec3";
import { monotonicNow } from "../utils/monotonic-clock.js";
import { findLoadedBlockPositions } from "../world/loaded-block-scan.js";
import { SqlBotData } from "../bot-data/index.js";
import {
  chunkKey,
  chunkScannedAtOperation,
  frontierRecheckOperation,
  frontierStartOperation,
  recordChunkOperation,
} from "../bot-data/operations/frontier.js";
import { ExecutionScope } from "../execution/execution-scope.js";
import { sourcesOf } from "../world/block-drops.js";
import { CHUNK_WIDTH, chunkPosition, loadedColumns, ownColumnReady } from "../world/chunks.js";
import { stateObservation, type LoadedBlock } from "../navigation/index.js";
import { materialSkyMarks, type SkyMark, type WindowGround } from "../world/chunk-sky.js";
import { treePartTest } from "../world/target-situation.js";

export interface SessionFrontierStatus {
  observedChunks: number;
  pendingChunks: number;
  error: string | null;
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
  boundary(dimension: string, direction: { readonly x: number; readonly z: number }): Promise<number | null>;
  /**
   * How many recorded chunks of the bot's dimension hold this block. The scan leaves out the blocks found nearly
   * everywhere (stone, dirt, water...): none are recorded, so they count 0. `null` before the start has counted them.
   */
  chunksWithMaterial(material: string): number | null;
  onRecorded(listener: (chunk: FrontierChunk) => void): () => void;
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
  /** Already recorded: its materials, biomes and water are scanned again and replace the old ones. */
  rescan?: boolean;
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

const ROUTINE_MATERIALS = new Set([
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

/** Why the kept flags were not rechecked at attach: nothing retries it, so it is kept until close. */
const RECHECK_FAILED =
  "Frontier flags were not rechecked (a chunk flagged by an old bug clears when it is scanned again, and a restart tries the recheck again)";

/**
 * The queue behind a session frontier: chunks wait here, are scanned one at a time off the packet path, and the ones
 * that commit are told to the listeners. One recorder per session.
 */
class ChunkRecorder {
  observedChunks = 0;
  private storageError: string | null = null;
  /** Why the spawn ring was not read, or the kept flags not rechecked, at attach: kept until close. */
  private readonly attachErrors: string[] = [];
  private readonly pending = new Map<string, PendingChunk>();
  /** The chunks whose last scan time the store is being asked for: not asked again until its answer. */
  private readonly checks = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(chunk: FrontierChunk) => void>();
  /** Material counts of the recorded chunks, per dimension: the start's reply, then each write's change. */
  private readonly materials = new Map<string, Map<string, number>>();
  /** True once the start has answered: a count is `null` before that. After a failed start the counts hold only this session's writes. */
  private counted = false;
  private closed = false;
  private processing: Promise<void> | undefined;
  private readonly scanErrors = new Map<string, string>();
  private readonly bot: Bot;
  private readonly data: SqlBotData;
  private readonly sky: SkyReaders;
  private readonly start: Promise<void>;

  constructor(bot: Bot, data: SqlBotData) {
    this.bot = bot;
    this.data = data;
    this.sky = { observe: (stateId) => stateObservation(bot, stateId), isTreePart: treePartTest(bot) };
    this.start = this.begin(data, bot.game.dimension);
  }

  /** The session's start: the flag recheck, then the counts. Neither failure stops the session, and both are reported in health. */
  private async begin(data: SqlBotData, dimension: string): Promise<void> {
    try {
      await data.run(frontierRecheckOperation, { dimension });
    } catch (cause) {
      // The recheck is the first step of an attach: its failure is reported first, as it was before the store.
      this.attachErrors.unshift(`${RECHECK_FAILED}: ${message(cause)}`);
    }
    try {
      const reply = await data.run(frontierStartOperation, undefined);
      this.observedChunks = reply.observedChunks;
      for (const [counted, material, count] of reply.materialCounts) this.materialCounts(counted).set(material, count);
    } catch (cause) {
      // Nothing retries the start: the counts then hold only the chunks written since (a lower bound), and health says so.
      this.recordAttachError("Frontier material counts were not read at attach (crafting counts only the chunks recorded since, and a restart reads them again)", cause);
    }
    this.counted = true;
  }

  /**
   * Asks the store when the chunk was last scanned, then queues it when it is new, or recorded long enough ago to be
   * scanned again. A chunk pending, or whose answer is awaited, is not asked again.
   */
  remember(chunk: FrontierChunk, column: LoadedColumn | undefined): void {
    if (this.closed || !column) return;
    const key = chunkKey(chunk);
    if (this.pending.has(key) || this.checks.has(key)) return;
    const check: Promise<void> = this.data
      .run(chunkScannedAtOperation, { key })
      .then(
        (scannedAt) => {
          if (!this.closed) {
            if (scannedAt === null) this.queue({ ...chunk, firstObservedAt: new Date().toISOString(), column });
            else if (Date.now() - Date.parse(scannedAt) >= RESCAN_AFTER_MS) {
              this.queue({ ...chunk, firstObservedAt: new Date().toISOString(), column, rescan: true });
            }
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

  /** What failed at attach, and why: kept until close, since nothing retries it. */
  recordAttachError(what: string, cause: unknown): void {
    this.attachErrors.push(`${what}: ${message(cause)}`);
  }

  onRecorded(listener: (chunk: FrontierChunk) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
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
    return this.materials.get(this.bot.game.dimension)?.get(material) ?? 0;
  }

  status(): SessionFrontierStatus {
    return {
      observedChunks: this.observedChunks,
      pendingChunks: this.pending.size,
      error: this.storageError ?? (this.attachErrors.join("; ") || null) ?? this.scanErrors.values().next().value ?? null,
    };
  }

  close(): void {
    this.closed = true;
    this.pending.clear();
    this.listeners.clear();
  }

  private materialCounts(dimension: string): Map<string, number> {
    let counts = this.materials.get(dimension);
    if (counts === undefined) {
      counts = new Map();
      this.materials.set(dimension, counts);
    }
    return counts;
  }

  /** Keeps the counts in step with a write: a rescan takes its old materials off, and a written chunk adds its own. */
  private countWrite(dimension: string, materialsBefore: string[] | null, materials: readonly string[], inserted: boolean): void {
    const counts = this.materialCounts(dimension);
    // Never below none: after a failed start a rescan can take off a chunk this session never counted.
    for (const material of materialsBefore ?? []) counts.set(material, Math.max(0, (counts.get(material) ?? 0) - 1));
    if (inserted || materialsBefore !== null) {
      for (const material of materials) counts.set(material, (counts.get(material) ?? 0) + 1);
    }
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
      const [key, chunk] = this.pending.entries().next().value!;
      this.pending.delete(key);
      using execution = new ExecutionScope({ bot: this.bot.username, operation: "frontier", targetId: null });
      try {
        const scanned = execution.runSync(`scan:${key}`, () => scanChunk(this.bot, chunk, this.sky));
        const { inserted, materialsBefore } = await execution.run(`write:${key}`, () => this.data.run(recordChunkOperation, scanned));
        this.countWrite(chunk.dimension, materialsBefore, scanned.materials, inserted);
        if (inserted) {
          this.observedChunks += 1;
          this.notifyRecorded({ dimension: chunk.dimension, chunkX: chunk.chunkX, chunkZ: chunk.chunkZ });
        }
        this.scanErrors.delete(key);
      } catch (cause) {
        this.scanErrors.set(key, `Chunk ${key}: ${message(cause)}`);
      }
      await yieldToEventLoop();
    }
    this.processing = undefined;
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

/** The farthest recorded chunk of `dimension` along `direction`, or null when none is recorded. */
async function recordedBoundary(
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
export function attachSessionFrontier(bot: Bot, data: SqlBotData): SessionFrontier {
  const recorder = new ChunkRecorder(bot, data);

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
    chunksWithMaterial: (material) => recorder.chunksWithMaterial(material),
    boundary: (dimension, direction) => recordedBoundary(data, dimension, direction),
    onRecorded: (listener) => recorder.onRecorded(listener),
    close,
    [Symbol.dispose]: close,
  };
}

/** What one scan of a loaded chunk found: plain data, so it can be written later (`recordChunkOperation`) or sent elsewhere. */
export interface ScannedChunk extends FrontierChunk {
  readonly key: string;
  readonly firstObservedAt: string;
  /** Already recorded: its rows are replaced, and it is no new chunk. */
  readonly rescan: boolean;
  readonly materials: string[];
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
    firstObservedAt: chunk.firstObservedAt, rescan: chunk.rescan === true,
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
