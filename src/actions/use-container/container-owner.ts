// Who owns the container a use_container request names (spec D2): a deposit or organize is refused, a withdraw needs a take grant.
import type { Bot } from "mineflayer";
import { containerKey, openGrants, type SqlBotData } from "../../bot-data/index.js";
import { placedContainerByOp } from "../../bot-data/operations/places.js";
import { asVec3 } from "../../utils/index.js";
import { readSignClaims, scanSigns } from "../../world/claim-provider.js";
import { type PlacedHere, type Position3 as CellPosition, containerCells, containersAbove, judgeContainerOwner } from "../../world/chest-owner.js";
import { plotBoxesAt } from "../../world/protected-regions.js";
import { useContainerOutcomes, type UseContainerRequest } from "./contract.js";
import { takeShortfall, type TakeGrant } from "./take-grant.js";

type ContainerBlockAt = NonNullable<ReturnType<Bot["blockAt"]>>;
type OwnedRequest = Exclude<UseContainerRequest, { readonly operation: "inspect" }>;

/** The gate of one attempt (spec D2): a refusal, or the take grant a withdraw is paid from (null: no other owner). */
export type OwnerGate = { readonly refusal: string } | { readonly take: TakeGrant | null };

/**
 * Which of `cells` in `dimension` this bot placed, read from the store once: the judge's answer for them (a set of the
 * keys read, so the judge itself reads no store).
 */
export async function readPlacedHere(bot: Bot, data: SqlBotData, dimension: string, cells: readonly CellPosition[]): Promise<PlacedHere> {
  const placed = new Set<string>();
  await Promise.all(
    cells.map(async (cell) => {
      const key = containerKey({ dimension, ...cell });
      if (await data.run(placedContainerByOp, { key, botId: bot.username })) placed.add(key);
    }),
  );
  return (cell) => placed.has(containerKey({ dimension, ...cell }));
}

/**
 * The other owner's name for a container this bot would take things from or put things into (spec D2), or null. The
 * signs around it are scanned first, so a sign that arrived since the last scan is read; with no claim held the store
 * is not read at all.
 */
async function otherOwnerOf(bot: Bot, data: SqlBotData, block: ContainerBlockAt): Promise<string | null> {
  await scanSigns(bot);
  const claims = readSignClaims(bot)?.all(bot.game.dimension) ?? [];
  if (claims.length === 0) return null;
  const cells = containerCells(block);
  const above = containersAbove(bot, cells);
  return judgeContainerOwner(claims, cells, above, await readPlacedHere(bot, data, bot.game.dimension, [...cells, ...above]), plotBoxesAt(bot));
}

/** Whether `owner`'s open put grant allows this bot to leave every one of `items`. */
async function putGranted(bot: Bot, data: SqlBotData, items: readonly { readonly itemName: string; readonly count: number }[], owner: string, now: number): Promise<boolean> {
  const granted = (await openGrants(data, bot.username, now)).filter((grant) => grant.operation === "put" && grant.owner === owner.toLowerCase());
  return items.every(({ itemName, count }) => granted.some((grant) => grant.itemName === itemName && grant.remaining >= count));
}

/**
 * The owner gate (spec D2): an organize of another owner's chest is refused, and a deposit too unless that owner's put
 * grant allows all of it (a trade side left there; the grant is judged per call and ends with its revoke, not counted
 * down); a withdraw from it is paid from that owner's take grant, and the first attempt is judged whole before the
 * window opens (`firstAttempt`).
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
  if (request.operation === "deposit" && await putGranted(bot, data, request.items, owner, now)) return { take: null };
  if (request.operation !== "withdraw") {
    return { refusal: useContainerOutcomes.notYoursToPut(block.name, position, owner) };
  }
  const short = firstAttempt ? await takeShortfall(bot, data, request.items, block.name, position, owner, now) : null;
  if (short !== null) return { refusal: short };
  return { take: { data, owner, now } };
}
