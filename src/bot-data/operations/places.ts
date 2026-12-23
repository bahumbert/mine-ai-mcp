// Bot-data operations for the places group: live bot status, observed signs and containers, and stronghold throws.
// Registered by ./index.ts. Each body runs on the store's connection; its args are structured-clone data.
import type { DatabaseSync } from "node:sqlite";
import { defineBotDataOperation, rows } from "../bot-data-operations.js";
import type { BotStatusSnapshot } from "../bot-status.js";
import type { ContainerObservation } from "../container-observations.js";
import type { SqlBotDataRow } from "../sql-bot-data.js";
import type { SignObservation } from "../sign-observations.js";

export interface PlainPosition {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface SignWriteArgs {
  readonly key: string;
  readonly sign: SignObservation;
  readonly frontJson: string;
  readonly backJson: string;
  readonly placer: string | null;
  readonly observedAt: string;
}

export interface PlacedContainerArgs {
  readonly key: string;
  readonly location: PlainPosition & { readonly dimension: string };
  readonly blockName: string;
  readonly botId: string;
  readonly placedAt: string;
}

export interface ThrowReadArgs {
  readonly botId: string;
  readonly dimension: string;
  readonly searchId: string;
}

export const updateBotStatusOp = defineBotDataOperation<BotStatusSnapshot, void>("updateBotStatus", (database, status) => {
  const updatedAt = status.updatedAt ?? new Date().toISOString();
  database
    .prepare(
      `INSERT OR REPLACE INTO bot_status (
           bot_id, dimension, game_mode, x, y, z, chunk_x, chunk_z, yaw, pitch, on_ground, in_water,
           health, food, saturation, time_of_day, is_sleeping, is_raining, item_families_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      status.botId,
      status.dimension,
      status.gameMode,
      status.x,
      status.y,
      status.z,
      status.chunkX,
      status.chunkZ,
      status.yaw,
      status.pitch,
      Number(status.onGround),
      Number(status.inWater),
      status.health,
      status.food,
      status.saturation,
      status.timeOfDay,
      Number(status.isSleeping),
      Number(status.isRaining),
      status.itemFamilies ? JSON.stringify(status.itemFamilies) : null,
      updatedAt,
    );
  database.prepare("DELETE FROM bot_inventory WHERE bot_id = ?").run(status.botId);
  const insert = database.prepare(
    "INSERT INTO bot_inventory (bot_id, slot, location, item_name, count, held, families) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  for (const stack of status.inventory) {
    insert.run(status.botId, stack.slot, stack.location, stack.name, stack.count, Number(stack.held), JSON.stringify(stack.families));
  }
  database.prepare("DELETE FROM bot_tools WHERE bot_id = ?").run(status.botId);
  const insertTool = database.prepare(
    "INSERT INTO bot_tools (bot_id, class, category, rank, item_name, slot, durability_left, maximum_durability, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const tools = status.tools ?? { tools: [], armour: [] };
  for (const tool of [...tools.tools, ...tools.armour]) {
    insertTool.run(status.botId, tool.class, tools.tools.includes(tool) ? "tool" : "armour", tool.rank,
      tool.item, tool.slot, tool.durabilityLeft, tool.maximumDurability, updatedAt);
  }
});

/** A claim as the sign watch computed it (`SignClaim`, world/sign-claim.ts): plain data. */
export interface SignClaimArgs {
  readonly owner: string;
  readonly kind: "structure" | "area";
  readonly pending: boolean;
  readonly min: PlainPosition;
  readonly max: PlainPosition;
  readonly door: PlainPosition | null;
}

export interface SignAndClaimArgs extends SignWriteArgs {
  /** The sign's claim, or null: the claim's removal. */
  readonly claim: SignClaimArgs | null;
}

/** The rows a sign memory keeps, read in one operation, with the connection's `PRAGMA data_version`. */
export interface SignMemoryRows {
  readonly signs: SqlBotDataRow[];
  readonly claims: SqlBotDataRow[];
  readonly dataVersion: number;
}

export const writeSignOp = defineBotDataOperation<SignWriteArgs, void>("writeSign", (database, args) => {
  writeSignRow(database, args);
});

/**
 * Save an observation inside the caller's transaction, retaining attribution only for an identical observation. The
 * lines were checked before the call (`sign-observations.ts`), so a bad side leaves the row as it was.
 */
function writeSignRow(database: DatabaseSync, args: SignWriteArgs): void {
  const { sign } = args;
  database.prepare(`
      INSERT INTO observed_signs (sign_key, dimension, block_x, block_y, block_z, block_name,
        front_json, back_json, placed_by_bot_id, observed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (sign_key) DO UPDATE SET
        placed_by_bot_id = CASE WHEN excluded.placed_by_bot_id IS NOT NULL THEN excluded.placed_by_bot_id
          WHEN block_name = excluded.block_name AND front_json = excluded.front_json AND back_json = excluded.back_json
          THEN placed_by_bot_id ELSE NULL END,
        block_name = excluded.block_name, front_json = excluded.front_json, back_json = excluded.back_json,
        observed_at = excluded.observed_at
    `).run(args.key, sign.dimension, sign.position.x, sign.position.y, sign.position.z,
      sign.block, args.frontJson, args.backJson, args.placer, args.observedAt);
}

function writeClaimRow(database: DatabaseSync, args: SignAndClaimArgs): void {
  const { key, sign, claim, observedAt } = args;
  if (claim === null) {
    database.prepare("DELETE FROM observed_claims WHERE sign_key = ?").run(key);
    return;
  }
  // A recomputed claim keeps when it was first seen; a new owner line is a new claim.
  database.prepare(`
    INSERT INTO observed_claims (sign_key, dimension, owner, kind, pending, min_x, min_y, min_z, max_x, max_y, max_z,
      door_x, door_y, door_z, claimed_at, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (sign_key) DO UPDATE SET
      claimed_at = CASE WHEN owner = excluded.owner THEN claimed_at ELSE excluded.claimed_at END,
      dimension = excluded.dimension, owner = excluded.owner, kind = excluded.kind, pending = excluded.pending,
      min_x = excluded.min_x, min_y = excluded.min_y, min_z = excluded.min_z,
      max_x = excluded.max_x, max_y = excluded.max_y, max_z = excluded.max_z,
      door_x = excluded.door_x, door_y = excluded.door_y, door_z = excluded.door_z, checked_at = excluded.checked_at
  `).run(key, sign.dimension, claim.owner, claim.kind, claim.pending ? 1 : 0,
    claim.min.x, claim.min.y, claim.min.z, claim.max.x, claim.max.y, claim.max.z,
    claim.door?.x ?? null, claim.door?.y ?? null, claim.door?.z ?? null, observedAt, observedAt);
}

/**
 * Write a seen sign and its claim (or the claim's removal, `claim` null) in one transaction, so a crash leaves both
 * or neither. The sign row is written as `writeSign` writes it.
 */
export const recordSignAndClaimOp = defineBotDataOperation<SignAndClaimArgs, void>("recordSignAndClaim", (database, args) => {
  writeSignRow(database, args);
  writeClaimRow(database, args);
});

/** Forget a sign and the claim it made. */
export const forgetSignOp = defineBotDataOperation<{ readonly key: string }, void>("forgetSign", (database, args) => {
  database.prepare("DELETE FROM observed_claims WHERE sign_key = ?").run(args.key);
  database.prepare("DELETE FROM observed_signs WHERE sign_key = ?").run(args.key);
});

const CLAIM_ROWS = `
    SELECT claim.dimension, claim.owner, claim.kind, claim.pending, claim.min_x, claim.min_y, claim.min_z,
      claim.max_x, claim.max_y, claim.max_z, claim.door_x, claim.door_y, claim.door_z, claim.claimed_at,
      claim.checked_at, sign.block_x, sign.block_y, sign.block_z, sign.placed_by_bot_id
    FROM observed_claims AS claim JOIN observed_signs AS sign USING (sign_key)
    ORDER BY claim.sign_key
  `;

/** Every stored claim with its sign's cell and placer, in sign key order. */
export const listClaimsOp = defineBotDataOperation<void, SqlBotDataRow[]>(
  "listClaims",
  (database) => rows(database, CLAIM_ROWS, []),
  { kind: "read" },
);

/**
 * The connection's `PRAGMA data_version`: it moves only when another connection commits to the bot file (hosts sharing
 * one file, `--bot-data-scope shared`).
 */
export const dataVersionOp = defineBotDataOperation<void, number>(
  "dataVersion",
  (database) => readDataVersion(database),
  { kind: "read" },
);

/** Every stored sign and claim, in sign key order. The data version is read first, so a write landing after it is seen at the next check. */
export const readSignMemoryOp = defineBotDataOperation<void, SignMemoryRows>(
  "readSignMemory",
  (database) => {
    const dataVersion = readDataVersion(database);
    const signs = rows(
      database,
      `
    SELECT sign_key, dimension, block_x, block_y, block_z, block_name, front_json, back_json, placed_by_bot_id,
      observed_at
    FROM observed_signs ORDER BY sign_key
  `,
      [],
    );
    return { signs, claims: rows(database, CLAIM_ROWS, []), dataVersion };
  },
  { kind: "read" },
);

function readDataVersion(database: DatabaseSync): number {
  return Number(database.prepare("PRAGMA data_version").get()?.data_version);
}

export const recordContainerOp = defineBotDataOperation<
  { readonly key: string; readonly observation: ContainerObservation },
  void
>("recordContainer", (database, args) => {
  const observation = args.observation;
  database
    .prepare(`
        INSERT INTO observed_containers (
          container_key, dimension, block_x, block_y, block_z, block_name,
          slot_count, contents_json, observed_by_bot_id, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (container_key) DO UPDATE SET
          block_name = excluded.block_name,
          slot_count = excluded.slot_count,
          contents_json = excluded.contents_json,
          observed_by_bot_id = excluded.observed_by_bot_id,
          observed_at = excluded.observed_at
      `)
    .run(
      args.key,
      observation.dimension,
      observation.x,
      observation.y,
      observation.z,
      observation.blockName,
      observation.slotCount,
      JSON.stringify(observation.contents),
      observation.observedByBotId,
      observation.observedAt,
    );
});

export const recordPlacedContainerOp = defineBotDataOperation<PlacedContainerArgs, void>(
  "recordPlacedContainer",
  (database, args) => {
    database
      .prepare(`
          INSERT INTO placed_containers (
            container_key, dimension, block_x, block_y, block_z, block_name, placed_by_bot_id, placed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (container_key) DO UPDATE SET
            block_name = excluded.block_name,
            placed_by_bot_id = excluded.placed_by_bot_id,
            placed_at = excluded.placed_at
        `)
      .run(args.key, args.location.dimension, args.location.x, args.location.y, args.location.z, args.blockName, args.botId, args.placedAt);
  },
);

/** Whether this bot's own placement put the container at `key` down (a row of `placed_containers` with its id). */
export const placedContainerByOp = defineBotDataOperation<{ readonly key: string; readonly botId: string }, boolean>(
  "placedContainerBy",
  (database, args) =>
    database.prepare("SELECT 1 FROM placed_containers WHERE container_key = ? AND placed_by_bot_id = ?").get(args.key, args.botId) !== undefined,
  { kind: "read" },
);

export const forgetContainerOp = defineBotDataOperation<{ readonly key: string }, void>(
  "forgetContainer",
  (database, args) => {
    database.prepare("DELETE FROM observed_containers WHERE container_key = ?").run(args.key);
    database.prepare("DELETE FROM placed_containers WHERE container_key = ?").run(args.key);
  },
);

export interface BeginThrowArgs {
  readonly id: string;
  readonly botId: string;
  readonly dimension: string;
  readonly searchId: string;
  readonly thrownAt: string;
  readonly position: PlainPosition;
}

export const beginThrowOp = defineBotDataOperation<BeginThrowArgs, void>("beginThrow", (database, args) => {
  database
    .prepare(
      `INSERT INTO stronghold_throws (throw_id, bot_id, dimension, search_id, thrown_at, throw_position_json, state)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
    )
    .run(args.id, args.botId, args.dimension, args.searchId, args.thrownAt, JSON.stringify(args.position));
});

export interface ObserveThrowArgs {
  readonly id: string;
  readonly uuid: string;
  readonly start: PlainPosition;
  readonly end: PlainPosition;
  readonly heading: number | null;
  readonly observedAt: string;
}

export const observeThrowOp = defineBotDataOperation<ObserveThrowArgs, void>("observeThrow", (database, args) => {
  database
    .prepare(
      `UPDATE stronghold_throws SET entity_uuid = ?, start_json = ?, end_json = ?, bearing_degrees = ?,
       observed_at = ?, state = 'tracking' WHERE throw_id = ?`,
    )
    .run(args.uuid, JSON.stringify(args.start), JSON.stringify(args.end), args.heading, args.observedAt, args.id);
});

export const finishThrowOp = defineBotDataOperation<{ readonly id: string; readonly state: "observed" | "incomplete" }, void>(
  "finishThrow",
  (database, args) => {
    database.prepare("UPDATE stronghold_throws SET state = ? WHERE throw_id = ?").run(args.state, args.id);
  },
);

/** The search's saved throw rows, in insertion order: the stronghold throw store reads them once when it opens. */
export const readThrowsOp = defineBotDataOperation<ThrowReadArgs, SqlBotDataRow[]>(
  "readThrows",
  (database, args) =>
    rows(
      database,
      "SELECT * FROM stronghold_throws WHERE bot_id = ? AND dimension = ? AND search_id = ? ORDER BY rowid",
      [args.botId, args.dimension, args.searchId],
    ),
  { kind: "read" },
);
