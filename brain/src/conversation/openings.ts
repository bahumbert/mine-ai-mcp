/** One character's openings of a talk: their gates, the opening call and the bot's own turn; the record they open is the controller's (spec 2026-10-18-conversations-design). */
import { namesWord } from "../llm-mind.ts";
import type { ChatLine, Nearby, OpeningDecision, OpeningInput } from "../mind.ts";
import { placedLine, withoutAnyPlaceSaid } from "../relations/places.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { cutText } from "../said-text.ts";
import { openingFacts } from "../village/opening.ts";
import type { MoveTalk, VillageLine } from "../village/move-talk.ts";
import { sleepMs } from "../wall-timers.ts";
import { wordsCarryAnyDistance } from "../words-carry.ts";
import { addressed, nearby, playersNear } from "./nearby.ts";
import { OpeningSlot, modelSlotWithin, queuedOpening, type SlotNotices } from "./open-wait.ts";
import { isListed, isMember, manhattan, openConversation, othersIn, same, type Conversation, type ConversationKind, type EndReason, type Limits } from "./state.ts";
import type { ControllerDeps, ConversationEvent, OpenFacts, Talk } from "./types.ts";

/** A social call waits this long for the partner to come within earshot (spec 2026-10-18-conversations-design). */
const CALL_WAIT_MS = 60_000;
/** How often a deliberate opening looks again at what blocks it (real time). */
const OPEN_POLL_MS = 1_000;
/** How long a bot's own turn waits (real time) for a free model before it is skipped (plan 2026-12-23-collab-s1-move-in Task 9e). */
const OWN_TURN_WAIT_MS = 45_000;

/** The controller's record, as the openings read it and write it. */
export interface OpeningsHost {
  /** The talk on, null when none. */
  current(): Conversation | null;
  /** The latest talk with each partner (lower case). */
  pastTalks(): ReadonlyMap<string, Talk>;
  /** The lines of the talk on, in the order they were said. */
  lines(): readonly ChatLine[];
  /** How many of her lines the talk has had said to it by the agent's chat calls. */
  saidCount(): number;
  isMember(name: string): boolean;
  holds(name: string): boolean;
  carriesTradeWith(name: string): boolean;
  end(reason: EndReason, signal: AbortSignal): void;
  /** The record her own opening made begins: her line spoke to `to`. */
  beginOwn(c: Conversation, slot: OpeningSlot, to: readonly string[]): void;
  /** Her line of the talk `c` is kept for its gist and counted in it. */
  keepOwn(c: Conversation, text: string, now: number, wallNow: number): void;
  /** A trade ask was said to `partner` at `now`. */
  noteAsked(partner: string, now: number): void;
  journal(event: ConversationEvent["event"], c: Conversation, more: Partial<Omit<ConversationEvent, "kind" | "event" | "id" | "members">>): void;
}

/**
 * The openings of one character's talks. They decide nothing about words: every line is written by the model; they only
 * gate (distances, caps, cooldowns, chance draws).
 */
export class Openings {
  private lastCheckAt: number | null = null;
  private readonly cooldownFrom = new Map<string, number>();
  /** When each partner (lower case) was last part of a no to a chance talk, the draw's or the model's: chance openings pass it over for `declineCooldownMinutes`. */
  private readonly declinedAt = new Map<string, number>();
  /** Why the last {@link openSocial} that returned false was blocked (null: it was not). */
  private refusal: string | null = null;
  /** Whether the last {@link openSocial} put an invitation to the village's vote instead of saying it. */
  private putToVote = false;

  constructor(private readonly deps: ControllerDeps, private readonly limits: Limits, private readonly host: OpeningsHost) {}

  /** The pair with `name` (lower case) rests from `now`: no chance opening to them for `pairCooldownMinutes`. */
  rest(name: string, now: number): void {
    this.cooldownFrom.set(name, now);
  }

  private wordsCarryTo(name: string): boolean {
    return wordsCarryAnyDistance(this.deps, name);
  }

  /** A chance opening: only when every code gate passes, then the chance draw, then one model call. */
  async maybeOpen(o: OpenFacts & { readonly busy: boolean }, signal: AbortSignal): Promise<boolean> {
    if (this.host.current() !== null || o.busy || !this.deps.modelFree()) return false;
    const now = this.deps.now();
    const { checkEverySeconds, sociability } = this.limits;
    if (this.lastCheckAt !== null && now - this.lastCheckAt < checkEverySeconds * 1_000) return false;
    this.lastCheckAt = now;
    const near = this.openingCandidates(o.snapshot, now);
    if (near.length === 0) return false;
    const draw = this.deps.random();
    this.deps.log(`conversation: chance ${sociability.toFixed(2)} drew ${draw < sociability ? "yes" : "no"}`);
    if (draw >= sociability) {
      this.restDeclined(near, now);
      return false;
    }
    const slot = new OpeningSlot(this.deps.budget);
    if (!slot.take()) return false;
    const wallNow = this.deps.wallNow();
    return this.open("chance", near.map((player) => nearby(this.host.pastTalks(), player.username, player.distance, wallNow)), { ...o, slot }, false, null, signal);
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
    const { openingDistance, pairCooldownMinutes, declineCooldownMinutes } = this.limits;
    const restedFrom = (since: ReadonlyMap<string, number>, username: string, minutes: number): boolean => now - (since.get(username.toLowerCase()) ?? -Infinity) >= minutes * 60_000;
    const rested = playersNear(snapshot, this.deps.self, Infinity)
      .filter((player) => restedFrom(this.cooldownFrom, player.username, pairCooldownMinutes) && restedFrom(this.declinedAt, player.username, declineCooldownMinutes));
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
    const { host } = this;
    this.putToVote = false;
    const deadline = performance.now() + waitMs;
    const pollMs = this.deps.openPollMs ?? OPEN_POLL_MS;
    for (;;) {
      this.refusal = null; // each turn's own: a called-off opening may have left one
      if (signal.aborted) return false;
      if (o.takesOver !== true && host.holds(partner)) return true;
      if (o.takesOver === true && host.isMember(partner)) host.end("taken_over", signal);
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
      const talkOn = (): boolean => host.current() !== null && !(o.takesOver === true && host.isMember(partner));
      const queued = await queuedOpening({ ms: left, pollMs, talkOn, slot, signal }, (stop, notices) => this.openDeliberate(partner, partnerPosition, { ...o, slot, notices }, stop));
      // The partner may have spoken while the call waited or ran: it is their talk now.
      if (queued.opened || (o.takesOver !== true && host.holds(partner))) return true;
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
    const near = [nearby(this.host.pastTalks(), partner, calling ? null : away, wallNow)];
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
    const c = this.host.current();
    if (c !== null) return `in a talk with ${othersIn(c, this.deps.self).join(", ")}`;
    if (queued) return slot.free ? null : "conversation limit";
    if (!this.deps.modelFree()) return "model busy";
    return slot.take() ? null : "conversation limit";
  }

  /** Sleeps `ms` of real time, or waits that long for a model slot; ends early on abort. */
  private async pauseWithin(ms: number, forModel: boolean, signal: AbortSignal): Promise<void> {
    const started = performance.now();
    const { waitForModel } = this.deps;
    if (forModel && waitForModel !== undefined && (await modelSlotWithin(waitForModel, ms, signal))) return;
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
    const { deps, host } = this;
    const c = host.current();
    if (c === null || !isMember(c, partner) || !this.mayPropose(partner, o)) return;
    const silent = (reason: string): void => deps.log(`conversation: own turn: nothing said (${reason})`);
    // A turn is not a silence: the talk's clock restarts now, and again before the call, so a slow model or wait does not end it.
    c.lastLineAt = deps.now();
    const deadline = performance.now() + OWN_TURN_WAIT_MS;
    while (!deps.modelFree()) {
      if (signal.aborted) return silent("aborted");
      if (host.current() !== c) return silent("the talk ended");
      const left = deadline - performance.now();
      if (left <= 0) return silent("model busy");
      await this.pauseWithin(Math.min(left, deps.openPollMs ?? OPEN_POLL_MS), true, signal);
    }
    if (signal.aborted) return silent("aborted");
    if (host.current() !== c) return silent("the talk ended");
    c.lastLineAt = deps.now();
    const wallNow = deps.wallNow();
    const near = [nearby(host.pastTalks(), partner, manhattan(o.snapshot.position, position), wallNow)];
    const { input, shown } = this.openingInput("social", near, o, false);
    const spokenBefore = host.saidCount();
    let decision: OpeningDecision;
    try {
      decision = await deps.mind.openConversation({ ...input, ...(called && { called: true as const }), said: host.lines().map(({ speaker, text }) => ({ speaker, text })) }, signal);
    } catch {
      return silent("the call failed");
    }
    const fit = await this.fitForPlayer(shown?.partner, decision, signal);
    const now = deps.now();
    deps.log(`conversation: own turn answer open=${decision.open} village=${decision.village?.action ?? "null"} say=${JSON.stringify(decision.say)}`);
    if (signal.aborted) return silent("aborted");
    if (host.current() !== c) return silent("the talk ended");
    if (host.saidCount() !== spokenBefore) return silent("the talk was said in during the call");
    if (!this.mayPropose(partner, o)) return silent("no move can be proposed");
    if (!decision.open) return silent("open is false");
    if (decision.say === "" || !namesWord(decision.say, partner)) return silent("the line does not name them");
    if (!fit) return silent("the line is not fit for them");
    const village = deps.village;
    if (shown !== undefined && village !== undefined && decision.village !== undefined) {
      const line = village.speaking({ say: decision.say, route: "talk", request: "", village: decision.village }, partner, undefined, o.snapshot);
      // Voters asked instead: the friend hears nothing beside it, and the talk goes on (collaboration S4).
      if (!line.whisper) return silent(line.asking !== undefined ? "the proposal went to the vote" : "the proposal was not whispered");
      this.sayProposal(c, line, partner, { snapshot: o.snapshot, now, wallNow });
      return;
    }
    host.keepOwn(c, decision.say, now, wallNow);
    const said = deps.speak(decision.say, [partner], c.whisper ? partner : null, false);
    const asked = (decision.asksOf ?? []).filter((name) => same(name, partner));
    if (asked.length > 0) void said.then(() => deps.relations?.asked(asked, decision.asksWhat ?? "something", o.snapshot, decision.say), () => undefined);
  }

  private async open(kind: ConversationKind, near: readonly Nearby[], o: OpenFacts & { readonly slot: OpeningSlot; readonly fromHere?: boolean; readonly notices?: SlotNotices }, calling: boolean, partner: string | null, signal: AbortSignal): Promise<boolean> {
    const { host } = this;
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
    const fit = await this.fitForPlayer(shown?.partner, decision, signal);
    const now = this.deps.now();
    const wallNow = this.deps.wallNow();
    if (kind === "chance" && !decision.open) {
      this.restDeclined(near, now);
      this.restFarPairs(near, now);
    }
    // Only the names the line holds hear it as spoken to them (a favour of ADR-017's name rule).
    const to = (partner !== null ? [partner] : addressed(decision.to, o.snapshot, this.deps.self, near.map((n) => n.username))).filter((name) => namesWord(decision.say, name));
    this.deps.log(`conversation: opening answer open=${decision.open} to=${to.join(",")} length=${decision.length} say=${JSON.stringify(decision.say)}`);
    // A line heard while the model thought may have opened one already: it is the conversation now, unless this one takes over.
    if (o.takesOver === true && decision.open && decision.say !== "" && to.length > 0 && host.isMember(to[0]!)) host.end("taken_over", signal);
    const on = host.current();
    if (!decision.open || decision.say === "" || to.length === 0 || on !== null) {
      if (decision.open && decision.say !== "" && to.length === 0) this.deps.log("conversation: opening names nobody it is for");
      if (partner !== null && decision.open && decision.say !== "" && to.length > 0 && on !== null) this.refusal = `a talk with ${othersIn(on, this.deps.self).join(", ")} began`;
      o.slot.release();
      return false;
    }
    // A call that was told of no grant took none yet: the cap holds here too.
    if (!o.slot.take()) return this.refuse(to.join(", "), "conversation limit");
    if (shown !== undefined && village !== undefined && decision.village !== undefined && to.some((name) => same(name, shown.partner))) {
      if (fit) return this.openProposal(decision, shown.partner, village, { snapshot: o.snapshot, kind, slot: o.slot, now, wallNow });
      this.refusal = "the proposal to live together was not sent: my line was not fit for children, say it another way";
      o.slot.release();
      return false;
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
      self: this.deps.self, opener: this.deps.self, kind, members: to, topic: cutText(decision.topic, 80), planned: decision.length, whisper: false, now, wallNow,
      ...(waitUntil !== undefined && { waitUntil }),
    });
    host.beginOwn(c, o.slot, to);
    this.deps.budget.noteOpening(this.deps.self, to);
    const line = this.openingLine(decision.say, to, o.snapshot.position);
    host.keepOwn(c, line.text, now, wallNow);
    const said = this.deps.speak(line.text, to, null, calling && this.deps.localized === true, line.place);
    const asked = (decision.asksOf ?? []).filter((name) => to.some((heard) => same(heard, name)));
    // Stamped when the line is sent, not when it is decided: a line heard while it was typed is no answer. A say that failed asks nothing. Kept without its places: a bot's answer names it so.
    const kept = to.some((name) => this.wordsCarryTo(name)) ? withoutAnyPlaceSaid(decision.say) : decision.say;
    if (asked.length > 0) void said.then(() => this.deps.relations?.asked(asked, decision.asksWhat ?? "something", o.snapshot, kept), () => undefined);
    if (o.intent !== undefined && partner !== null) host.noteAsked(partner, now);
    host.journal("opened", c, { conversationKind: kind, topic: c.topic, planned: c.planned });
    return true;
  }

  /** A player reads a proposal's line (at once, or once the vote passed): it gets the family check before the village is told. */
  private async fitForPlayer(partner: string | undefined, decision: OpeningDecision, signal: AbortSignal): Promise<boolean> {
    if (partner === undefined || !decision.open || decision.village?.action !== "propose" || !namesWord(decision.say, partner) || this.deps.isAgent?.(partner) === true) return true;
    return this.deps.mind.mayBeSaid(this.deps.persona, decision.say, signal);
  }

  /** The whisper that proposes a move, sent and kept as an opening line is ({@link openingLine}); the village is told of its sending. */
  private sayProposal(c: Conversation, { say, said }: Pick<VillageLine, "say" | "said">, partner: string, { snapshot, now, wallNow }: { readonly snapshot: BotSnapshot; readonly now: number; readonly wallNow: number }): void {
    const line = this.openingLine(say, [partner], snapshot.position);
    this.host.keepOwn(c, line.text, now, wallNow);
    const sent = this.deps.speak(line.text, [partner], partner, false, line.place);
    said?.(sent);
    sent.catch(() => undefined);
  }

  /** Her opening line as it goes to `to`: every one to a bot ends with her place `at` (`trade` is the flag that adds it). */
  private openingLine(say: string, to: readonly string[], at: Position): ReturnType<typeof placedLine> {
    const toBot = to.some((name) => this.wordsCarryTo(name));
    return placedLine(say, { bot: toBot, trade: toBot }, at);
  }

  /** A "no" to a chance talk, the draw's or the model's, rests everyone it was asked about. */
  private restDeclined(asked: readonly { readonly username: string }[], now: number): void {
    for (const { username } of asked) this.declinedAt.set(username.toLowerCase(), now);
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
  private openProposal(decision: OpeningDecision, partner: string, village: Pick<MoveTalk, "speaking">, o: { readonly snapshot: BotSnapshot; readonly kind: ConversationKind; readonly slot: OpeningSlot; readonly now: number; readonly wallNow: number }): boolean {
    const { kind, slot, now, wallNow } = o;
    const line = village.speaking({ say: decision.say, route: "talk", request: "", village: decision.village }, partner, undefined, o.snapshot);
    if (!line.whisper) {
      // With voters being asked, it is an invitation put to the village, not one that failed (collaboration S4).
      this.putToVote = line.asking !== undefined;
      this.refusal = this.putToVote ? null : "the proposal to live together was not sent";
      slot.release();
      return false;
    }
    const c = openConversation({
      self: this.deps.self, opener: this.deps.self, kind, members: [partner], topic: cutText(decision.topic, 80), planned: decision.length, whisper: true, now, wallNow,
    });
    this.host.beginOwn(c, slot, [partner]);
    this.deps.budget.noteOpening(this.deps.self, [partner]);
    this.sayProposal(c, line, partner, o);
    this.host.journal("opened", c, { conversationKind: kind, topic: c.topic, planned: c.planned });
    return true;
  }
}
