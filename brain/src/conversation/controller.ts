/** One character's conversation controller: the gates for opening a talk, its record and how it ends (spec 2026-10-18-conversations-design). */
import type { ChatLine, ConversationFacts, OpeningInput } from "../mind.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { wordsCarryAnyDistance } from "../words-carry.ts";
import { ConversationBudget, fallbackGist, maxConversations } from "./budget.ts";
import { pastTalk } from "./nearby.ts";
import { modelSlotWithin, type OpeningSlot } from "./open-wait.ts";
import { Openings } from "./openings.ts";
import {
  addMembers, capReached, checkRange, closesTalk, ending, isMember, lineSaid, openConversation, othersIn, same,
  type Conversation, type EndReason, type Limits,
} from "./state.ts";
import { TradeEndNotes } from "./trade-end.ts";
import type { CarriedIntent, ControllerDeps, ConversationEvent, ConversationMemory, ConversationRelations, OpenFacts, Talk, TalkEnd } from "./types.ts";

// Every name this module exported before its split stays importable from here.
export { ConversationBudget, maxConversations };
export type { ControllerDeps, ConversationEvent, ConversationMemory, ConversationRelations, OpenFacts };

/** How many partners' last talks are kept. */
const PARTNERS_KEPT = 5;
/** A gist waits this long for a model slot before the fallback is written. */
const GIST_WAIT_MS = 120_000;

/**
 * One character's conversation (spec 2026-10-18-conversations-design): the gates for opening one, its record, and how
 * it ends. It decides nothing about words: every line is written by the model; it only gates (distances, caps,
 * cooldowns, chance draws). The openings themselves are in `openings.ts`.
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
  /** How many of her lines the talk has had said to it (by {@link said}): a turn that finds a new one during its call says nothing. */
  private saidCount = 0;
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
  private readonly openings: Openings;

  constructor(private readonly deps: ControllerDeps) {
    this.limits = { ...deps.persona.settings.conversation, talkRange: deps.talkRange };
    this.tradeEnds = new TradeEndNotes(deps.self, deps.tradeOver ?? (() => false), deps.tradeOn ?? (() => false));
    this.openings = new Openings(deps, this.limits, {
      current: () => this.record,
      pastTalks: () => this.talks,
      lines: () => this.lines,
      saidCount: () => this.saidCount,
      isMember: (name) => this.isMember(name),
      holds: (name) => this.holds(name),
      carriesTradeWith: (name) => this.carriesTradeWith(name),
      end: (reason, signal) => this.end(reason, signal),
      beginOwn: (c, slot, to) => this.beginOwn(c, slot, to),
      keepOwn: (c, text, now, wallNow) => this.keepOwn(c, text, now, wallNow),
      noteAsked: (partner, now) => void this.askedAt.set(partner.toLowerCase(), now),
      journal: (event, c, more) => this.journal(event, c, more),
    });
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

  /** A chance opening ({@link Openings.maybeOpen}). */
  maybeOpen(o: OpenFacts & { readonly busy: boolean }, signal: AbortSignal): Promise<boolean> {
    return this.openings.maybeOpen(o, signal);
  }

  /** Whether a move can be proposed to `partner` by a whisper that reaches any distance ({@link Openings.mayPropose}). */
  mayPropose(partner: string, o: OpenFacts): boolean {
    return this.openings.mayPropose(partner, o);
  }

  /** Why the last deliberate opening that returned false did ({@link Openings.openRefusal}). */
  get openRefusal(): string | null {
    return this.openings.openRefusal;
  }

  /** Whether the last deliberate opening that returned false put an invitation to the village's vote: done, not failed. */
  get openPutToVote(): boolean {
    return this.openings.openPutToVote;
  }

  /** The fact to tell when `partner`'s silence is a village vote's (`MoveTalk.silentByVote`); null when no vote holds its answer. */
  silentByVote(partner: string): string | null {
    return this.deps.village?.silentByVote(partner) ?? null;
  }

  /** A deliberate opening, which waits up to `waitMs` of real time for what blocks it ({@link Openings.openSocial}). */
  openSocial(partner: string, partnerPosition: Position | null, o: OpenFacts, signal: AbortSignal, waitMs = 0): Promise<boolean> {
    return this.openings.openSocial(partner, partnerPosition, o, signal, waitMs);
  }

  /** Whether a talk with `partner` is held from where the bot stands ({@link Openings.heldFromHere}). */
  heldFromHere(snapshot: BotSnapshot, partner: string, trading: boolean): boolean {
    return this.openings.heldFromHere(snapshot, partner, trading);
  }

  /** The bot's own turn in a talk with `partner` ({@link Openings.ownTurn}). */
  ownTurn(partner: string, position: Position, o: OpenFacts, called: boolean, signal: AbortSignal): Promise<void> {
    return this.openings.ownTurn(partner, position, o, called, signal);
  }

  /** The record her own opening made begins: her line spoke to `to`. */
  private beginOwn(c: Conversation, slot: OpeningSlot, to: readonly string[]): void {
    this.begin(c, slot);
    this.openedTo = new Set(to.map((name) => name.toLowerCase()));
    this.iSpoke = true;
  }

  /** Her line of the talk `c` that an opening or her own turn said: kept for the gist and counted in the talk. */
  private keepOwn(c: Conversation, text: string, now: number, wallNow: number): void {
    this.keep(this.deps.self, text, wallNow);
    lineSaid(c, now);
    this.iSpoke = true;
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
      this.openings.rest(key, now);
      const answered = this.spoke.has(key);
      // A bot only named in a talk was asked nothing: it has left nothing unanswered.
      if (answered || this.openedTo.has(key)) this.ends.set(key, { reason, answered, endedAt: endedWall, whisper: c.whisper === true });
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
    const { relations, waitForModel } = this.deps;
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
    else if (waitForModel === undefined) task = finish(fallback);
    else task = modelSlotWithin(waitForModel, GIST_WAIT_MS, stop).then((free) => (free ? sumUp() : finish(fallback)));
    this.trackPending(task);
  }

  /** Makes `finished()` wait for a conversation's last steps (its gist, its save) until they are done. */
  private trackPending(task: Promise<void>): void {
    const tracked = task.finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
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
