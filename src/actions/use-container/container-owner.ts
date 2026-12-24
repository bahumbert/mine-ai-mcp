// Who owns the container a use_container request names (spec D2): a deposit or organize is refused, a withdraw needs a take grant.
import type { Bot } from "mineflayer";
import { containerKey, type SqlBotData } from "../../bot-data/index.js";
import { placedContainerByOp } from "../../bot-data/operations/places.js";
import { asVec3 } from "../../utils/index.js";
import { readSignClaims, scanSigns } from "../../world/claim-provider.js";
import { chestOwnerOf, containerCells, containersAbove, type Position3 as CellPosition } from "../../world/chest-owner.js";
import { useContainerOutcomes, type UseContainerRequest } from "./contract.js";
import { takeShortfall, type TakeGrant } from "./take-grant.js";

type ContainerBlockAt = NonNullable<ReturnType<Bot["blockAt"]>>;
type OwnedRequest = Exclude<UseContainerRequest, { readonly operation: "inspect" }>;

/** The gate of one attempt (spec D2): a refusal, or the take grant a withdraw is paid from (null: no other owner). */
export type OwnerGate = { readonly refusal: string } | { readonly take: TakeGrant | null };

/**
 * The other owner's name for a container this bot would take things from or put things into (spec D2), or null. The
 * signs around it are scanned first, so a sign that arrived since the last scan is read; with no claim held the store
 * is not read at all.
 */
async function otherOwnerOf(bot: Bot, data: SqlBotData, block: ContainerBlockAt): Promise<string | null> {
  await scanSigns(bot);
  const claims = readSignClaims(bot)?.all(bot.game.dimension) ?? [];
  if (claims.length === 0) return null;
  const mine = (cell: CellPosition) =>
    data.run(placedContainerByOp, { key: containerKey({ dimension: bot.game.dimension, ...cell }), botId: bot.username });
  const cells = containerCells(block);
  const placedBySelf = (await Promise.all(cells.map(mine))).every(Boolean);
  // A container above a cell counts only when another owns it (D1): this bot's own chest stacked on its own does not.
  const above: CellPosition[] = [];
  for (const upper of containersAbove(bot, cells)) {
    if (chestOwnerOf(claims, [upper], [], await mine(upper)) !== null) above.push(upper);
  }
  return chestOwnerOf(claims, cells, above, placedBySelf);
}

/**
 * The owner gate (spec D2): a deposit or an organize into another owner's chest is refused; a withdraw from it is paid
 * from that owner's take grant, and the first attempt is judged whole before the window opens (`firstAttempt`).
 */
export async function ownerGate(
  bot: Bot,
  data: SqlBotData,
  request: OwnedRequest,
  block: ContainerBlockAt,
  firstAttempt: boolean,
  now: number,
): Promise<OwnerGate> {
  const owner = await otherOwnerOf(bot, data, block);
  if (owner === null) return { take: null };
  const position = asVec3(request);
  if (request.operation !== "withdraw") {
    return { refusal: useContainerOutcomes.notYours(block.name, position, owner) };
  }
  const short = firstAttempt ? await takeShortfall(bot, data, request.items, block.name, position, owner, now) : null;
  if (short !== null) return { refusal: short };
  return { take: { data, owner, now } };
}
