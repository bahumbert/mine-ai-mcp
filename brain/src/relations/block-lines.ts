// The relations block of a chat request, read from the controller's live state: the records of those in it, trades nobody started, how far a partner is, and what the objective lacks.
import { positionOf } from "../conversation/socialise.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { distanceBetween } from "../skills/positions.ts";
import { sideText } from "./items.ts";
import { distanceSentence } from "./places.ts";
import { relationsBlock, tradeGiver } from "./prompts.ts";
import type { GiveProgress, Trade } from "./types.ts";
import type { ViewHost } from "./views.ts";

/** What the block reads of the controller. */
interface BlockHost extends ViewHost {
  /** Trades nobody has given on yet. */
  readonly nobodyGave: ReadonlySet<string>;
  giveProgress(tradeId: string): GiveProgress | undefined;
}

/** `snapshot` is the call's, where I and my partners are seen; without it no partner's distance is said. */
export function relationsBlockOf(host: BlockHost, partners: readonly string[], lacks: readonly string[], snapshot?: BotSnapshot): string {
  // A giver on its way has started: its trade gets no "nobody has given yet" line.
  const idleTrades = [...host.nobodyGave].filter((id) => !host.queue.isGiverComing(id)).map((id) => host.find(id)).filter((t): t is Trade => t !== undefined);
  const idle = idleTrades.map((t) => `Nobody has given yet on your agreed trade with ${t.partner} (you give ${sideText(t.give) || "nothing"}, they give ${sideText(t.get) || "nothing"}): you may go first, ask them to, or cancel it.${awaySentence(host, t, snapshot)}`);
  // An open agreed trade's partner gets the sentence on its summary, once: an idle one already has it on its own line (task 8b).
  const idlePartners = new Set(idleTrades.map((t) => t.partner));
  const agreed = new Map(host.deps.book.trades().filter((t) => t.state === "agreed").map((t) => [t.partner, t] as const));
  const summaries = host.deps.book.summaries(partners, (id) => host.giveProgress(id)).map((summary, i) => {
    const trade = agreed.get(partners[i] ?? "");
    return trade !== undefined && !idlePartners.has(trade.partner) ? `${summary}${awaySentence(host, trade, snapshot)}` : summary;
  });
  return relationsBlock([...summaries, ...idle], lacks);
}

/**
 * `<partner> is <N> blocks away (at x y z). ...` for a partner that told its place and is held (task 8b), else "": where it is
 * seen, else the told place, as far as the players list says (straight); nothing within the hand-over distance. Who gives
 * first is the agreed trade's own (`first`).
 */
function awaySentence({ deps }: BlockHost, trade: Trade, snapshot: BotSnapshot | undefined): string {
  const told = deps.told?.(trade.partner) ?? null;
  if (told === null || snapshot === undefined) return "";
  const at = positionOf(snapshot, trade.partner) ?? told;
  const away = distanceBetween(snapshot.position, at);
  return away <= deps.settings.handoffDistance ? "" : ` ${distanceSentence(trade.partner, Math.round(away), at, tradeGiver(trade.first))}`;
}
