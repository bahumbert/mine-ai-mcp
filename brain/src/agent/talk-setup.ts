// Builds the character's relations, conversations and told places from what the agent gives them (a hand-off, the chat line, a memory), nothing more.
import type { Body } from "../body.ts";
import { ConversationController } from "../conversation/controller.ts";
import type { Inbox } from "../inbox.ts";
import type { ChatLine } from "../mind.ts";
import type { Memory } from "../memory.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { AgentRelations } from "../relations/agent-relations.ts";
import { describeLacks } from "../relations/chat-trade.ts";
import type { Handoff } from "../relations/handoff.ts";
import { ToldPlaces, type PlaceHold } from "../relations/places.ts";
import type { Position } from "../runtime-client.ts";
import type { AgentOptions } from "./agent-options.ts";
import type { TalkState } from "./chat-routing.ts";
import { topWork } from "./stack.ts";
import type { Work } from "./work.ts";

/** What the relations and conversations are made from. */
export interface TalkSetupHost {
  readonly options: AgentOptions;
  readonly body: Body;
  readonly inbox: Inbox;
  readonly history: readonly ChatLine[];
  readonly stack: readonly Work[];
  readonly state: TalkState;
  takeHandoff(handoff: Handoff): void;
  speak(text: string, since: undefined, to: readonly string[] | undefined, whisperTo: string | null, shout: boolean | undefined, place?: Position): Promise<void>;
  memorize(memory: Memory): Promise<boolean>;
}

/** The places told in trades (plan 2026-12-24-wild-trade Task 8a), with or without conversations. */
export interface TradePlaces {
  readonly places: ToldPlaces;
  /** What holds a place told with `name` now. */
  readonly live: (name: string) => PlaceHold;
}

/** What holds a place told with `name`: its trade or offer, its line to be read or the ask carried for it, or the talk on with it. */
function placeHold(host: TalkSetupHost, relations: AgentRelations | null, talks: ConversationController | null, name: string): PlaceHold {
  if ((relations?.tradeOpenWith(name) ?? null) !== null) return "open";
  if (host.inbox.hasFrom(name) || talks?.carriesTradeWith(name) === true) return "asking";
  return talks?.holds(name) === true ? "talk" : null;
}

/** The relations, the conversations and the told places, which the first two feed and hold. */
export function createTalkParts(host: TalkSetupHost): { readonly relations: AgentRelations | null; readonly talks: ConversationController | null; readonly tradePlaces: TradePlaces } {
  const places = new ToldPlaces();
  const relations = createRelations(host, places);
  const talks = createTalks(host, relations, places);
  return { relations, talks, tradePlaces: { places, live: (name) => placeHold(host, relations, talks, name) } };
}

/** Whether `name` is one of the other bots of this brain (ignoring case); a player is never one. */
function isOtherBot(otherAgents: { names(): readonly string[] }, name: string): boolean {
  return otherAgents.names().some((other) => other.toLowerCase() === name.toLowerCase());
}

/** Its relations and trades (spec 2026-10-19-relations-trading-design); null when `settings.relations.enabled` is false. */
function createRelations(host: TalkSetupHost, places: ToldPlaces): AgentRelations | null {
  const { options, state } = host;
  const { persona, localizedChat } = options;
  if (!persona.settings.relations.enabled) return null;
  return new AgentRelations({
    persona, mind: options.mind, runtime: options.runtime, body: host.body, takeHandoff: (h) => host.takeHandoff(h),
    isAgent: (name) => isOtherBot(options.otherAgents, name),
    localized: localizedChat !== undefined,
    told: (name) => places.of(name),
    hearingRange: localizedChat?.range ?? persona.settings.conversation.stayingDistance,
    isOnline: (name) => state.onlineNames.some((online) => online.toLowerCase() === name.toLowerCase()),
    waitingFrom: (name) => host.inbox.hasFrom(name),
    lacks: (inventory) => describeLacks([...(topWork(host.stack)?.wanted.keys() ?? [])], inventory ?? state.lastLook?.inventory ?? []),
    journal: (event) => options.journal?.(event), log: (line) => options.log(line),
    ...(options.tradeBoard !== undefined && { board: options.tradeBoard }),
    ...(options.obeyRandom !== undefined && { obeyRandom: options.obeyRandom }),
  });
}

/** Its conversations (spec 2026-10-18-conversations-design); null when the brain runs without them. */
function createTalks(host: TalkSetupHost, relations: AgentRelations | null, places: ToldPlaces): ConversationController | null {
  const { options } = host;
  const { conversations, persona, localizedChat } = options;
  if (conversations === undefined) return null;
  return new ConversationController({
    self: persona.username,
    persona,
    mind: options.mind,
    budget: conversations.budget,
    modelFree: conversations.modelFree,
    ...(conversations.waitForModel !== undefined && { waitForModel: conversations.waitForModel }),
    talkRange: localizedChat?.range ?? persona.settings.conversation.stayingDistance,
    localized: localizedChat !== undefined,
    random: options.random ?? Math.random,
    now: monotonicNow, wallNow: () => Date.now(),
    speak: (text, to, whisperTo, shout, place) => {
      if (place !== undefined) for (const name of to) places.toldByMe(name, place);
      return host.speak(text, undefined, to, whisperTo, shout, place);
    },
    journal: (event) => options.journal?.(event),
    memorize: (talk) => host.memorize(talk),
    log: (line) => options.log(line),
    history: () => host.history,
    waitingFrom: (name) => host.inbox.hasFrom(name),
    isAgent: (name) => isOtherBot(options.otherAgents, name),
    ...(relations !== null && { relations: relations.forConversations() }),
  });
}
