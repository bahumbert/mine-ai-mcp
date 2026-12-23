// The chest_access action: the grants another owner gives this bot, their revokes, and this bot's reports of its own chests.
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { containerKey } from "../../bot-data/container-observations.js";
import { revokeGrants, setGrant } from "../../bot-data/operations/chest-grants.js";
import { placedContainerByOp } from "../../bot-data/operations/places.js";
import { type SqlBotData, sqlWrite } from "../../bot-data/sql-bot-data.js";
import { readSignClaims, scanSigns } from "../../world/claim-provider.js";
import { isLocationOwnedContainer } from "../../world/containers.js";
import { chestOwnerOf, containerCells, type OwnedBox, type Position3 } from "../../world/chest-owner.js";
import { familyIndexOf } from "../../world/item-families.js";
import { plotBox } from "../../world/plots.js";
import { defineAction } from "../action.js";
import {
  CHEST_ACCESS,
  CHEST_ACCESS_DESCRIPTION,
  type ChestAccessRequest,
  type ChestAccessResult,
  chestAccessAnnotations,
  chestAccessInputSchema,
  chestAccessOutcomes,
  chestAccessResultSchema,
  parseChestAccessRequest,
  quotedName,
} from "./contract.js";

export interface ChestAccessOptions {
  /** Wall time: a grant's end is this plus its minutes, written to the store and shown to the model. */
  readonly wallNow?: () => Date;
}

type Report = Extract<ChestAccessRequest, { operation: "report" }>;

/** The evidence of a result that names none: fresh arrays each time, so no result shares a list with another. */
const noEvidence = () => ({ owner: null, items: [], expiresAt: null, stored: [], keptNewer: [] });
const MINUTE_MS = 60_000;

/**
 * A report's write, one statement each, so no row is read and then overwritten by another writer in between. The reported
 * cell takes the observation unless its row is newer (an equal time takes it); the other half of a double chest is
 * updated only when it already has a row.
 */
const UPSERT_SQL = `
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
  WHERE excluded.observed_at >= observed_containers.observed_at
`;
const UPDATE_SQL = `
  UPDATE observed_containers SET
    block_name = ?, slot_count = ?, contents_json = ?, observed_by_bot_id = ?, observed_at = ?
  WHERE container_key = ? AND observed_at <= ?
`;

/** Whether `cell` lies inside the box `box` (min and max both inclusive). */
function holds(box: { readonly min: Position3; readonly max: Position3 }, cell: Position3): boolean {
  return cell.x >= box.min.x && cell.x <= box.max.x && cell.y >= box.min.y && cell.y <= box.max.y && cell.z >= box.min.z && cell.z <= box.max.z;
}

/** The bot's own claim holds one of the cells: a room or an area of its own, or the home plot of its own door. */
function ownClaimHolds(claims: readonly OwnedBox[], cells: readonly Position3[]): boolean {
  return claims.some((claim) => claim.own && cells.some((cell) => holds(claim, cell) || (claim.door !== null && holds(plotBox("home", claim.door), cell))));
}

/** The cells this chest occupies, read from the loaded world when it is in this dimension and still there; else its own cell. */
function cellsOf(bot: Bot, request: Report): Position3[] {
  const here = { x: request.x, y: request.y, z: request.z };
  if (request.dimension !== bot.game.dimension) return [here];
  const block = bot.blockAt(new Vec3(request.x, request.y, request.z));
  return block && block.name === request.blockName ? containerCells(block) : [here];
}

/** The container above a cell, when it is another owner's: a hopper put below another's chest is theirs too (spec D1). */
async function ownedAbove(bot: Bot, data: SqlBotData, claims: readonly OwnedBox[], cells: readonly Position3[]): Promise<Position3[]> {
  const above: Position3[] = [];
  const mine = (cell: Position3) => data.run(placedContainerByOp, { key: containerKey({ dimension: bot.game.dimension, ...cell }), botId: bot.username });
  for (const cell of cells) {
    const upper = bot.blockAt(new Vec3(cell.x, cell.y + 1, cell.z));
    if (!upper || !isLocationOwnedContainer(familyIndexOf(bot), upper.name)) continue;
    if (chestOwnerOf(claims, [upper.position], [], await mine(upper.position)) !== null) above.push(upper.position);
  }
  return above;
}

/**
 * The owner's name for a chest the report may not write: another owner's, or this bot's own claim or placement missing.
 * Null when this bot may report it.
 */
async function reportRefusal(bot: Bot, data: SqlBotData, request: Report, cells: readonly Position3[]): Promise<string | null> {
  const local = request.dimension === bot.game.dimension;
  if (local) await scanSigns(bot);
  const claims = readSignClaims(bot)?.all(request.dimension) ?? [];
  const placedBySelf = (await Promise.all(cells.map((cell) => data.run(placedContainerByOp, {
    key: containerKey({ dimension: request.dimension, ...cell }),
    botId: bot.username,
  })))).every(Boolean);
  const above = local ? await ownedAbove(bot, data, claims, cells) : [];
  const owner = chestOwnerOf(claims, cells, above, placedBySelf);
  if (owner !== null) return chestAccessOutcomes.notOwnersChest(request, owner);
  if (!placedBySelf && !ownClaimHolds(claims, cells)) return chestAccessOutcomes.notHeld(request);
  return null;
}

/**
 * Writes the observation at `cell` in one statement, then reads the row back: "stored" when the row now holds this
 * observation, "keptNewer" when a newer one is there, null when the cell has no row (an other half without one).
 */
async function storeAt(data: SqlBotData, request: Report, cell: Position3, reported: boolean): Promise<"stored" | "keptNewer" | null> {
  const key = containerKey({ dimension: request.dimension, ...cell });
  const contents = JSON.stringify(request.contents);
  await data.run(sqlWrite, reported
    ? { sql: UPSERT_SQL, parameters: [key, request.dimension, cell.x, cell.y, cell.z, request.blockName, request.slotCount, contents, request.by, request.observedAt] }
    : { sql: UPDATE_SQL, parameters: [request.blockName, request.slotCount, contents, request.by, request.observedAt, key, request.observedAt] });
  const [row] = await data.query("SELECT observed_at FROM observed_containers WHERE container_key = ?", key);
  if (!row) return null;
  return String(row.observed_at) > request.observedAt ? "keptNewer" : "stored";
}

/** This bot's chest_access: a grant from another owner, its revoke, and this bot's report of a chest it owns. */
export function createChestAccessAction(bot: Bot, data: SqlBotData, options: ChestAccessOptions = {}) {
  const wallNow = options.wallNow ?? (() => new Date());
  return defineAction({
    name: CHEST_ACCESS,
    description: CHEST_ACCESS_DESCRIPTION,
    inputSchema: chestAccessInputSchema,
    resultSchema: chestAccessResultSchema,
    parse: parseChestAccessRequest,
    execution: { kind: "concurrent" },
    annotations: chestAccessAnnotations,
    formatResult: (result) => {
      if (result.status !== "succeeded") return result.error;
      // A grant and a revoke always name their owner; the schema allows null only for a report.
      const owner = quotedName(result.owner ?? "");
      if (result.operation === "grant") return `Recorded ${owner}'s grant: this bot may take ${result.items.map((item) => `${item.count} ${item.itemName}`).join(", ")} until ${result.expiresAt}.`;
      if (result.operation === "revoke") return `Ended the grants from ${owner}.`;
      return `Reported ${result.stored.length} ${result.stored.length === 1 ? "cell" : "cells"}${result.keptNewer.length === 0 ? "" : `; kept ${result.keptNewer.length} newer`}.`;
    },
    execute: async (request, context): Promise<ChestAccessResult> => {
      context.signal?.throwIfAborted();
      if (request.operation === "grant") {
        const expiresAt = wallNow().getTime() + request.minutes * MINUTE_MS;
        await setGrant(data, bot.username, request.owner, request.kind, request.items, expiresAt);
        return {
          status: "succeeded",
          operation: "grant",
          owner: request.owner,
          items: request.items.map((item) => ({ itemName: item.itemName, count: item.count })),
          expiresAt: new Date(expiresAt).toISOString(),
          stored: [],
          keptNewer: [],
        };
      }
      if (request.operation === "revoke") {
        await revokeGrants(data, bot.username, request.owner);
        return { status: "succeeded", operation: "revoke", ...noEvidence(), owner: request.owner };
      }
      const cells = cellsOf(bot, request);
      const refusal = await reportRefusal(bot, data, request, cells);
      if (refusal !== null) return { status: "failed", operation: "report", ...noEvidence(), error: refusal };
      const out = { stored: [] as Position3[], keptNewer: [] as Position3[] };
      for (const cell of cells) {
        const reported = cell.x === request.x && cell.y === request.y && cell.z === request.z;
        const outcome = await storeAt(data, request, cell, reported);
        if (outcome === "stored") out.stored.push(cell);
        if (outcome === "keptNewer") out.keptNewer.push(cell);
      }
      return { status: "succeeded", operation: "report", ...noEvidence(), ...out };
    },
  });
}
