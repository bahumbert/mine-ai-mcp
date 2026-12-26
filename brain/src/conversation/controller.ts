/** One character's conversation controller: the gates for opening a talk, its record and how it ends (spec 2026-10-18-conversations-design). */
import { namesWord } from "../llm-mind.ts";
import type { ChatLine, ConversationFacts, Nearby, OpeningDecision, OpeningInput } from "../mind.ts";
import { placedLine, withoutAnyPlaceSaid } from "../relations/places.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { openingFacts } from "../village/opening.ts";
import type { MoveTalk } from "../village/move-talk.ts";
import { sleepMs } from "../wall-timers.ts";
import { wordsCarryAnyDistance } from "../words-carry.ts";
import { ConversationBudget, fallbackGist, maxConversations } from "./budget.ts";
import { addressed, nearby, pastTalk, playersNear } from "./nearby.ts";
import { OpeningSlot, queuedOpening, type SlotNotices } from "./open-wait.ts";
import {
  addMembers, capReached, checkRange, closesTalk, ending, isListed, isMember, lineSaid, manhattan, openConversation, othersIn, same,
  type Conversation, type ConversationKind, type EndReason, type Limits,
} from "./state.ts";
import { TradeEndNotes } from "./trade-end.ts";
import type { CarriedIntent, ControllerDeps, ConversationEvent, ConversationMemory, ConversationRelations, OpenFacts, Talk, TalkEnd } from "./types.ts";

// Every name this module exported before its split stays importable from here.
export { ConversationBudget, maxConversations };
export type { ControllerDeps, ConversationEvent, ConversationMemory, ConversationRelations, OpenFacts };

/** How many partners' last talks are kept. */
const PARTNERS_KEPT = 5;
/** A social call waits this long for the partner to come within earshot (spec 2026-10-18-conversations-design). */
const CALL_WAIT_MS = 60_000;
/** A gist waits this long for a model slot before the fallback is written. */
const GIST_WAIT_MS = 120_000;
/** How often a deliberate opening looks again at what blocks it (real time). */
const OPEN_POLL_MS = 1_000;
/** How long a bot's own turn waits (real time) for a free model before it is skipped (plan 2026-12-23-collab-s1-move-in Task 9e). */
const OWN_TURN_WAIT_MS = 45_000;

/**
 * One character's conversation (spec 2026-10-18-conversations-design): the gates for opening one, its record, and how
 * it ends. It decides nothing about words: every line is written by the model; it only gates (distances, caps,
 * cooldowns, chance draws).
 */
export class ConversationController {
  private record: Conversation | null = null;
  /** Everyone who was a member at some point of the current record. */
  private touched = new Set<string>();
  /** The conversation slot of the record she opened; null for one another opened. */
  private slot: OpeningSlot | null = null;
  /** The current conversation's lines, hers and its members', in the order they were said (the last `gistLines`), for its gist. */
  private lines: ChatLine[] = [];
  /** Her latest line of the chat history that {@link said} kept, so one line is kept once. */
  private lastOwnKept: ChatLine | null = null;
  private lastCheckAt: number | null = null;
  private readonly cooldownFrom = new Map<string, number>();
  /** The latest talk with each partner (lower case), at most {@link PARTNERS_KEPT} partners. */
  private readonly talks = new Map<string, Talk>();
  /** How the latest talk each partner (lower case) was in ended, noted as it ends (the {@link Talk} waits for its gist). */
  private readonly ends = new Map<string, TalkEnd>();
  private readonly pending = new Set<Promise<void>>();
  private readonly limits: Limits;
  /** The trade a routine came to ask for: shown to her chat calls in a talk with its partner until a line asks it. */
  private carried: CarriedIntent | null = null;
  /** When a trade ask was last said to each partner (lower case), kept for the bot's life. */
  private readonly askedAt = new Map<string, number>();
  /** Why the last {@link openSocial} that returned false was blocked (null: it was not). */
  private refusal: string | null = null;
  /** How many of her lines the talk has had said to it (by {@link said}): a turn that finds a new one during its call says nothing. */
  private saidCount = 0;
  /** Whether the last {@link openSocial} put an invitation to the village's vote instead of saying it. */
  private putToVote = false;
  /** The budget's note sequence when the current record began: a note after it is a new opening. */
  private startSeq = 0;
  /** Lower-case names whose line the current record kept (what {@link end} closes for them). */
  private spoke = new Set<string>();
  /** Lower-case names her own opening of the current record spoke to. */
  private openedTo = new Set<string>();
  /** Whether she said a line in the current record: with a partner's line too, it was a talk with them. */
  private iSpoke = false;
  /** Partners whose talk this controller ended as a closing one: their next line does not open a record until it was quiet for `silenceSeconds`, unless they noted an opening or an offer of theirs waits. */
  private readonly closed = new Map<string, { at: number; startSeq: number; readonly offerLineUsed: boolean }>();
  /** The closed partner (lower case) whose offer line opened the current record: when this talk closes too, no other gets through. */
  private offerTalkWith: string | null = null;
  private readonly tradeEnds: TradeEndNotes;

  constructor(private readonly deps: ControllerDeps) {
    this.limits = { ...deps.persona.settings.conversation, talkRange: deps.talkRange };
    this.tradeEnds = new TradeEndNotes(deps.self, deps.tradeOver ?? (() => false), deps.tradeOn ?? (() => false));
  }

  get current(): Conversation | null {
    return this.record;
  }

  /** Resolves when every conversation that ended has been journaled and remembered (its gist may take a model call). */
  async finished(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  isMember(name: string): boolean {
    return this.record !== null && isMember(this.record, name);
  }

  /**
   * Whether the talk on is one with `name`: a member, and for one words carry to, one that spoke or her opening spoke to
   * (a bot only named in another's talk has been told nothing).
   */
  holds(name: string): boolean {
    return this.isMember(name) && (!this.wordsCarryTo(name) || this.engaged(name));
  }

  /** Whether `name` said a line in the talk on. */
  hasSpoken(name: string): boolean {
    return this.record !== null && this.spoke.has(name.toLowerCase());
  }

  private engaged(name: string): boolean {
    return this.spoke.has(name.toLowerCase()) || this.openedTo.has(name.toLowerCase());
  }

  /** Whether words reach `name` at any distance ({@link wordsCarryAnyDistance}). */
  wordsCarryTo(name: string): boolean {
    return wordsCarryAnyDistance(this.deps, name);
  }

  /** The latest talk with `name` (gist, else topic), or null when there was none; `endedAt` is a wall time. */
  lastTalk(name: string): { readonly topic: string; readonly gist: string; readonly endedAt: number } | null {
    const talk = this.talks.get(name.toLowerCase());
    return talk === undefined ? null : { topic: talk.topic, gist: talk.gist, endedAt: talk.endedAt };
  }

  /** How the latest talk `name` spoke in, or her opening spoke to them, ended; null when none has. */
  lastEnd(name: string): TalkEnd | null {
    return this.ends.get(name.toLowerCase()) ?? null;
  }

  /** A routine carries a trade intent for `partner`: any talk with them shows it to her chat calls until a line asks it. One at a time. */
  carryIntent(partner: string, intent: NonNullable<OpeningInput["intent"]>): void {
    this.carried = { partner, intent, carriedAt: this.deps.now(), shown: false };
  }

  releaseIntent(): void {
    this.carried = null;
  }

  /** Whether a routine carries a trade intent for `name`, asked already or not. */
  carriesTradeWith(name: string): boolean {
    return this.carried !== null && same(this.carried.partner, name);
  }

  /** A trade ask was said to `partner` at or after `since` (a monotonic reading). */
  askedSince(partner: string, since: number): boolean {
    return (this.askedAt.get(partner.toLowerCase()) ?? -Infinity) >= since;
  }

  /** The carried intent, while the current talk is with its partner and it was not asked since it was carried. */
  private pendingIntent(): CarriedIntent | null {
    const carried = this.carried;
    if (carried === null || !this.isMember(carried.partner) || this.askedSince(carried.partner, carried.carriedAt)) return null;
    return carried;
  }

  facts(): ConversationFacts | undefined {
    const c = this.record;
    if (c === null) return undefined;
    const now = this.deps.now();
    const wallNow = this.deps.wallNow();
    const others = othersIn(c, this.deps.self);
    const gists = new Set<Talk>();
    for (const name of others) {
      const talk = this.talks.get(name.toLowerCase());
      if (talk !== undefined) gists.add(talk);
    }
    const pending = this.pendingIntent();
    if (pending !== null) pending.shown = true;
    const tradeOver = this.tradeEnds.goodbyeDue(c) && pending === null;
    return {
      kind: c.kind, others, opener: c.opener, topic: c.topic, planned: c.planned, lines: c.lines, minutes: Math.round((now - c.startedAt) / 6_000) / 10,
      iAmOpener: same(c.opener, this.deps.self), sayGoodbye: capReached(c, this.limits, now) || tradeOver, lastGists: [...gists].map((talk) => pastTalk(talk, wallNow)),
      ...(pending !== null && { intent: { ...pending.intent, partner: pending.partner } }),
    };
  }

  /** Seeds the past talks from the memory read at start, newest first. */
  recalled(talks: readonly { readonly members: readonly string[]; readonly topic: string; readonly gist: string; readonly endedAt: string }[]): void {
    for (const talk of [...talks].reverse()) {
      const endedAt = Date.parse(talk.endedAt);
      this.remember({ with: talk.members, topic: talk.topic, gist: talk.gist, endedAt: Number.isNaN(endedAt) ? 0 : endedAt });
    }
  }

  async tick(snapshot: BotSnapshot, signal: AbortSignal): Promise<void> {
    const c = this.record;
    if (c === null) return;
    const now = this.deps.now();
    // A bot only named by someone's line is not in the talk yet: the range rule holds for it until it speaks.
    const inTalk = (name: string): boolean => this.wordsCarryTo(name) && this.engaged(name);
    for (const member of checkRange(c, this.deps.self, snapshot.position, snapshot.players, this.limits, now, inTalk)) {
      this.deps.log(`conversation: ${member} left (out of range)`);
      this.journal("left", c, { member, why: "out of range" });
    }
    this.tradeEnds.goodbyeDue(c); // a look between her chat calls: the lines after a trade's end count from here
    const reason = ending(c, this.deps.self, this.limits, now);
    if (reason !== null && !(reason === "silence" && this.awaitedLineWaits(c, now))) this.end(reason, signal);
  }

  /**
   * Whether the answer a trade ask waits for is on its way: a line of the carried partner, one words carry to, waits to
   * be read or is being decided. Never past the talk's caps, so a talk cannot stay on for ever.
   */
  private awaitedLineWaits(c: Conversation, now: number): boolean {
    const partner = this.carried?.partner;
    if (partner === undefined || !this.wordsCarryTo(partner) || !isMember(c, partner) || capReached(c, this.limits, now)) return false;
    return this.deps.waitingFrom?.(partner) === true;
  }

  /** A chance opening: only when every code gate passes, then the chance draw, then one model call. */
  async maybeOpen(o: OpenFacts & { readonly busy: boolean }, signal: AbortSignal): Promise<boolean> {
    if (this.record !== null || o.busy || !this.deps.modelFree()) return false;
    const now = this.deps.now();
    const { checkEverySeconds, sociability } = this.limits;
    if (this.lastCheckAt !== null && now - this.lastCheckAt < checkEverySeconds * 1_000) return false;
    this.lastCheckAt = now;
    const near = this.openingCandidates(o.snapshot, now);
    if (near.length === 0) return false;
    const draw = this.deps.random();
    this.deps.log(`conversation: chance ${sociability.toFixed(2)} drew ${draw < sociability ? "yes" : "no"}`);
    if (draw >= sociability) return false;
    const slot = new OpeningSlot(this.deps.budget);
    if (!slot.take()) return false;
    const wallNow = this.deps.wallNow();
    return this.open("chance", near.map((player) => nearby(this.talks, player.username, player.distance, wallNow)), { ...o, slot }, false, null, signal);
  }

  /**
   * Whether a move can be proposed to `partner` by a whisper that reaches any distance: a village is there, the opening
   * is not a trade, and the village has a proposable move for them (plan 2026-12-23-collab-s1-move-in Task 9c).
   */
  mayPropose(partner: string, o: OpenFacts): boolean {
    const village = this.deps.village;
    return village !== undefined && o.intent === undefined && openingFacts([partner], o.snapshot, village) !== undefined;
  }

  /**
   * Who a chance opening may speak to, among the players in view whose pair is not resting: those within
   * `openingDistance`, else the nearest one that words carry to.
   */
  private openingCandidates(snapshot: BotSnapshot, now: number): { readonly username: string; readonly distance: number }[] {
    const { openingDistance, pairCooldownMinutes } = this.limits;
    const rested = playersNear(snapshot, this.deps.self, Infinity)
      .filter((player) => now - (this.cooldownFrom.get(player.username.toLowerCase()) ?? -Infinity) >= pairCooldownMinutes * 60_000);
    const near = rested.filter((player) => player.distance <= openingDistance);
    if (near.length > 0) return near;
    return rested.filter((player) => this.wordsCarryTo(player.username)).sort((a, b) => a.distance - b.distance).slice(0, 1);
  }

  /** Why the last deliberate opening that returned false did: `model busy`, `conversation limit`, `in a talk with <names>`, a failed call or a talk that began; null when the model had nothing to say. */
  get openRefusal(): string | null {
    return this.refusal;
  }

  /** Whether the last deliberate opening that returned false put an invitation to the village's vote: done, not failed. */
  get openPutToVote(): boolean {
    return this.putToVote;
  }

  /**
   * A deliberate opening (the socialising and trading activities): no chance draw, no cooldown. It waits up to `waitMs`
   * of real time (`performance.now`) for what blocks it (the bot's own talk, a full conversation cap, and in the model
   * queue a model slot: the call is queued at once, spec of T10 2026-12-25, and takes its conversation slot only when
   * granted), then leaves the reason missing last in {@link openRefusal}. With no wait, a model that is not free refuses it
   * at once.
   */
  async openSocial(partner: string, partnerPosition: Position | null, o: OpenFacts, signal: AbortSignal, waitMs = 0): Promise<boolean> {
    this.putToVote = false;
    const deadline = performance.now() + waitMs;
    const pollMs = this.deps.openPollMs ?? OPEN_POLL_MS;
    for (;;) {
      this.refusal = null; // each turn's own: a called-off opening may have left one
      if (signal.aborted) return false;
      if (o.takesOver !== true && this.holds(partner)) return true;
      if (o.takesOver === true && this.isMember(partner)) this.end("taken_over", signal);
      const slot = new OpeningSlot(this.deps.budget);
      const blocked = this.openBlocker(waitMs > 0, slot);
      const left = deadline - performance.now();
      if (blocked !== null) {
        if (left <= 0) return this.refuse(partner, blocked);
        await sleepMs(Math.min(left, pollMs), signal).catch(() => undefined);
        continue;
      }
      if (waitMs <= 0) return this.openDeliberate(partner, partnerPosition, { ...o, slot }, signal);
      // An opening that takes over is not called off by a talk with its partner: it ends that talk when it is said.
      const talkOn = (): boolean => this.record !== null && !(o.takesOver === true && this.isMember(partner));
      const queued = await queuedOpening({ ms: left, pollMs, talkOn, slot, signal }, (stop, notices) => this.openDeliberate(partner, partnerPosition, { ...o, slot, notices }, stop));
      // The partner may have spoken while the call waited or ran: it is their talk now.
      if (queued.opened || (o.takesOver !== true && this.holds(partner))) return true;
      if (queued.calledOff === "no model slot") return this.refuse(partner, "model busy");
      if (queued.calledOff === null) return false;
    }
  }

  /** Leaves why a deliberate opening was blocked in {@link openRefusal}. */
  private refuse(partner: string, why: string): false {
    this.refusal = why;
    this.deps.log(`conversation: opening to ${partner} refused: ${why}`);
    return false;
  }

  /** The opening call of a deliberate opening; `notices`: told by the model queue about its model slot. */
  private openDeliberate(partner: string, partnerPosition: Position | null, o: OpenFacts & { readonly slot: OpeningSlot; readonly notices?: SlotNotices }, signal: AbortSignal): Promise<boolean> {
    const wallNow = this.deps.wallNow();
    const away = partnerPosition === null ? null : manhattan(o.snapshot.position, partnerPosition);
    // An online partner words carry to is spoken to from here, however far: there is nothing to call it over for.
    const calling = !(this.wordsCarryTo(partner) && isListed(o.snapshot, partner)) && (away === null || away > this.limits.talkRange);
    const near = [nearby(this.talks, partner, calling ? null : away, wallNow)];
    const fromHere = this.heldFromHere(o.snapshot, partner, o.intent !== undefined);
    return this.open("social", near, { ...o, fromHere }, calling, partner, signal);
  }

  /**
   * Whether a talk with `partner` is held from where the bot stands, with no walk, call wait or follow: words carry to it
   * and it is online, and it is farther than the talk range or out of sight, or she came to trade (nobody walks before a deal).
   */
  heldFromHere(snapshot: BotSnapshot, partner: string, trading: boolean): boolean {
    if (!this.wordsCarryTo(partner) || !isListed(snapshot, partner)) return false;
    const position = snapshot.players.find((player) => same(player.username, partner))?.position ?? null;
    return trading || position === null || manhattan(snapshot.position, position) > this.limits.talkRange;
  }

  /**
   * What stops a deliberate opening now, null when nothing does. A `queued` one waits for the model in the model queue,
   * not here, and takes its conversation slot when granted; any other takes it now.
   */
  private openBlocker(queued: boolean, slot: OpeningSlot): string | null {
    if (this.record !== null) return `in a talk with ${othersIn(this.record, this.deps.self).join(", ")}`;
    if (queued) return slot.free ? null : "conversation limit";
    if (!this.deps.modelFree()) return "model busy";
    return slot.take() ? null : "conversation limit";
  }

  /** Sleeps `ms` of real time, or waits that long for a model slot; ends early on abort. */
  private async pauseWithin(ms: number, forModel: boolean, signal: AbortSignal): Promise<void> {
    const started = performance.now();
    if (forModel && this.deps.waitForModel !== undefined && (await this.slotWithin(ms, signal))) return;
    // A wait that failed early must not turn the loop into a spin.
    await sleepMs(Math.max(0, ms - (performance.now() - started)), signal).catch(() => undefined);
  }

  /**
   * The opening call's input for `near`, which `open` and the bot's own turn both ask with (one builder, no second copy).
   * A move can be proposed to one of the near, unless the opening trades: its facts are the call's, and the partner it names is the one the board answers.
   * `notices`: told by the model queue about the call's model slot (a queued deliberate opening).
   */
  private openingInput(kind: ConversationKind, near: readonly Nearby[], o: OpenFacts & { readonly fromHere?: boolean; readonly notices?: SlotNotices }, calling: boolean): { readonly input: OpeningInput & SlotNotices; readonly shown: ReturnType<typeof openingFacts> } {
    const village = this.deps.village;
    const shown = village !== undefined && o.intent === undefined ? openingFacts(near.map((n) => n.username), o.snapshot, village) : undefined;
    const input: OpeningInput & SlotNotices = {
      persona: this.deps.persona, kind, near, activity: o.activity, lately: o.lately, lastFailed: o.lastFailed, calling,
      ...(o.fromHere === true && { fromHere: true }),
      ...(o.intent !== undefined && { intent: o.intent }),
      ...(shown !== undefined && { village: { facts: shown.facts } }),
      ...(this.deps.relations !== undefined && { relations: this.deps.relations.openingLines(near.map((n) => n.username)) }),
      ...o.notices,
    };
    return { input, shown };
  }

  /**
   * The bot's own turn in a talk with `partner`, once they are near and a move can be proposed to them (plan
   * 2026-12-23-collab-s1-move-in Task 9e): one opening call beside them, with the lines said so far. `called`: this run
   * called them over. Said only when the answer names them and nothing else was said in the talk meanwhile; nothing is
   * said otherwise, and the reason is logged. No record, journal entry or budget slot is made.
   */
  async ownTurn(partner: string, position: Position, o: OpenFacts, called: boolean, signal: AbortSignal): Promise<void> {
    const c = this.record;
    if (c === null || !isMember(c, partner) || !this.mayPropose(partner, o)) return;
    const { deps } = this;
    const silent = (reason: string): void => deps.log(`conversation: own turn: nothing said (${reason})`);
    // A turn is not a silence: the talk's clock restarts now, and again before the call, so a slow model or wait does not end it.
    c.lastLineAt = deps.now();
    const deadline = performance.now() + OWN_TURN_WAIT_MS;
    while (!deps.modelFree()) {
      if (signal.aborted) return silent("aborted");
      if (this.record !== c) return silent("the talk ended");
      const left = deadline - performance.now();
      if (left <= 0) return silent("model busy");
      await this.pauseWithin(Math.min(left, deps.openPollMs ?? OPEN_POLL_MS), true, signal);
    }
    if (signal.aborted) return silent("aborted");
    if (this.record !== c) return silent("the talk ended");
    c.lastLineAt = deps.now();
    const wallNow = deps.wallNow();
    const near = [nearby(this.talks, partner, manhattan(o.snapshot.position, position), wallNow)];
    const { input, shown } = this.openingInput("social", near, o, false);
    const spokenBefore = this.saidCount;
    let decision: OpeningDecision;
    try {
      decision = await deps.mind.openConversation({ ...input, ...(called && { called: true as const }), said: this.lines.map(({ speaker, text }) => ({ speaker, text })) }, signal);
    } catch {
      return silent("the call failed");
    }
    const now = deps.now();
    deps.log(`conversation: own turn answer open=${decision.open} village=${decision.village?.action ?? "null"} say=${JSON.stringify(decision.say)}`);
    if (signal.aborted) return silent("aborted");
    if (this.record !== c) return silent("the talk ended");
    if (this.saidCount !== spokenBefore) return silent("the talk was said in during the call");
    if (!this.mayPropose(partner, o)) return silent("no move can be proposed");
    if (!decision.open) return silent("open is false");
    if (decision.say === "" || !namesWord(decision.say, partner)) return silent("the line does not name them");
    const village = deps.village;
    if (shown !== undefined && village !== undefined && decision.village !== undefined) {
      const line = village.speaking({ say: decision.say, route: "talk", request: "", village: decision.village }, partner, undefined, o.snapshot);
      // Voters asked instead: the friend hears nothing beside it, and the talk goes on (collaboration S4).
      if (!line.whisper) return silent(line.asking !== undefined ? "the proposal went to the vote" : "the proposal was not whispered");
      this.keep(this.deps.self, line.say, wallNow);
      lineSaid(c, now);
      this.iSpoke = true;
      deps.speak(line.say, [partner], partner, false).catch(() => undefined);
      return;
    }
    this.keep(this.deps.self, decision.say, wallNow);
    lineSaid(c, now);
    this.iSpoke = true;
    const said = deps.speak(decision.say, [partner], c.whisper ? partner : null, false);
    const asked = (decision.asksOf ?? []).filter((name) => same(name, partner));
    if (asked.length > 0) void said.then(() => deps.relations?.asked(asked, decision.asksWhat ?? "something", o.snapshot, decision.say), () => undefined);
  }

  private async open(kind: ConversationKind, near: readonly Nearby[], o: OpenFacts & { readonly slot: OpeningSlot; readonly fromHere?: boolean; readonly notices?: SlotNotices }, calling: boolean, partner: string | null, signal: AbortSignal): Promise<boolean> {
    let decision: OpeningDecision;
    const village = this.deps.village;
    const { input, shown } = this.openingInput(kind, near, o, calling);
    try {
      decision = await this.deps.mind.openConversation(input, signal);
    } catch (error) {
      o.slot.release();
      if (partner !== null && !signal.aborted) this.refusal = "my opening line could not be written";
      this.deps.log(`conversation: opening call failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    const now = this.deps.now();
    const wallNow = this.deps.wallNow();
    if (kind === "chance" && !decision.open) this.restFarPairs(near, now);
    // Only the names the line holds hear it as spoken to them (a favour of ADR-017's name rule).
    const to = (partner !== null ? [partner] : addressed(decision.to, o.snapshot, this.deps.self, near.map((n) => n.username))).filter((name) => namesWord(decision.say, name));
    this.deps.log(`conversation: opening answer open=${decision.open} to=${to.join(",")} length=${decision.length} say=${JSON.stringify(decision.say)}`);
    // A line heard while the model thought may have opened one already: it is the conversation now, unless this one takes over.
    if (o.takesOver === true && decision.open && decision.say !== "" && to.length > 0 && this.record !== null && isMember(this.record, to[0]!)) this.end("taken_over", signal);
    if (!decision.open || decision.say === "" || to.length === 0 || this.record !== null) {
      if (decision.open && decision.say !== "" && to.length === 0) this.deps.log("conversation: opening names nobody it is for");
      if (partner !== null && decision.open && decision.say !== "" && to.length > 0 && this.record !== null) this.refusal = `a talk with ${othersIn(this.record, this.deps.self).join(", ")} began`;
      o.slot.release();
      return false;
    }
    // A call that was told of no grant took none yet: the cap holds here too.
    if (!o.slot.take()) return this.refuse(to.join(", "), "conversation limit");
    if (shown !== undefined && village !== undefined && decision.village !== undefined && to.some((name) => same(name, shown.partner))) {
      return this.openProposal(decision, shown.partner, village, o.snapshot, kind, o.slot, now, wallNow);
    }
    // A friend the village votes on inviting hears nothing of this bot meanwhile, a plain line included (collaboration S4).
    const held = village?.underVote(to);
    if (held !== undefined) {
      this.refusal = `the line was not sent: your village is still voting on inviting ${held}`;
      o.slot.release();
      return false;
    }
    const waitUntil = calling ? now + CALL_WAIT_MS : undefined;
    const c = openConversation({
      self: this.deps.self, opener: this.deps.self, kind, members: to, topic: decision.topic, planned: decision.length, whisper: false, now, wallNow,
      ...(waitUntil !== undefined && { waitUntil }),
    });
    this.begin(c, o.slot);
    this.openedTo = new Set(to.map((name) => name.toLowerCase()));
    this.iSpoke = true;
    this.deps.budget.noteOpening(this.deps.self, to);
    const line = this.openingLine(decision.say, to, o.snapshot.position);
    this.keep(this.deps.self, line.text, wallNow);
    lineSaid(c, now);
    const said = this.deps.speak(line.text, to, null, calling && this.deps.localized === true, line.place);
    const asked = (decision.asksOf ?? []).filter((name) => to.some((heard) => same(heard, name)));
    // Stamped when the line is sent, not when it is decided: a line heard while it was typed is no answer. A say that failed asks nothing. Kept without its places: a bot's answer names it so.
    const kept = to.some((name) => this.wordsCarryTo(name)) ? withoutAnyPlaceSaid(decision.say) : decision.say;
    if (asked.length > 0) void said.then(() => this.deps.relations?.asked(asked, decision.asksWhat ?? "something", o.snapshot, kept), () => undefined);
    if (o.intent !== undefined && partner !== null) this.askedAt.set(partner.toLowerCase(), now);
    this.journal("opened", c, { conversationKind: kind, topic: c.topic, planned: c.planned });
    return true;
  }

  /** Her opening line as it goes to `to`: one that asks a bot for the carried trade ends with her place `at`. */
  private openingLine(say: string, to: readonly string[], at: Position): ReturnType<typeof placedLine> {
    const bots = to.filter((name) => this.wordsCarryTo(name));
    return placedLine(say, { bot: bots.length > 0, trade: bots.some((name) => this.carriesTradeWith(name)) }, at);
  }

  /**
   * A "no" about a bot beyond `openingDistance` rests that pair as a talk would: such a bot stays in view for minutes,
   * and would be asked about again at every check.
   */
  private restFarPairs(asked: readonly Nearby[], now: number): void {
    for (const { username, distance } of asked) {
      if (distance !== null && distance > this.limits.openingDistance) this.cooldownFrom.set(username.toLowerCase(), now);
    }
  }

  /**
   * An opening that proposes a move to its partner: the board decides the line. Refused (not said, or not whispered), the
   * opening is not made and its conversation slot is given back; said, it is a whisper to the partner, and the record is opened.
   */
  private openProposal(decision: OpeningDecision, partner: string, village: Pick<MoveTalk, "speaking">, snapshot: BotSnapshot, kind: ConversationKind, slot: OpeningSlot, now: number, wallNow: number): boolean {
    const line = village.speaking({ say: decision.say, route: "talk", request: "", village: decision.village }, partner, undefined, snapshot);
    if (!line.whisper) {
      // With voters being asked, it is an invitation put to the village, not one that failed (collaboration S4).
      this.putToVote = line.asking !== undefined;
      this.refusal = this.putToVote ? null : "the proposal to live together was not sent";
      slot.release();
      return false;
    }
    const c = openConversation({
      self: this.deps.self, opener: this.deps.self, kind, members: [partner], topic: decision.topic, planned: decision.length, whisper: true, now, wallNow,
    });
    this.begin(c, slot);
    this.openedTo = new Set([partner.toLowerCase()]);
    this.iSpoke = true;
    this.deps.budget.noteOpening(this.deps.self, [partner]);
    this.keep(this.deps.self, line.say, wallNow);
    lineSaid(c, now);
    this.deps.speak(line.say, [partner], partner, false).catch(() => undefined);
    this.journal("opened", c, { conversationKind: kind, topic: c.topic, planned: c.planned });
    return true;
  }

  /**
   * A line another character or player said, with the names it holds as words; `near`: a player within talk range (their
   * nameless line joins); `far`: who is known to be beyond talk range. A server without Localized Chat carries every line
   * to everyone: a far speaker joins only by naming her, and a far name joins nothing (live t27o: two camps 90 blocks apart in one talk).
   */
  heard(speaker: string, text: string, named: readonly string[], channel: "chat" | "whisper", near = false, far: (name: string) => boolean = () => false): void {
    const { self } = this.deps;
    if (same(speaker, self)) return;
    const now = this.deps.now();
    const wallNow = this.deps.wallNow();
    const c = this.record;
    const namesHer = named.some((name) => same(name, self));
    const around = named.filter((name) => !far(name));
    if (c === null) {
      if (!namesHer) return;
      const after = this.admitAfterClosedTalk(speaker, now);
      if (after === "refused") return;
      const opened = openConversation({ self, opener: speaker, kind: "chance", members: around, topic: "", planned: null, whisper: channel === "whisper", now, wallNow });
      this.begin(opened, null);
      if (after === "offer") this.offerTalkWith = speaker.toLowerCase();
      this.spoke.add(speaker.toLowerCase());
      this.keep(speaker, text, wallNow);
      lineSaid(opened, now);
      this.journal("opened", opened, { conversationKind: "chance", topic: "", planned: null });
      return;
    }
    // Two characters opened to each other at once: one conversation. The later username takes the other as opener.
    // Their line on our call or our whispered proposal answers it, it is not a second opening: its caller keeps the record.
    if (c.opener === self && this.slot !== null && c.lines === 1 && c.waitUntil === null && !c.whisper && isMember(c, speaker) && namesHer && speaker.toLowerCase() < self.toLowerCase()) {
      this.deps.log(`conversation: ${speaker} opened to me at the same time, so they are the opener`);
      c.opener = speaker;
      c.planned = null;
      c.topic = "";
      this.slot.release();
      this.slot = null;
    }
    if (!isMember(c, speaker)) {
      if (!namesHer && !near && (far(speaker) || !named.some((name) => isMember(c, name)))) return;
      addMembers(c, [speaker]);
      this.touched.add(speaker);
      this.journal("joined", c, { member: speaker, why: "spoke to the conversation" });
    }
    this.spoke.add(speaker.toLowerCase());
    this.keep(speaker, text, wallNow);
    lineSaid(c, now);
    for (const member of addMembers(c, around)) {
      this.touched.add(member);
      this.journal("joined", c, { member, why: `named by ${speaker}` });
    }
  }

  /**
   * `speaker`'s next line carries a question of theirs to her (a village offer, ask, need or vote): the talk this
   * controller closed with them does not keep it from opening one ({@link admitAfterClosedTalk}).
   */
  forgetGoodbye(speaker: string): void {
    this.closed.delete(speaker.toLowerCase());
  }

  /**
   * Her own line in the conversation: a goodbye ends it, and so does a line after the cap told her to say goodbye. A
   * carried ask shown to her counts as said only when `carriesAsk` holds for its partner: her reply asks them.
   */
  said(close: boolean, answering?: string | null, signal?: AbortSignal, carriesAsk: (partner: string) => boolean = () => false): void {
    this.saidCount += 1;
    const c = this.record;
    if (c === null) return;
    const now = this.deps.now();
    const afterCap = capReached(c, this.limits, now);
    const asked = this.pendingIntent();
    // In a group talk only a line answering the carried partner speaks to them; in a talk of two any line does.
    const toPartner = asked !== null && (c.members.length <= 2 || (answering != null && same(answering, asked.partner)));
    if (asked?.shown === true && toPartner && carriesAsk(asked.partner)) {
      this.askedAt.set(asked.partner.toLowerCase(), now);
      this.deps.budget.noteOpening(this.deps.self, [asked.partner]);
    }
    this.keepOwnLine(c);
    lineSaid(c, now);
    this.iSpoke = true;
    if (close) this.end("goodbye", signal);
    else if (afterCap) this.end("cap", signal);
  }

  /**
   * Ends the conversation once; the gist is asked of the model when it has a free slot (waiting for one for a while), else it is {@link fallbackGist}.
   * `unsaid`: her line was to close it and nothing was said, so no goodbye holds back a partner's next line.
   */
  end(reason: EndReason, signal?: AbortSignal, o: { readonly unsaid?: true } = {}): void {
    const c = this.record;
    if (c === null) return;
    const now = this.deps.now();
    const endedWall = this.deps.wallNow();
    const { self } = this.deps;
    this.record = null;
    this.slot?.release();
    this.slot = null;
    const everyone = [...this.touched];
    this.touched = new Set();
    this.noteTalked(everyone);
    for (const name of everyone) {
      if (same(name, self)) continue;
      const key = name.toLowerCase();
      this.cooldownFrom.set(key, now);
      const answered = this.spoke.has(key);
      // A bot only named in a talk was asked nothing: it has left nothing unanswered.
      if (answered || this.openedTo.has(key)) this.ends.set(key, { reason, answered, endedAt: endedWall });
    }
    // Her lines alone, to bots that never said one: there is nothing to sum up, so no gist call.
    const unanswered = this.iSpoke && everyone.every((name) => same(name, self) || (!this.spoke.has(name.toLowerCase()) && this.wordsCarryTo(name)));
    if (o.unsaid !== true && closesTalk(reason, c)) for (const name of this.spoke) this.closed.set(name, { at: now, startSeq: this.startSeq, offerLineUsed: name === this.offerTalkWith });
    const others = (othersIn(c, self).length > 0 ? c.members : everyone).filter((name) => !same(name, self));
    const lines = this.lines;
    this.lines = [];
    /** Journals and remembers the talk; resolves once the memory is saved (a failed save is logged, never thrown). */
    const finish = (gist: string): Promise<void> => {
      this.deps.log(`conversation: ended ${reason} after ${c.lines} lines`);
      this.journal("ended", c, { reason, lines: c.lines, minutes: Math.round((now - c.startedAt) / 6_000) / 10, gist });
      const saved = this.deps.memorize({ kind: "conversation", talk: { id: c.id, members: others, topic: c.topic, gist, endedAt: new Date(endedWall).toISOString(), reason } });
      if (gist !== "" || c.topic !== "") this.remember({ with: others, topic: c.topic, gist, endedAt: endedWall });
      return Promise.resolve(saved).then(() => undefined, (error: unknown) => this.deps.log(`conversation: could not save the talk: ${String(error)}`));
    };
    const fallback = fallbackGist(c.topic, lines.filter((line) => !same(line.speaker, self)), others);
    const stop = signal ?? new AbortController().signal;
    const { relations } = this.deps;
    const sumUp = (): Promise<void> => this.deps.mind.sumUpConversation({ persona: this.deps.persona, others, topic: c.topic, lines, ...(relations !== undefined && { relations: relations.blocksFor(others) }) }, stop)
      .then(({ gist, partners }) => {
        const saved = finish(gist === "" ? fallback : gist);
        if (partners.length > 0) relations?.ended(partners);
        return saved;
      }, () => finish(fallback));
    let task: Promise<void>;
    // A talk with no line, her lines alone to bots that never said one, or one ended by an aborted signal (a takeover), keeps the fallback gist: no model call.
    if (c.lines === 0 || unanswered || stop.aborted) task = finish(fallback);
    else if (this.deps.modelFree()) task = sumUp();
    else if (this.deps.waitForModel === undefined) task = finish(fallback);
    else task = this.slotWithin(GIST_WAIT_MS, stop).then((free) => (free ? sumUp() : finish(fallback)));
    this.trackPending(task);
  }

  /** Makes `finished()` wait for a conversation's last steps (its gist, its save) until they are done. */
  private trackPending(task: Promise<void>): void {
    const tracked = task.finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }

  /** Whether a model slot came free within `ms`; false on time-out, abort or a failed wait. */
  private slotWithin(ms: number, signal: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      if (signal.aborted) return resolve(false);
      const onAbort = (): void => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
      this.deps.waitForModel!(ms, signal).then(resolve, () => resolve(false)).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  /** Her line just said in the conversation: the agent writes it to the chat history before it calls {@link said}. The history's line times are wall times: compared with the talk's wall start. */
  private keepOwnLine(c: Conversation): void {
    const mine = this.deps.history().findLast((line) => same(line.speaker, this.deps.self));
    if (mine === undefined || mine === this.lastOwnKept || (mine.at !== undefined && mine.at < c.startedWall)) return;
    this.lastOwnKept = mine;
    this.keep(mine.speaker, mine.text, mine.at ?? this.deps.wallNow());
  }

  /** Keeps a line of the current conversation (`at`: wall time, as the chat history's lines have), at most `gistLines` of them. */
  private keep(speaker: string, text: string, at: number): void {
    this.lines.push({ speaker, text, at });
    if (this.lines.length > this.limits.gistLines) this.lines.splice(0, this.lines.length - this.limits.gistLines);
  }

  private begin(c: Conversation, slot: OpeningSlot | null): void {
    this.record = c;
    this.lines = [];
    this.slot = slot;
    this.touched = new Set(c.members);
    // A new talk with them: an earlier talk's goodbye is no longer the last word between them.
    for (const name of c.members) this.closed.delete(name.toLowerCase());
    this.startSeq = this.deps.budget.position;
    this.spoke = new Set();
    this.openedTo = new Set();
    this.iSpoke = false;
    this.offerTalkWith = null;
  }

  /**
   * Those of `members` it was a talk with: she said a line and so did they. Noted whatever the gist call gives, and only
   * for bots words carry to: a player, and every bot with Localized Chat, is kept as before.
   */
  private noteTalked(members: readonly string[]): void {
    const partners = this.iSpoke ? members.filter((name) => this.spoke.has(name.toLowerCase()) && this.wordsCarryTo(name)) : [];
    if (partners.length > 0) this.deps.relations?.talked(partners);
  }

  /**
   * What a line naming her may do with no talk on. Two bots that answer each other's goodbye never end (run 49 set,
   * 2026-11-25: up to 15 min): a line from a bot whose talk this controller closed is "refused"
   * within `silenceSeconds` of that close (the window restarts with each refused line), unless it noted a deliberate
   * opening to us after that talk began. One line gets through ("offer") while a proposal of theirs waits, for she reads
   * it only in a chat call with them: one per closed talk and pair, however many offers follow, so a haggle ends.
   */
  private admitAfterClosedTalk(speaker: string, now: number): "open" | "offer" | "refused" {
    const key = speaker.toLowerCase();
    const closed = this.closed.get(key);
    if (closed === undefined) return "open";
    if (this.deps.isAgent?.(speaker) !== true || now - closed.at >= this.limits.silenceSeconds * 1_000 || this.deps.budget.notedSince(speaker, this.deps.self, closed.startSeq)) {
      this.closed.delete(key);
      return "open";
    }
    if (!closed.offerLineUsed && this.wordsCarryTo(speaker) && this.deps.offerWaitsFrom?.(speaker) === true) {
      this.closed.delete(key);
      this.deps.log(`conversation: ${speaker} opened again: their offer waits`);
      return "offer";
    }
    closed.at = now;
    this.deps.log(`conversation: ${speaker} not opened again: our talk is over`);
    return "refused";
  }

  private journal(event: ConversationEvent["event"], c: Conversation, more: Partial<Omit<ConversationEvent, "kind" | "event" | "id" | "members">>): void {
    this.deps.journal({ kind: "conversation", event, id: c.id, members: [...c.members], ...more });
  }

  private remember(talk: Talk): void {
    for (const name of talk.with) this.talks.set(name.toLowerCase(), talk);
    while (this.talks.size > PARTNERS_KEPT) {
      const oldest = [...this.talks.entries()].reduce((a, b) => (b[1].endedAt < a[1].endedAt ? b : a));
      this.talks.delete(oldest[0]);
    }
  }
}
