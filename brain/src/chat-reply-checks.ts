// The content checks a chat-tier reply must pass before it is read: a reply that contradicts the facts the prompt gave goes back.
import { offeredActivity, parseActivity } from "./activities.ts";
import { callsHer, mayBeHers, namesWord, saidToAnother } from "./chat-addressing.ts";
import { orderCapSendBack } from "./chat-limit-notes.ts";
import { carriesTrade, type ChatReply } from "./chat-reply.ts";
import { sameWords, type ChatDecision, type ChatInput, type MessageType, type Route } from "./mind.ts";
import { SendBack } from "./model-ask.ts";
import { unreadableLeave } from "./relations/chest-chat-lines.ts";
import { itemsNamed } from "./relations/item-ids.ts";
import { otherPartner } from "./relations/prompts.ts";

// The refusal `ask` counts: each check throws it under its own reason id, the one the call's record and the run analyses read.
export { SendBack };

/**
 * Why an "act" or "later" reply of this `type` goes back, or null when it may stand (spec 2026-11-18-complaint-not-order
 * C1-C2, live run 13: a complaint read as an order): only a request is taken on. The text names the reading, not the
 * field to change, so the model does not just retype it. Reads the reply's own field, never what the player wrote.
 */
export function typeSendBack(route: Route, type: MessageType | undefined): string | null {
  if (type === undefined) return `"type" is required when "route" is "${route}"`;
  if (type === "request") return null;
  return `"type" is "${type}": a ${type} is not a request, so "act" and "later" are not routes for it; answer it ("talk"), or "stop" if they object to what you are doing`;
}

/**
 * The type of a reply sent back for not being a request, held for the rest of the line as {@link ListenerHold} holds
 * `spoken_to`: retyped "request" after being told why, it is the live failure's shape and takes no order (C3).
 */
export class MessageTypeHold {
  private held: MessageType | null = null;

  /** The held type; null until a reply was sent back for its type. */
  get type(): MessageType | null {
    return this.held;
  }

  /** Throws {@link SendBack} when an "act" or "later" reply of this type is not a request, and holds that type. */
  check(route: Route, type: MessageType | undefined): void {
    const notARequest = typeSendBack(route, type);
    if (notARequest === null) return;
    this.held = type ?? null;
    throw new SendBack(notARequest, "not-a-request");
  }

  /** Holds that type without throwing: the reply goes back for another reason, and {@link check} never saw it. */
  note(route: Route, type: MessageType | undefined): void {
    if ((route === "act" || route === "later") && typeSendBack(route, type) !== null) this.held = type ?? null;
  }
}

/**
 * The reply as it is read: an "act" or "later" on a remark is the same line said as talk, with no second call (plan
 * 2026-12-25-vg1-talk T6, vg1 set: 37 second calls, all ending "talk"). A reply carrying a trade is the trade path's,
 * and one whose type is held goes on to {@link MessageTypeHold.check}.
 */
export function remarkSaidAsTalk(input: ChatInput, reply: ChatReply, held: MessageType | null): ChatReply {
  if (held !== null || reply.type !== "remark" || (reply.route !== "act" && reply.route !== "later") || carriesTrade(input, reply)) return reply;
  return { ...reply, route: "talk", request: "" };
}

/** A "lend" or "lent" count no one can read goes back once, to be asked in words; read so again, it gives no leave at all. */
export class LeaveCountHold {
  private told = false;

  /** Throws {@link SendBack} the first time the reply holds such a count. */
  check(input: ChatInput, reply: ChatReply): void {
    // No "lent" count of a line said to another is applied (`countedAnswers`), so none is asked about.
    const unread = this.told ? null : unreadableLeave(input, saidToAnother(input) ? { lend: reply.lend } : reply);
    if (unread === null) return;
    this.told = true;
    throw new SendBack(unread, "leave-count");
  }
}

/** What the checks of one line's replies hold from one reply to the next, a reply sent back being read again. */
export function chatHolds(input: ChatInput) {
  return {
    listenerHold: new ListenerHold(input.persona.username, { callsHer: callsHer(input), mayBeHers: mayBeHers(input) }),
    typeHold: new MessageTypeHold(),
    requestHold: new RequestHold(input),
    countHold: new LeaveCountHold(),
  };
}

/** What a yes to the speaker's order goes back with when the mood roll turned their orders down (plan 2026-12-25-vg1-talk T7). */
export const orderRefusalNote = (speaker: string): string => `you do not follow ${speaker}'s orders now, so "act" and "later" would start nothing: say so in your own way, or offer something else, with "route" "talk"`;

/**
 * The first reading of a reply that answered a line it read as spoken to others only: sent back once, then held. A
 * corrected reply is dropped all the same (live 2026-10-04: "nice work today, thanks Vex", read as spoken to Vex, came
 * back as spoken to the speaker, which let it through), unless the line may well be hers and the reply now names her
 * (live 2026-12-19: "Ayla, give Steve 1 bread", read as spoken to Steve, came back right and was dropped).
 */
export class ListenerHold {
  private first: readonly string[] | null = null;

  /** `callsHer` and `mayBeHers`: what the line's names and punctuation say (`chat-addressing.ts`). */
  constructor(private readonly self: string, private readonly line: { readonly callsHer: boolean; readonly mayBeHers: boolean }) {}

  /** The held reading when this reply may not be answered, null when it may; throws {@link SendBack} the first time. */
  check(route: Route, to: readonly string[], speaksToHer: boolean): readonly string[] | null {
    if (route === "ignore") return null;
    if (this.first !== null) {
      const namesHer = to.some((name) => name.toLowerCase() === this.self.toLowerCase());
      return this.line.mayBeHers && namesHer ? null : this.first;
    }
    if (speaksToHer) return null;
    this.first = to;
    throw new SendBack(`"spoken_to" is ${JSON.stringify(to)}, ${this.line.callsHer
      ? "but the message calls you by name: it speaks to you, about whoever else it names"
      : `which is not you: "route" must be "ignore"`}`, "spoken-to-not-you");
  }
}

/** Whether `request` asks again for one of the speaker's open `orders`: such a line is no new order (live 2026-10-04: "thanks, no rush"). */
export function repeatsOrder(orders: readonly string[], request: string): boolean {
  return orders.some((text) => sameWords(text, request));
}

/** Whether the reply only says again an order it already took from the speaker: nothing new is taken on, so nothing is weighed or judged. A stop ends that order: what comes with it is new. */
export function takesNothingNew({ route, request }: ChatDecision, { speakerOrders }: Pick<ChatInput, "speakerOrders">): boolean {
  return (route === "act" || route === "later") && repeatsOrder(speakerOrders?.texts ?? [], request);
}

/**
 * Whether an open trade, not the roll, decides the order of this reply: with one open only an order for an activity other
 * than trading, or a swap to make with someone else (`errand`), is taken at all (`orderVerdict`).
 */
export function tradeDecides(tradeOpen: boolean, { work, errand }: Pick<ChatDecision, "work" | "errand">): boolean {
  const activity = offeredActivity(work);
  return tradeOpen && errand === undefined && (activity === null || activity === "trading");
}

/**
 * Why an order taken on with no "trade" may lack its terms, else null: the model reads it as trading (ticket #27: 4 of 27
 * orders to go and trade with someone), or its request names another player and two kinds of item (live t28a: "offer Ayla
 * 1 iron for 4 oak logs", its work read as none, was carried out as a gift). Whether it is a swap stays the model's word.
 */
function missingTerms(reply: { readonly work: string; readonly request: string }, { message, persona, snapshot }: ChatInput): string | null {
  const add = `add "trade" with what you give, what you get and "with" the name of who you swap with`;
  if (parseActivity(reply.work) === "trading") return `you take on a swap ("work" is trading) but give no "trade": ${add}; if nothing is asked back it is no swap, so "work" is another kind or "none"`;
  const known = [message.username, persona.username].map((name) => name.toLowerCase());
  const other = snapshot.players.find(({ username }) => !known.includes(username.toLowerCase()) && namesWord(reply.request, username));
  const items = other === undefined ? [] : itemsNamed(reply.request);
  return other === undefined || items.length < 2 ? null : `your "request" names ${other.username} with ${items.join(" and ")} but there is no "trade": if one is asked for the other, it is a swap, so ${add}; if not, send the same reply again`;
}

/** What is wrong with the swap of an order taken on, else null: its terms are missing, or it is with a name nobody online has. */
function faultySwap(reply: { readonly work: string; readonly request: string; readonly trade?: unknown }, input: ChatInput): string | null {
  if (reply.trade === undefined) return missingTerms(reply, input);
  const partner = otherPartner(reply.trade, input);
  return partner === null || partner.here ? null : `your "trade" is "with" ${JSON.stringify(partner.name)}, but no player of that name is here: write the name of the player you swap with as the game spells it, or answer "talk" and ask who they mean`;
}

/** Throws {@link SendBack} when a reply takes an order on without starting it ("act") or without saying what it is. */
export function checkTakenOn(reply: { readonly route: Route; readonly request: string; readonly starts_now?: boolean | undefined }, canWait: boolean): void {
  // Taken on, the order starts at once (live 2026-10-04: "Just let me finish this little project first", again,
  // though the rule says so). The model judges its own line, in the language it wrote it.
  if (reply.route === "act" && reply.starts_now === false) {
    throw new SendBack(`"starts_now" is false, but "act" stops what you were doing and starts at once: write a "say" that starts now${canWait ? `, or use "later" if it must wait` : ""}, or answer "talk" if you cannot`, "starts-now-false");
  }
  if ((reply.route === "act" || reply.route === "later") && reply.request.trim() === "") throw new SendBack(`"request" is required when "route" is "${reply.route}"`, "request-required");
}

/** What a "yes" to `fields` is told when the roll turned the speaker's requests down. */
function askTurnedDownText(fields: readonly ("lend" | "help")[], speaker: string): string {
  const said = fields.map((field) => `"${field}": "yes"`).join(" and ");
  const instead = fields.map((field) => `"${field}": "no"`).join(" and ");
  return `${said} ${fields.length === 1 ? "is" : "are"} not open to you: you don't feel like doing what ${speaker} asks right now; answer ${instead}, and "say" turns it down in your own words`;
}

/**
 * Holds a reply to the requests the character does not take from this speaker: each reason goes back once per line, and
 * the reply after one stands as written. A trade is no order: the trade path decides it.
 */
export class RequestHold {
  private readonly sent = new Set<"turned down" | "ask turned down" | "at the cap" | "faulty swap">();

  constructor(private readonly input: ChatInput) {}

  /**
   * True when the reply still says "yes" to lend or to help after being told the roll turned the speaker down: the
   * caller reads each yes as a no and says nothing. Throws {@link SendBack} the first time, once for both fields.
   * "stop" is always open, and so is a "lend" that gives the speaker their own goods back.
   */
  checkAsk(answers: Pick<ChatDecision, "lend" | "help">): boolean {
    const { relations, message, chest } = this.input;
    if (relations?.refuses !== true) return false;
    const yes = (["lend", "help"] as const).filter((field) => answers[field] === "yes" && !(field === "lend" && chest?.asked?.back === true));
    if (yes.length === 0) return false;
    if (this.sent.has("ask turned down")) return true;
    this.sent.add("ask turned down");
    throw new SendBack(askTurnedDownText(yes, message.username), "ask-turned-down");
  }

  /**
   * True when the reply still takes on a request the roll turned down (`ChatInput.orderRefusal`) after being told so: its
   * "say" is then a promise nobody keeps (live t27i, 2026-12-22: "You got it, boss!", then nothing) and must not be
   * spoken; the agent refuses the order. Throws {@link SendBack} the first time, and once for the cap on open requests
   * (spec 2026-11-18-chat-flood-bounds D4), which a refused order is not held to. `decision`: what the reply stands for.
   * The roll is not asked about a yes that repeats one of the speaker's open orders, nor about one their open trade
   * decides ({@link tradeDecides}).
   */
  check(reply: { readonly route: Route; readonly work: string; readonly request: string; readonly trade?: unknown }, decision: ChatDecision): boolean {
    const { route } = reply;
    const { relations, orderRefusal, speakerOrders, message } = this.input;
    const takesOn = route === "act" || route === "later";
    const carriesTrade = decision.trade !== undefined;
    const rollDecides = !carriesTrade && !tradeDecides(relations?.tradeOpen === true, decision) && !repeatsOrder(speakerOrders?.texts ?? [], decision.request);
    // A stop never waits for a second answer, also when it carries a request (live t27j: the stop's own words): the agent refuses that request.
    if (orderRefusal !== undefined && rollDecides && takesOn) {
      if (this.sent.has("turned down")) return true;
      this.sent.add("turned down");
      throw new SendBack(orderRefusal, "order-refusal");
    }
    if (relations?.tradeOn === true && takesOn && !this.sent.has("faulty swap")) {
      const fault = faultySwap(reply, this.input);
      if (fault !== null) {
        this.sent.add("faulty swap");
        throw new SendBack(fault, "faulty-swap");
      }
    }
    const atCap = this.sent.has("at the cap") ? null : orderCapSendBack(route, carriesTrade, speakerOrders, message.username);
    if (atCap === null) return false;
    this.sent.add("at the cap");
    throw new SendBack(atCap, "order-cap");
  }
}

/** What the chat tier's reply says about whom it speaks to, and what was read from the line and the history about it. */
export interface ReplyFacts {
  /** The addressees as read (the speaker left out; `unclear` when only the speaker was listed). */
  readonly to: readonly string[];
  readonly given: readonly string[];
  readonly listeners: readonly string[];
  /** The characters the message calls by name, and who the speaker's previous line answered, as the prompt told it. */
  readonly called: readonly string[];
  readonly answering: string | null;
  readonly canWait: boolean;
}

/**
 * A reply that contradicts the facts the prompt gave goes back with the reason (spec 2026-10-09-chat-handling, B,
 * ADR-017): only the reply's own fields are read, never what the player wrote. Throws {@link SendBack}.
 */
export function checkReplyAgainstFacts(reply: { readonly route: Route }, input: ChatInput, facts: ReplyFacts): void {
  const { to, given, listeners, called, answering, canWait } = facts;
  const self = input.persona.username.toLowerCase();
  // Answering a line it reads as spoken to her by name ("everyone"/"unclear" do not count): held to the facts below.
  const answersAsHers = reply.route !== "ignore" && to.some((name) => name.toLowerCase() === self);
  // The message calls others by name and names her without calling her: a reply that speaks to her and answers it is
  // the misreading the facts were given against (bench 2026-10-09, French). Taking an order on is not held to it:
  // "Ayla, get wood and Vex mine stone" gives Vex an order with no comma after his name (bench: Vex 0/3 when held).
  if (answersAsHers && reply.route !== "act" && reply.route !== "later" && called.length > 0) {
    throw new SendBack(`"spoken_to" includes you, but the message calls ${called.join(", ")} by name and names you without calling you: it speaks to ${called.join(", ")}, about you; "route" is "ignore"`, "named-not-called");
  }
  // The line answers someone else who just spoke to its speaker, and names nobody: a reply that speaks to her and
  // answers it ignores the fact given in the prompt (bench 2026-10-09, "ok j'arrive").
  if (answersAsHers && answering !== null) {
    throw new SendBack(`"spoken_to" includes you, but this message names nobody and ${answering} spoke to ${input.message.username} just before it: it answers ${answering}, not you; "route" is "ignore"`, "answers-other");
  }
  // Only her own name, or a list that named nobody but the speaker, means her: "everyone"/"unclear" lines stay hers
  // to let pass (the bench: held to them too, she answered every line to "Opus").
  const named = to.some((name) => name.toLowerCase() === self) || (given.length > 0 && listeners.length === 0);
  if (reply.route === "ignore" && named) {
    throw new SendBack(`"spoken_to" is ${JSON.stringify(to)}, which includes you: answer it ("talk", "say" may be ""), take it on, or stop; never "ignore"`, "spoken-to-you-not-ignore");
  }
  if (reply.route === "later" && !canWait) throw new SendBack(`"later" is not a route now: you work for nobody else, so a request is "act"`, "later-not-a-route");
}
