// A plain goodbye between two of our bots ends their talk without an answer: the sender's goodbye is noted, and the reply to it is skipped.
import { toChatLines } from "../body.ts";
import type { ChatDecision } from "../mind.ts";
import type { PlayerMessage } from "../runtime-client.ts";
import { othersIn, same } from "../conversation/state.ts";
import { withoutAnyPlaceSaid } from "../relations/places.ts";
import type { ChatRoutingHost } from "./chat-routing.ts";

/** The goodbye text a line is noted and compared by: its first chat line with any place taken off. */
export function goodbyeText(line: string): string {
  return toChatLines(withoutAnyPlaceSaid(line), Number.MAX_SAFE_INTEGER)[0] ?? "";
}

/**
 * Notes the goodbye this bot's reply says to `to`, when the reply only closes the talk: no trade, errand, ask or village
 * move, and the talk is between the two of them. Any other line of this bot to `to` forgets an earlier note.
 */
export function noteLineSaid(host: ChatRoutingHost, decision: Pick<ChatDecision, "say" | "close" | "trade" | "errand" | "asksOf" | "village" | "join">, to: string, talkId: string | undefined): void {
  const budget = host.options.conversations?.budget;
  if (budget === undefined) return;
  const self = host.options.persona.username;
  budget.forgetGoodbye(self, to);
  const text = goodbyeText(decision.say);
  const current = host.talks?.current ?? null;
  const alone = current !== null && talkId !== undefined && current.id === talkId && isOnlyMember(current, self, to);
  // A village move or a word on living on the land is a question or an answer the other bot reads: never a bare goodbye.
  const bare = decision.close === true && decision.trade === undefined && decision.errand === undefined && decision.asksOf === undefined && decision.village === undefined && decision.join === undefined;
  if (bare && text !== "" && alone) budget.noteGoodbye(self, to, text);
}

/**
 * Whether `message` is the goodbye a bot noted to end the talk it is in: the text is the one noted, nothing else is in the
 * talk but the speaker, and nothing else holds them (a trade, a request, an order of theirs). Then the talk ends unanswered.
 */
export function endedByGoodbye(host: ChatRoutingHost, message: PlayerMessage): boolean {
  const budget = host.options.conversations?.budget;
  const talks = host.talks;
  if (budget === undefined || talks === null) return false;
  const self = host.options.persona.username;
  const speaker = message.username;
  if (!budget.takeGoodbye(speaker, self, goodbyeText(message.message))) return false;
  const current = talks.current;
  if (current === null || !isOnlyMember(current, self, speaker)) return false;
  if ((host.relations?.tradeOpenWith(speaker) ?? null) !== null) return false;
  if ((host.relations?.book.get(speaker)?.requests.length ?? 0) !== 0) return false;
  if (host.openOrdersOf(speaker) !== 0) return false;
  if (talks.carriesTradeWith(speaker)) return false;
  talks.end("goodbye", host.runSignal());
  host.options.log(`conversation: ${speaker} said goodbye: no answer`);
  return true;
}

/** Whether the talk's members besides `self` are exactly `name` (any case). */
function isOnlyMember(talk: Parameters<typeof othersIn>[0], self: string, name: string): boolean {
  const others = othersIn(talk, self);
  return others.length === 1 && same(others[0] ?? "", name);
}
