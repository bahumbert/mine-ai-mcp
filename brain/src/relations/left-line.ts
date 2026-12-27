// The work line of what this bot put in others' chests on a yes and can ask back (plan 2026-12-23-collab-s2a-chests-a2
// Task 33c).
import { quotedName } from "#src/actions/chest-access/contract.ts";
import type { OwnedBox } from "#src/world/chest-owner.js";
import { chestSightSql, containerRow } from "../bot-data-sql.ts";
import type { KnownContainer } from "../runtime-client.ts";
import { bodyAway } from "../runtime-errors.ts";
import type { ChestAsksDeps } from "./chest-asks.ts";
import { itemsText } from "./chest-lines.ts";
import type { LeftCell, Pair } from "./left-goods.ts";

/** At most this many chests are named; the rest are counted. */
const CHESTS_NAMED = 3;

const MINUTE_MS = 60_000;

const chestKey = ({ x, y, z }: LeftCell): string => `${x} ${y} ${z}`;

/**
 * Each chest of `pair`'s owner where this bot's goods still lie, as the line names it. A chest the data no longer holds is
 * not named. What this bot itself saw in one since its put lowers what is left there; another bot's sight is not its own.
 */
async function chestsOf({ self, board, runtime }: ChestAsksDeps, pair: Pair): Promise<string[]> {
  const known = new Set<string>();
  const seen: KnownContainer[] = [];
  for (const cell of new Map(board.left.of(pair).map((left) => [chestKey(left), left])).values()) {
    const sql = chestSightSql(cell, pair.dimension);
    const [row] = sql === null ? [] : await runtime.queryBotData(sql);
    if (row === undefined) continue;
    known.add(chestKey(cell));
    if (row[8] === self) seen.push(containerRow(row));
  }
  board.left.seen(pair, seen);
  const chests = new Map<string, LeftCell[]>();
  for (const cell of board.left.of(pair)) if (known.has(chestKey(cell))) chests.set(chestKey(cell), [...(chests.get(chestKey(cell)) ?? []), cell]);
  return [...chests].map(([at, cells]) => `${itemsText(cells)} in ${quotedName(pair.owner)}'s chest at ${at}`);
}

/**
 * One line of what this bot can ask back in `dimension`, from owners `ask_chest` would ask now: in the game, claiming a
 * house of `claims`, with no ask of this bot's waiting and no loan of theirs open. Undefined when there is none, and when
 * the data cannot be read (logged). A body that is away is thrown.
 */
export async function leftLine(deps: ChestAsksDeps, claims: readonly OwnedBox[], dimension: string): Promise<string | undefined> {
  const { board, self, now, grantMinutes, isOnline, log } = deps;
  const askable = (owner: string): boolean =>
    isOnline(owner) && claims.some((box) => !box.own && box.owner.toLowerCase() === owner.toLowerCase())
    && board.pending(owner, self, now()) === undefined && board.loan(owner, self, now(), grantMinutes * MINUTE_MS) === undefined;
  // One name an owner, as first written: each cell keeps the casing its ask was written in.
  const owners = new Map<string, string>();
  for (const { owner } of board.left.by(self, dimension)) if (!owners.has(owner.toLowerCase())) owners.set(owner.toLowerCase(), owner);
  const named: string[] = [];
  try {
    for (const owner of owners.values()) if (askable(owner)) named.push(...(await chestsOf(deps, { owner, asker: self, dimension })));
  } catch (error) {
    if (bodyAway(error)) throw error;
    log(`could not read the chests I put goods in, so no line names them: ${String(error)}`);
    return undefined;
  }
  if (named.length === 0) return undefined;
  const more = named.length > CHESTS_NAMED ? ` and ${named.length - CHESTS_NAMED} more` : "";
  return `you put ${named.slice(0, CHESTS_NAMED).join(", ")}${more} on their yes: ask_chest asks for them back`;
}
