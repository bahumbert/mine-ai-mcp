// The content checks a chat-tier reply must pass before it is read: a reply that contradicts the facts the prompt gave goes back.
import { orderCapSendBack } from "./chat-limit-notes.ts";
import { carriesTrade, type ChatReply } from "./chat-reply.ts";
import type { ChatInput, MessageType, Route } from "./mind.ts";
import { SendBack } from "./model-ask.ts";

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

/** What a yes to the speaker's order goes back with when the mood roll turned their orders down (plan 2026-12-25-vg1-talk T7). */
export const orderRefusalNote = (speaker: string): string => `you do not follow ${speaker}'s orders now, so "act" and "later" would start nothing: say so in your own way, or offer something else, with "route" "talk"`;

/** The send-backs a reply that takes on an order gets, each once per line: the reply after one stands as written. */
export class OrderSendBacks {
  private refusalSentBack = false;
  private capSentBack = false;

  constructor(private readonly input: ChatInput, private readonly typeHold: MessageTypeHold) {}

  /**
   * Throws {@link SendBack} the first time this reply may not take the order on: the roll refused it (T7), else the
   * speaker's open orders are at the cap (spec 2026-11-18-chat-flood-bounds D4).
   */
  check(route: Route, type: MessageType | undefined, trade: boolean): void {
    const refusal = this.input.orderRefusal;
    // A refused order is not held to the cap: it is refused whatever its count.
    if (refusal !== undefined) {
      if (this.refusalSentBack || trade || (route !== "act" && route !== "later")) return;
      this.refusalSentBack = true;
      this.typeHold.note(route, type); // retyped "request" after this, it takes no order, as after a type send-back
      throw new SendBack(refusal, "order-refusal");
    }
    const atCap = this.capSentBack ? null : orderCapSendBack(route, trade, this.input.speakerOrders, this.input.message.username);
    if (atCap === null) return;
    this.capSentBack = true;
    throw new SendBack(atCap, "order-cap");
  }
}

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
