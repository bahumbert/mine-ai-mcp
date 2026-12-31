// Builds the character's relations, conversations and told places from what the agent gives them (a hand-off, the chat line, a memory), nothing more.
import type { Body } from "../body.ts";
import { ConversationController } from "../conversation/controller.ts";
import type { Inbox } from "../inbox.ts";
import type { ChatLine } from "../mind.ts";
import type { Memory } from "../memory.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { isMemberBot } from "../order-consent.ts";
import type { ProtectedArea } from "../runtime-regions.ts";
import { AgentRelations } from "../relations/agent-relations.ts";
import { describeLacks, describeShort } from "../relations/chat-trade.ts";
import type { Handoff } from "../relations/handoff.ts";
import { ToldPlaces, type PlaceHold } from "../relations/places.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { isListedAgent } from "../words-carry.ts";
import type { AgentOptions } from "./agent-options.ts";
import { rememberOwnLine } from "./chat-history.ts";
import type { TalkState } from "./chat-routing.ts";
import type { VillageController } from "../village/controller.ts";
import { objectiveWork, topWork } from "./stack.ts";
import type { Work } from "./work.ts";

/** What the relations and conversations are made from. */
export interface TalkSetupHost {
  readonly options: AgentOptions;
  readonly body: Body;
  readonly inbox: Inbox;
  readonly history: ChatLine[];
  readonly stack: readonly Work[];
  readonly state: TalkState;
  /** The bot's own protected areas, which its village members are read from. */
  ownAreas(): readonly ProtectedArea[];
  takeHandoff(handoff: Handoff): void;
  /** The requests on the stack asked by `name` (any case). */
  openOrdersOf(name: string): number;
  speak(text: string, since: undefined, to: readonly string[] | undefined, whisperTo: string | null, shout: boolean | undefined, place?: Position): Promise<void>;
  memorize(memory: Memory): Promise<boolean>;
}

/** The places told in trades (plan 2026-12-24-wild-trade Task 8a), with or without conversations. */
export interface TradePlaces {
  readonly places: ToldPlaces;
  /** What holds a place told with `name` now. */
  readonly live: (name: string) => PlaceHold;
  /** Says a line to all, ending with `place`; her chat history keeps it without. */
  readonly sayToAll: (line: string, place: Position) => Promise<void>;
}

/** What holds a place told with `name`: its trade or offer, its line to be read, the ask carried for it or my ask to anyone, or the talk on with it. */
function placeHold(host: TalkSetupHost, relations: AgentRelations | null, talks: ConversationController | null, name: string): PlaceHold {
  if ((relations?.tradeOpenWith(name) ?? null) !== null) return "open";
  const askingAnyone = host.options.tradeBoard?.askFrom(host.options.persona.username) !== undefined;
  if (host.inbox.hasFrom(name) || askingAnyone || talks?.carriesTradeWith(name) === true) return "asking";
  return talks?.holds(name) === true ? "talk" : null;
}

/**
 * The relations, the conversations and the told places, which the first two feed and hold. `makeVillage`: the village
 * part, made between the relations it reads and the conversations it speaks in; absent: none.
 */
export function createTalkParts(host: TalkSetupHost, makeVillage: (relations: AgentRelations | null) => VillageController | null = () => null): { readonly relations: AgentRelations | null; readonly village: VillageController | null; readonly talks: ConversationController | null; readonly tradePlaces: TradePlaces } {
  const places = new ToldPlaces();
  // The village reads each status of the relations poll: what it tells the board (who is in the game, the world age) stays
  // fresh while a step or a model call lasts.
  const relations = createRelations(host, places, (snapshot) => village?.saw(snapshot));
  const village = makeVillage(relations);
  const talks = createTalks(host, relations, places, village);
  const sayToAll = (line: string, place: Position): Promise<void> => host.speak(line, undefined, undefined, null, false, place);
  return { relations, village, talks, tradePlaces: { places, live: (name) => placeHold(host, relations, talks, name), sayToAll } };
}

/** Its relations and trades (spec 2026-10-19-relations-trading-design); null when `settings.relations.enabled` is false. */
function createRelations(host: TalkSetupHost, places: ToldPlaces, seen: (snapshot: BotSnapshot) => void): AgentRelations | null {
  const { options, state } = host;
  const { persona, localizedChat } = options;
  if (!persona.settings.relations.enabled) return null;
  return new AgentRelations({
    seen, persona, mind: options.mind, runtime: options.runtime, body: host.body, takeHandoff: (h) => host.takeHandoff(h),
    isAgent: (name) => isListedAgent(options.otherAgents, name),
    memberOf: (name) => isMemberBot(name, { persona, otherAgents: options.otherAgents.names(), areas: host.ownAreas() }),
    localized: localizedChat !== undefined,
    told: (name) => places.of(name),
    tellPlace: (name, at) => places.told(name, at),
    say: (line, place) => host.speak(line, undefined, undefined, null, false, place),
    hearingRange: localizedChat?.range ?? persona.settings.conversation.stayingDistance,
    isOnline: (name) => state.onlineNames.some((online) => online.toLowerCase() === name.toLowerCase()),
    waitingFrom: (name) => host.inbox.hasFrom(name),
    lacks: (inventory) => describeLacks([...(topWork(host.stack)?.wanted.keys() ?? [])], inventory ?? state.lastLook?.inventory ?? []),
    shortOfObjective: (inventory) => describeShort(objectiveWork(host.stack)?.wanted ?? new Map(), inventory),
    journal: (event) => options.journal?.(event), log: (line) => options.log(line),
    ...(options.tradeBoard !== undefined && { board: options.tradeBoard }),
    ...(options.chestBoard !== undefined && { chestBoard: options.chestBoard }),
    ...(options.villageBoard !== undefined && { villageBoard: options.villageBoard }),
    recordOwnWhisper: (text, to) => rememberOwnLine(host.history, persona.username, text, [to]),
    ...(options.obeyRandom !== undefined && { obeyRandom: options.obeyRandom }),
  });
}

/** Whether something stands open between her and `name`: a trade, an offer either way, or an order of theirs on the stack. */
function tradeOn(host: TalkSetupHost, relations: AgentRelations, name: string): boolean {
  return relations.tradeOpenWith(name) !== null || host.openOrdersOf(name) > 0;
}

/** Whether the trade with the bot `partner` is over since the wall time `sinceWallMs`, nothing left open. A player is not told a goodbye for a trade. */
function tradeOver(host: TalkSetupHost, relations: AgentRelations, partner: string, sinceWallMs: number): boolean {
  return relations.reachesAnyDistance(partner) && relations.trades.endedSince(partner, sinceWallMs) && !tradeOn(host, relations, partner);
}

/** Its conversations (spec 2026-10-18-conversations-design); null when the brain runs without them. */
function createTalks(host: TalkSetupHost, relations: AgentRelations | null, places: ToldPlaces, village: VillageController | null): ConversationController | null {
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
    ...(conversations.shutdown !== undefined && { shutdown: conversations.shutdown }),
    ...(village !== null && { village: village.talk }),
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
    isAgent: (name) => isListedAgent(options.otherAgents, name),
    ...(relations !== null && { relations: relations.forConversations(), offerWaitsFrom: (name) => relations.offerToRead(name) !== undefined, tradeOver: (partner, sinceWallMs) => tradeOver(host, relations, partner, sinceWallMs), tradeOn: (name) => tradeOn(host, relations, name) }),
  });
}
