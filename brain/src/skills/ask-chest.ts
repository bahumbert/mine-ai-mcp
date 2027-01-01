// ask_chest: a bot asks another bot of this brain, or a player, for items out of their chest. The asker posts the ask on
// the chest board, whispers the owner and does not wait: a bot owner answers through its own chat, a player's words are
// read by the asker's chat, and the asker reads the answer later (spec 2026-12-23-collab-s2a-chests D3-D6, D10).
import { describeItemList } from "../actions.ts";
import { readChestFacts } from "../chest-facts.ts";
import { isPlayerOwner } from "../relations/chest-board.ts";
import type { ItemCount } from "../relations/types.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { houseClaims } from "../village/land.ts";
import { findPlayer } from "./positions.ts";

/** The step as the schema reads it: the owner's name, what for ("take" goods, "put" items in their chest), the items, and the whisper that asks. */
export interface AskChestStep {
  readonly owner: string;
  readonly op: "take" | "put";
  readonly items: readonly ItemCount[];
  readonly say: string;
}

/** The most of one item a grant holds (the `chest_access` tool's own limit). */
const MAX_ITEM_COUNT = 64;

/** One row for each item asked for, a repeated item's counts added up to {@link MAX_ITEM_COUNT}: a grant, and a need (`village/help.ts`), name an item once. */
export function onceEach(items: readonly ItemCount[]): ItemCount[] {
  const totals = new Map<string, number>();
  for (const { item, count } of items) totals.set(item, Math.min(MAX_ITEM_COUNT, (totals.get(item) ?? 0) + count));
  return [...totals].map(([item, count]) => ({ item, count }));
}

/**
 * Whether `owner` claims a chest the bot knows in `dimension`: a claim in the claims the step was given, or a box of the owner's
 * in the bot's own data (`readChestFacts`), never the bot's own box nor a warehouse's sign (`houseClaims`). A failed read
 * leaves only the claims given.
 */
async function claimsChest(context: SkillContext, owner: string, dimension: string): Promise<boolean> {
  const named = (name: string) => name.toLowerCase() === owner.toLowerCase();
  const areas = context.areas ?? [];
  if (houseClaims(context.claims ?? [], areas, dimension).some((claim) => named(claim.owner))) return true;
  if (context.self === undefined) return false;
  const facts = await readChestFacts((sql) => context.runtime.queryBotData(sql), context.self, dimension);
  return houseClaims(facts?.boxes ?? [], areas, dimension).some((box) => !box.own && named(box.owner));
}

/** Asks `owner` for items out of its chest, or to keep items in it: refused before any whisper when the owner is neither a bot of this brain's board nor a player, claims no chest the bot knows, is already asked and still waiting, or is not in the game. */
export async function askChest(context: SkillContext, step: AskChestStep): Promise<SkillResult> {
  const board = context.chestBoard;
  const { owner } = step;
  const asker = context.self ?? "";
  const player = board !== undefined && isPlayerOwner(board, context.isAgent, owner);
  if (board === undefined || !(board.isLocal(owner) || player)) return { status: "failed", detail: `"${owner}" is not a bot you can ask: leave their chest` };
  const snapshot = await context.runtime.status();
  if (!await claimsChest(context, owner, snapshot.dimension)) return { status: "failed", detail: `"${owner}" claims no chest you know of` };
  if (board.state(owner, asker, monotonicNow()) === "waiting") return { status: "failed", detail: `you already asked "${owner}": no answer yet` };
  if (findPlayer(snapshot, owner) === undefined) return { status: "failed", detail: `"${owner}" is not in the game` };
  if (player && await context.mayBeSaid?.(step.say, context.signal) === false) return { status: "failed", detail: `could not ask "${owner}": your words were not fit for children, say it another way` };
  const items = onceEach(step.items);
  // Posted before the whisper: the owner's chat may read the line before the send returns, and it must find the ask then.
  const put = step.op === "put";
  const takeBack = board.post({ owner, asker, ...(put && { op: "put" }), ...(player && { player }), items, say: step.say, postedAt: monotonicNow(), dimension: snapshot.dimension });
  let sent = false;
  try {
    const said = await context.runtime.say(step.say, owner);
    if (said.status !== "succeeded") return { status: "failed", detail: `could not ask "${owner}": ${said.error ?? said.status}` };
    sent = true;
  } finally {
    if (!sent) takeBack();
  }
  context.recordOwnWhisper?.(step.say, owner);
  // A village card is for bots.
  if (!player) context.tellCard?.(owner);
  const asked = put ? `to keep ${describeItemList(items)} in their chest` : `to take ${describeItemList(items)}`;
  return { status: "done", detail: `asked "${owner}" ${asked}: no answer yet` };
}
