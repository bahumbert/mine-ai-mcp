// Claims read from signs beside doors: stored with their sign, kept in memory for the bot that reads them.
import { z } from "zod";
import { sameOwner } from "../world/plots.js";
import type { SignClaim } from "../world/sign-claim.js";
import { observedWriteGuardOf } from "./observed-write.js";
import { dataVersionOp, listClaimsOp, readSignMemoryOp, recordSignAndClaimOp, type SignMemoryRows } from "./operations/places.js";
import { forgetSign, guardedSignWrite, signWriteArgs, signWriteCount, type SignObservation, type SignPosition } from "./sign-observations.js";
import type { SqlBotData } from "./sql-bot-data.js";

export interface StoredSign {
  readonly key: string;
  readonly dimension: string;
  readonly position: SignPosition;
  readonly block: string;
  readonly front: readonly string[];
  readonly back: readonly string[];
  readonly placedBy: string | null;
  readonly observedAt: string;
}

/** A claim as stored; whether it is the reading bot's own is `isOwnClaim`, never stored (a shared file serves two bots). */
export interface StoredClaim extends SignClaim {
  readonly dimension: string;
  readonly sign: SignPosition;
  readonly placedBy: string | null;
  readonly claimedAt: string;
  readonly checkedAt: string;
}

/** A stored claim with `own` set for the reading bot (`SignMemory.all`). */
export type OwnedClaim = StoredClaim & { readonly own: boolean };

/** Own for `botId`: the owner line names it (usernames are case-insensitive), or it placed the sign. */
export function isOwnClaim(claim: Pick<StoredClaim, "owner" | "placedBy">, botId: string): boolean {
  return sameOwner(claim.owner, botId) || claim.placedBy === botId;
}

const corner = (cell: { readonly x: number; readonly y: number; readonly z: number }) => ({ x: cell.x, y: cell.y, z: cell.z });

/**
 * Write a seen sign and its claim (or the claim's removal, `claim` null) in one transaction of the store
 * (`recordSignAndClaimOp`), so a crash leaves both or neither. The sign row is written as `observeSign` writes it. The
 * sign is checked on this call; the write is posted, and failures are logged, never thrown.
 */
export function recordSignAndClaim(data: SqlBotData, sign: SignObservation, claim: SignClaim | null, at: Date): void {
  guardedSignWrite(data, () => {
    const args = signWriteArgs(sign, null, at);
    // Plain data for the store: a claim's corners may be vectors.
    const stored = claim === null ? null : {
      owner: claim.owner, kind: claim.kind, pending: claim.pending,
      min: corner(claim.min), max: corner(claim.max), door: claim.door === null ? null : corner(claim.door),
    };
    return data.run(recordSignAndClaimOp, { ...args, claim: stored });
  });
}

const signRowSchema = z.object({
  sign_key: z.string(),
  dimension: z.string(),
  block_x: z.number().int(),
  block_y: z.number().int(),
  block_z: z.number().int(),
  block_name: z.string(),
  front_json: z.string(),
  back_json: z.string(),
  placed_by_bot_id: z.string().nullable(),
  observed_at: z.string(),
});
const signLines = z.array(z.string());

const claimRowSchema = z.object({
  dimension: z.string(),
  owner: z.string(),
  kind: z.enum(["structure", "area"]),
  pending: z.number().int(),
  min_x: z.number().int(), min_y: z.number().int(), min_z: z.number().int(),
  max_x: z.number().int(), max_y: z.number().int(), max_z: z.number().int(),
  door_x: z.number().int().nullable(), door_y: z.number().int().nullable(), door_z: z.number().int().nullable(),
  claimed_at: z.string(),
  checked_at: z.string(),
  block_x: z.number().int(), block_y: z.number().int(), block_z: z.number().int(),
  placed_by_bot_id: z.string().nullable(),
});

function parseSign(row: Record<string, unknown>): StoredSign {
  const parsed = signRowSchema.parse(row);
  return Object.freeze({
    key: parsed.sign_key,
    dimension: parsed.dimension,
    position: { x: parsed.block_x, y: parsed.block_y, z: parsed.block_z },
    block: parsed.block_name,
    front: signLines.parse(JSON.parse(parsed.front_json)),
    back: signLines.parse(JSON.parse(parsed.back_json)),
    placedBy: parsed.placed_by_bot_id,
    observedAt: parsed.observed_at,
  });
}

function parseClaim(row: Record<string, unknown>): StoredClaim {
  const parsed = claimRowSchema.parse(row);
  const door = parsed.door_x === null || parsed.door_y === null || parsed.door_z === null
    ? null : { x: parsed.door_x, y: parsed.door_y, z: parsed.door_z };
  return Object.freeze({
    owner: parsed.owner,
    kind: parsed.kind,
    pending: parsed.pending === 1,
    min: { x: parsed.min_x, y: parsed.min_y, z: parsed.min_z },
    max: { x: parsed.max_x, y: parsed.max_y, z: parsed.max_z },
    door,
    dimension: parsed.dimension,
    sign: { x: parsed.block_x, y: parsed.block_y, z: parsed.block_z },
    placedBy: parsed.placed_by_bot_id,
    claimedAt: parsed.claimed_at,
    checkedAt: parsed.checked_at,
  });
}

/** Every stored claim with its sign's cell and placer, in sign key order. */
export async function listClaims(data: SqlBotData): Promise<StoredClaim[]> {
  return (await data.run(listClaimsOp, undefined)).map(parseClaim);
}

const insideBox = (claim: StoredClaim, x: number, y: number, z: number) =>
  x >= claim.min.x && x <= claim.max.x && y >= claim.min.y && y <= claim.max.y && z >= claim.min.z && z <= claim.max.z;

/**
 * One bot's signs and claims, kept in memory: the watch compares every scan against them and keep-off asks about
 * claims for each target it weighs, far too often for a query. Reloaded after its own writes, and on `refresh()` when
 * the rows may have changed: another connection committed (hosts sharing one file, `--bot-data-scope shared`), or
 * another sign writer of this store did (read_signs, place_sign).
 *
 * The rows are read on the store (the event loop never waits on SQLite): a load is asked for, and the memory shows the
 * rows as they were until its answer comes. `settled()` waits for the loads asked so far.
 */
export class SignMemory {
  readonly #data: SqlBotData;
  readonly #botId: string;
  #signs: ReadonlyMap<string, StoredSign> = new Map();
  #claims: readonly StoredClaim[] = [];
  #others: readonly StoredClaim[] = [];
  /** `signWriteCount` when the last load was asked: this store's sign writes the rows hold. */
  #loadedWrites = NOT_LOADED;
  /** `PRAGMA data_version` of the rows loaded: it moves only when another connection commits. */
  #loadedDataVersion: number | null = null;
  /** The last load asked for. */
  #loads: Promise<void> = Promise.resolve();
  /** Nested `batch` calls running: their writes wait for one reload at the end. */
  #batchDepth = 0;
  #batchWrote = false;

  /** `botId`: the reading bot's username, which decides which claims are its own. The first load starts here: `settled()` waits for it. */
  constructor(data: SqlBotData, botId: string) {
    this.#data = data;
    this.#botId = botId;
    void this.#startLoad();
  }

  /** Resolves once every load asked for so far has answered (the first one, and the reload after each write). */
  async settled(): Promise<void> {
    let awaited: Promise<void>;
    do {
      awaited = this.#loads;
      await awaited;
    } while (awaited !== this.#loads);
  }

  /**
   * Reloads when the rows may have changed since the last load; true when it did. A failed check is logged with the
   * loads' failures and answers false: the rows stay as they were.
   */
  async refresh(): Promise<boolean> {
    await this.settled();
    let changed = signWriteCount(this.#data) !== this.#loadedWrites;
    if (!changed) {
      try {
        changed = (await this.#data.run(dataVersionOp, undefined)) !== this.#loadedDataVersion;
      } catch (error) {
        observedWriteGuardOf(this.#data, "sign-memory")(() => { throw error; });
        return false;
      }
    }
    if (!changed) return false;
    await this.#startLoad();
    return true;
  }

  /** Whether a load has ever answered: before it the memory is empty, which says nothing of the signs the store holds. */
  get loaded(): boolean {
    return this.#loadedDataVersion !== null;
  }

  sign(key: string): StoredSign | null {
    return this.#signs.get(key) ?? null;
  }

  /**
   * Remembered signs of `dimension` within `radius` blocks horizontally (as the loaded-block scan measures it),
   * nearest first, at most `limit`.
   */
  signsNear(dimension: string, position: SignPosition, radius: number, limit: number): readonly StoredSign[] {
    const near: { sign: StoredSign; distanceSquared: number }[] = [];
    for (const sign of this.#signs.values()) {
      if (sign.dimension !== dimension) continue;
      const dx = sign.position.x - position.x;
      const dy = sign.position.y - position.y;
      const dz = sign.position.z - position.z;
      const horizontal = dx * dx + dz * dz;
      if (horizontal > radius * radius) continue;
      near.push({ sign, distanceSquared: horizontal + dy * dy });
    }
    near.sort((left, right) => left.distanceSquared - right.distanceSquared || left.sign.key.localeCompare(right.sign.key));
    return near.slice(0, Math.max(0, limit)).map((entry) => entry.sign);
  }

  /** Every stored claim, own ones included (the monitor shows them). */
  claims(): readonly StoredClaim[] {
    return this.#claims;
  }

  /**
   * Every claim of `dimension`, the bot's own included, each with `own`: the owner line names this bot (`sameOwner`);
   * who placed the sign does not count (a builder does not own its customer's chests, spec D1).
   */
  all(dimension: string): readonly OwnedClaim[] {
    return this.#claims
      .filter((claim) => claim.dimension === dimension)
      .map((claim) => ({ ...claim, own: sameOwner(claim.owner, this.#botId) }));
  }

  /** Others' claims in `dimension`: the ones keep-off and the facts use. */
  others(dimension: string): readonly StoredClaim[] {
    return this.#others.filter((claim) => claim.dimension === dimension);
  }

  /** The others' claim whose box holds this cell, or null. */
  at(dimension: string, x: number, y: number, z: number): StoredClaim | null {
    return this.#others.find((claim) => claim.dimension === dimension && insideBox(claim, x, y, z)) ?? null;
  }

  record(sign: SignObservation, claim: SignClaim | null, at: Date): void {
    recordSignAndClaim(this.#data, sign, claim, at);
    this.#reloadAfterOwnWrite();
  }

  forget(dimension: string, position: SignPosition): void {
    forgetSign(this.#data, dimension, position);
    this.#reloadAfterOwnWrite();
  }

  /**
   * Run `writes` with one reload after them instead of one per `record`/`forget` (a scan writes up to its cap: each
   * reload reads every row, 16 writes over 230 rows took 25 ms, measured 2026-11-25). Inside, the memory still shows
   * the rows as they were before the batch; the reload runs even when `writes` throws.
   */
  batch<T>(writes: () => T): T {
    this.#batchDepth += 1;
    try {
      return writes();
    } finally {
      this.#batchDepth -= 1;
      if (this.#batchDepth === 0 && this.#batchWrote) {
        this.#batchWrote = false;
        this.#reloadAfterOwnWrite();
      }
    }
  }

  /** A peer's commit before ours is read in the same load. */
  #reloadAfterOwnWrite(): void {
    if (this.#batchDepth > 0) {
      this.#batchWrote = true;
      return;
    }
    void this.#startLoad();
  }

  /**
   * Asks the store for the rows; they replace the memory's when the answer comes. The store runs its calls in order, so
   * the answer holds every sign write posted before this call (the count is taken first), and the answers of two loads
   * come in the order they were asked: the memory ends on the later one. A failed load is logged once per message
   * (never thrown: it runs outside any action), the rows stay as they were, and the next `refresh()` asks again.
   */
  #startLoad(): Promise<void> {
    const asked = signWriteCount(this.#data);
    this.#loadedWrites = asked;
    const guard = observedWriteGuardOf(this.#data, "sign-memory");
    const load = this.#data.run(readSignMemoryOp, undefined).then(
      (rows) => {
        this.#apply(rows);
        guard(() => {});
      },
      (error: unknown) => {
        if (this.#loadedWrites === asked) this.#loadedWrites = NOT_LOADED;
        guard(() => { throw error; });
      },
    );
    this.#loads = load;
    return load;
  }

  #apply(rows: SignMemoryRows): void {
    this.#loadedDataVersion = rows.dataVersion;
    this.#signs = new Map(rows.signs.map(parseSign).map((sign) => [sign.key, sign]));
    this.#claims = Object.freeze(rows.claims.map(parseClaim));
    this.#others = Object.freeze(this.#claims.filter((claim) => !isOwnClaim(claim, this.#botId)));
  }
}

/** No load has answered for the writes counted: any count differs from it. */
const NOT_LOADED = -1;
