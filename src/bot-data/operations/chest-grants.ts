// Chest grants this bot holds from another owner: the items a take or a put may move at that owner's chests, counted
// down by each withdraw or deposit and kept until the end time or the owner's revoke. The asker's runtime keeps them
// (spec D3); registered by ./index.ts.
import { defineBotDataOperation, rows } from "../bot-data-operations.js";
import type { SqlBotData } from "../sql-bot-data.js";

export type ChestGrantOperation = "take" | "put";

export interface ChestGrantItem {
  readonly itemName: string;
  readonly count: number;
}

/** A grant row still open: not ended, with items left to move. */
export interface OpenChestGrant {
  readonly grantId: number;
  readonly owner: string;
  readonly operation: ChestGrantOperation;
  readonly itemName: string;
  readonly remaining: number;
  readonly expiresAt: string;
}

/**
 * Items reserved one row each, in the order asked, with what each row allowed before the take; or the items short, with
 * what each row still allows (0 when none is open).
 */
export type ChestGrantReserve =
  | { readonly ok: true; readonly ids: readonly number[]; readonly allowed: readonly number[] }
  | { readonly ok: false; readonly left: readonly { readonly itemName: string; readonly remaining: number }[] };

interface SetGrantArgs {
  readonly botId: string;
  readonly owner: string;
  readonly operation: ChestGrantOperation;
  readonly items: readonly ChestGrantItem[];
  readonly expiresAt: string;
}

interface ReserveArgs {
  readonly botId: string;
  readonly owner: string;
  readonly operation: ChestGrantOperation;
  readonly items: readonly ChestGrantItem[];
  readonly now: string;
}

interface GrantRow {
  readonly grant_id: number | bigint;
  readonly remaining: number | bigint;
}

/** Replace the grant of one owner and operation with these items: the old rows go, the new ones get new IDs. */
const setGrantOp = defineBotDataOperation<SetGrantArgs, number[]>("chest-grant-set", (database, args) => {
  database
    .prepare("DELETE FROM chest_grants WHERE bot_id = ? AND owner = ? AND operation = ?")
    .run(args.botId, args.owner, args.operation);
  const insert = database.prepare(
    "INSERT INTO chest_grants (bot_id, owner, operation, item_name, remaining, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  return args.items.map((item) => Number(
    insert.run(args.botId, args.owner, args.operation, item.itemName, item.count, args.expiresAt).lastInsertRowid,
  ));
});

/** End every grant of one owner for this bot: of `operation` only, or both when null. */
const revokeGrantsOp = defineBotDataOperation<{ readonly botId: string; readonly owner: string; readonly operation: ChestGrantOperation | null }, void>(
  "chest-grant-revoke",
  (database, args) => {
    database.prepare("DELETE FROM chest_grants WHERE bot_id = ? AND owner = ? AND operation = COALESCE(?, operation)").run(args.botId, args.owner, args.operation);
  },
);

/**
 * All or nothing: every item must have an open row with enough left, else nothing is taken. Checks first, then takes,
 * in one transaction, so a short item never leaves the others half taken.
 */
const reserveGrantOp = defineBotDataOperation<ReserveArgs, ChestGrantReserve>("chest-grant-reserve", (database, args) => {
  const find = database.prepare(`SELECT grant_id, remaining FROM chest_grants
    WHERE bot_id = ? AND owner = ? AND operation = ? AND item_name = ? AND expires_at > ?`);
  const left: { itemName: string; remaining: number }[] = [];
  const held: { id: number; count: number; allowed: number }[] = [];
  for (const item of args.items) {
    const row = find.get(args.botId, args.owner, args.operation, item.itemName, args.now) as GrantRow | undefined;
    const remaining = row ? Number(row.remaining) : 0;
    if (!row || remaining < item.count) left.push({ itemName: item.itemName, remaining });
    else held.push({ id: Number(row.grant_id), count: item.count, allowed: remaining });
  }
  if (left.length > 0) return { ok: false, left };
  const take = database.prepare("UPDATE chest_grants SET remaining = remaining - ? WHERE grant_id = ?");
  for (const { id, count } of held) take.run(count, id);
  return { ok: true, ids: held.map((hold) => hold.id), allowed: held.map((hold) => hold.allowed) };
}, { kind: "write" });

/** Take more from a row than its reserve held (the bot got more than it asked), never below zero; a row gone since has no ID left. */
const spendGrantOp = defineBotDataOperation<{ readonly grantId: number; readonly count: number }, void>(
  "chest-grant-spend",
  (database, args) => {
    database.prepare("UPDATE chest_grants SET remaining = MAX(0, remaining - ?) WHERE grant_id = ?").run(args.count, args.grantId);
  },
);

/** Give items back to a row; a row replaced or revoked since has no ID left, so nothing changes. */
const returnGrantOp = defineBotDataOperation<{ readonly grantId: number; readonly count: number }, void>(
  "chest-grant-return",
  (database, args) => {
    database.prepare("UPDATE chest_grants SET remaining = remaining + ? WHERE grant_id = ?").run(args.count, args.grantId);
  },
);

/** Grant rows of this bot still open at `now`, with items left to move. */
const openGrantsOp = defineBotDataOperation<{ readonly botId: string; readonly now: string }, OpenChestGrant[]>(
  "chest-grant-open",
  (database, args) => rows(
    database,
    `SELECT grant_id, owner, operation, item_name, remaining, expires_at FROM chest_grants
      WHERE bot_id = ? AND expires_at > ? AND remaining > 0
      ORDER BY owner, operation, item_name`,
    [args.botId, args.now],
  ).map((row) => ({
    grantId: Number(row.grant_id),
    owner: String(row.owner),
    operation: row.operation as ChestGrantOperation,
    itemName: String(row.item_name),
    remaining: Number(row.remaining),
    expiresAt: String(row.expires_at),
  })),
  { kind: "read" },
);

/** Owner names are stored in lower case, as the grant rows and the chest owner lines compare them. */
function normalizeOwner(owner: string): string {
  return owner.toLowerCase();
}

/** Stored times are UTC ISO strings: they compare as text in SQL, which is their time order. */
function isoTime(ms: number): string {
  return new Date(ms).toISOString();
}

function checkItems(items: readonly ChestGrantItem[]): void {
  if (items.length === 0) throw new TypeError("a chest grant names at least one item");
  const names = new Set(items.map((item) => item.itemName));
  if (names.size !== items.length) throw new TypeError("a chest grant names an item once");
  for (const item of items) {
    if (!Number.isInteger(item.count) || item.count < 1) throw new TypeError(`a chest grant counts ${item.itemName} in whole items of at least 1`);
  }
}

/** Replace this bot's grant from `owner` for `operation` with `items`, open until `expiresAt` (epoch ms); answers the new row IDs. */
export async function setGrant(
  data: SqlBotData,
  botId: string,
  owner: string,
  operation: ChestGrantOperation,
  items: readonly ChestGrantItem[],
  expiresAt: number,
): Promise<number[]> {
  checkItems(items);
  return data.run(setGrantOp, { botId, owner: normalizeOwner(owner), operation, items, expiresAt: isoTime(expiresAt) });
}

/** End the grants this bot holds from `owner`: those of `operation` only, or every one without it. */
export async function revokeGrants(data: SqlBotData, botId: string, owner: string, operation?: ChestGrantOperation): Promise<void> {
  return data.run(revokeGrantsOp, { botId, owner: normalizeOwner(owner), operation: operation ?? null });
}

/** Take `items` from the open grant of `owner` for `operation`, all or nothing; `now` is epoch ms. */
export async function reserveGrant(
  data: SqlBotData,
  botId: string,
  owner: string,
  operation: ChestGrantOperation,
  items: readonly ChestGrantItem[],
  now: number,
): Promise<ChestGrantReserve> {
  checkItems(items);
  return data.run(reserveGrantOp, { botId, owner: normalizeOwner(owner), operation, items, now: isoTime(now) });
}

/** Give `count` items back to the grant row `grantId` a reserve answered. */
export async function returnGrant(data: SqlBotData, grantId: number, count: number): Promise<void> {
  if (!Number.isInteger(count) || count < 0) throw new TypeError("a chest grant returns whole items, none negative");
  return data.run(returnGrantOp, { grantId, count });
}

/** Take `count` more items off the grant row `grantId` a reserve answered, down to zero at most. */
export async function spendGrant(data: SqlBotData, grantId: number, count: number): Promise<void> {
  if (!Number.isInteger(count) || count < 0) throw new TypeError("a chest grant spends whole items, none negative");
  return data.run(spendGrantOp, { grantId, count });
}

/** The open grant rows of this bot at `now` (epoch ms). */
export function openGrants(data: SqlBotData, botId: string, now: number): Promise<OpenChestGrant[]> {
  return data.run(openGrantsOp, { botId, now: isoTime(now) });
}
