// ask_chest: one bot of this brain asks another for items out of its chest. The asker whispers the owner, posts the ask on
// the chest board and does not wait: the owner answers through its own chat, and the asker reads the answer later
// (spec 2026-12-23-collab-s2a-chests D3-D6).
import type { ItemCount } from "../relations/types.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { findPlayer } from "./positions.ts";

/** The step as the schema reads it: the owner's name, the items asked for, and the whisper that asks. */
export interface AskChestStep {
  readonly owner: string;
  readonly items: readonly ItemCount[];
  readonly say: string;
}

const itemsText = (items: readonly ItemCount[]): string => items.map((entry) => `${entry.count} ${entry.item}`).join(" and ");

/** Asks `owner` for items out of its chest: refused before any whisper when the owner is no bot of this brain, claims no chest the bot knows, is already asked and still waiting, or is not in the game. */
export async function askChest(context: SkillContext, step: AskChestStep): Promise<SkillResult> {
  const board = context.chestBoard;
  const { owner } = step;
  const asker = context.self ?? "";
  if (board === undefined || !board.isLocal(owner)) return { status: "failed", detail: `"${owner}" is not a bot you can ask: leave their chest` };
  const claimed = context.claims?.some((claim) => claim.owner.toLowerCase() === owner.toLowerCase()) ?? false;
  if (!claimed) return { status: "failed", detail: `"${owner}" claims no chest you know of` };
  if (board.state(owner, asker, monotonicNow()) === "waiting") return { status: "failed", detail: `you already asked "${owner}": no answer yet` };
  const snapshot = await context.runtime.status();
  if (findPlayer(snapshot, owner) === undefined) return { status: "failed", detail: `"${owner}" is not in the game` };
  const said = await context.runtime.say(step.say, owner);
  if (said.status !== "succeeded") return { status: "failed", detail: `could not ask "${owner}": ${said.error ?? said.status}` };
  board.post({ owner, asker, items: step.items, say: step.say, postedAt: monotonicNow() });
  return { status: "done", detail: `asked "${owner}" to take ${itemsText(step.items)}: no answer yet` };
}
