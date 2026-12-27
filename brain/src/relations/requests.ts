// The requests I make of a partner: opened when my line asks, answered by their next lines, ignored when nobody answers in time.
import { cutChatLines } from "../body.ts";
import { isItemId } from "../newest-registry.ts";
import type { RelationBook } from "./book.ts";
import { withScoreEvent } from "./score.ts";
import { MINUTE_MS, type OpenRequest, type Relation, type Scoring } from "./types.ts";

const MAX_OPEN_REQUESTS = 3;
/** An agreed request nobody reports done is forgotten after this long, with no score (not one a doer's code still has to report: `awaitsCode`). */
const AGREED_FORGET_MS = 30 * MINUTE_MS;
const MAX_WHAT = 200;
/** Two chat lines of 256 characters, the space between and one more: a kept line is cut for the chat as the said one is. */
const MAX_LINE = 514;

/** What a partner bot's code answers to my ask: "dropped" is an order that ended with no answer. */
export type RequestAnswer = "agreed" | "refused" | "done" | "dropped";

export interface ExpireOptions {
  /** The brain just started: requests older than the answer time were not watched, so they are dropped, never ignored. */
  readonly atLoad?: boolean;
  /** A line from this partner is heard and not yet decided: nothing expires. */
  readonly waiting?: boolean;
  /** The partner is no longer in the game: what is due is dropped, never ignored. */
  readonly offline?: boolean;
  /** The partner is a character of this brain, on the board: what its code agreed to stays until its code reports the end. */
  readonly doerOnBoard?: boolean;
}

export interface AskOptions {
  /** My line that asks. */
  readonly line?: string;
  /** As `ExpireOptions.doerOnBoard`. */
  readonly doerOnBoard?: boolean;
}

/** Runs of white space made single, the ends cut: an asking line and a heard text are compared so. */
const oneSpaced = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** Whether the doer's code still has to report this request's end. */
const awaitsCode = (q: OpenRequest, doerOnBoard: boolean | undefined): boolean => doerOnBoard === true && q.byCode === true;

/** At most three open: the oldest go, never the new one, nor one the doer's code still has to report. */
function capped(requests: readonly OpenRequest[], doerOnBoard: boolean | undefined): OpenRequest[] {
  let over = requests.length - MAX_OPEN_REQUESTS;
  return requests.filter((q, i) => {
    if (over <= 0 || i === requests.length - 1 || awaitsCode(q, doerOnBoard)) return true;
    over -= 1;
    return false;
  });
}

/** What was asked, on one line and cut: it can be another bot's model output, and it is printed on my prompt's lines. */
const requestText = (what: string): string => oneSpaced(what).slice(0, MAX_WHAT);

/** The open request the doer's agreement made for my line `line` before my own ask was noted: the text it heard holds it, or is a chat line of it. */
function openedByAnswerFor(r: Relation, line: string): OpenRequest | undefined {
  if (line === "") return undefined;
  return r.requests.find((q) => q.byAnswer === true && q.line !== undefined && (q.line.includes(line) || cutChatLines(line).includes(q.line)));
}

/** `opened` is the ask of `line`: it takes my words and my line, and is no longer marked, so the same line asked again opens its own. */
function mergedAsk(r: Relation, opened: OpenRequest, what: string, line: string): Relation {
  const { byAnswer: _byAnswer, ...request } = opened;
  return { ...r, requests: r.requests.map((q) => (q === opened ? { ...request, what: requestText(what), line } : q)) };
}

/** A new request to the partner, or the one its agreement already opened for this line; the oldest goes when three are open (`capped`). */
export function openRequest(r: Relation, what: string, at: number, inRange: boolean, o: AskOptions = {}): Relation {
  const line = oneSpaced(o.line ?? "").slice(0, MAX_LINE);
  const opened = openedByAnswerFor(r, line);
  if (opened !== undefined) return mergedAsk(r, opened, what, line);
  const request: OpenRequest = { what: requestText(what), at, inRange, agreed: false, heard: false, ...(line !== "" && { line }) };
  return { ...r, requests: capped([...r.requests, request], o.doerOnBoard) };
}

/**
 * The doer of this brain agreed to an order it read in `heard`, a line of mine that no open request holds (my reply did
 * not mark it as asking): the request is opened here, agreed, with the doer's words. The heard text is kept whole (the
 * inbox bounds it): a burst can hold my line past `MAX_LINE`. No words or no text: unchanged.
 */
function openedByAnswer(r: Relation, heard: string, what: string, now: number): Relation {
  const line = oneSpaced(heard);
  if (line === "" || what.trim() === "") return r;
  const request: OpenRequest = { what: requestText(what), at: now, inRange: true, agreed: true, heard: true, byCode: true, byAnswer: true, line };
  return { ...r, requests: capped([...r.requests, request], true) };
}

/** How my prompt line and score reasons name a request: my words are a thing I asked for, the doer's (`byAnswer`) a sentence, so quoted. */
const named = (q: OpenRequest): string => (q.byAnswer === true ? `(${JSON.stringify(q.what)})` : `for ${q.what}`);

/** The partner's line answered open request `n` (1-based, in `requestLines` order); a refusal or a done closes it and scores, "dropped" closes it with no score, an agreement keeps it open. No request `n`: unchanged. */
export function answerRequest(r: Relation, n: number, answer: RequestAnswer, now: number, s: Scoring): Relation {
  const request = r.requests[n - 1];
  if (request === undefined) return r;
  if (answer === "agreed") return request.agreed ? r : { ...r, requests: r.requests.map((q) => (q === request ? { ...q, agreed: true } : q)) };
  const closed = { ...r, requests: r.requests.filter((q) => q !== request) };
  if (answer === "dropped") return closed;
  return answer === "refused"
    ? withScoreEvent(closed, { kind: "request_refused", why: `refused your request ${named(request)}` }, now, s)
    : withScoreEvent(closed, { kind: "request_helped", why: `helped with your request ${named(request)}` }, now, s);
}

/**
 * The 1-based number of the open request the heard text answers, 0 when none: only the one made in that very line. Those
 * whose line is `heard` (for the end of an order, only when code agreed to one of them), else those whose line lies in it
 * (a burst joins lines), else those of whose line `heard` is one of the two chat lines a long say is cut into. Of
 * several, the newest still to be answered: for "agreed" one code has not agreed to, for the end of an order one it has,
 * so a line asked twice leaves no agreed request behind.
 */
function requestSaidIn(r: Relation, heard: string, answer: RequestAnswer): number {
  const text = oneSpaced(heard);
  if (text === "") return 0;
  const asked = r.requests.flatMap((q, i) => (q.line === undefined ? [] : [{ n: i + 1, line: q.line, byCode: q.byCode === true }]));
  const equal = asked.filter((q) => q.line === text);
  // The end of an order goes first to what code agreed to: else that one stays "they agreed" for good.
  const within = equal.some((q) => q.byCode || answer === "agreed" || answer === "refused") ? equal : asked.filter((q) => text.includes(q.line));
  const matched = within.length > 0 ? within : asked.filter((q) => cutChatLines(q.line).includes(text));
  const agreedByCode = answer !== "agreed";
  return (matched.findLast((q) => q.byCode === agreedByCode) ?? matched.at(-1))?.n ?? 0;
}

/**
 * Another bot of this brain answered my ask on the board, `heard` being the text it heard: the request of that line is
 * answered as `answerRequest` does, and an agreement is marked `byCode`. No request holds the line: an agreement opens
 * one with `what`, the doer's words for its order; any other answer leaves `r` unchanged. A request still marked
 * `byAnswer` may come of a line that asked nothing, so a refusal of it closes it with no score.
 */
export function answerHeard(r: Relation, heard: string, answer: RequestAnswer, now: number, s: Scoring, what?: string): Relation {
  const n = requestSaidIn(r, heard, answer);
  if (n === 0) return answer === "agreed" && what !== undefined ? openedByAnswer(r, heard, what, now) : r;
  const unasked = answer === "refused" && r.requests[n - 1]?.byAnswer === true;
  const next = answerRequest(r, n, unasked ? "dropped" : answer, now, s);
  if (answer !== "agreed") return next;
  return { ...next, requests: next.requests.map((q, i) => (i === n - 1 ? { ...q, byCode: true as const } : q)) };
}

/** Whether the model's `answer` to my request `n` still counts: not for a request code already answered, nor for a refusal or a done while code closed a request of that partner just before (`closedByCode`: the numbers moved under the model). */
export function modelAnswerCounts(r: Relation, n: number, answer: RequestAnswer, closedByCode: boolean): boolean {
  const request = r.requests[n - 1];
  if (request === undefined || request.byCode === true) return false;
  return answer === "agreed" || !closedByCode;
}

/** A line from the partner was heard at `at`: each request asked before it is answered (its silence is never scored). The same record when none changes, so nothing is written. */
export function heardFrom(r: Relation, at: number): Relation {
  if (!r.requests.some((q) => !q.heard && q.at < at)) return r;
  return { ...r, requests: r.requests.map((q) => (!q.heard && q.at < at ? { ...q, heard: true } : q)) };
}

export interface ExpiredRequests {
  readonly relation: Relation;
  /** In earshot, never answered by any line: these score. */
  readonly ignored: readonly OpenRequest[];
  /** Not agreed but the partner spoke after the ask: dropped with no score. */
  readonly heardDropped: readonly OpenRequest[];
}

/** The item ids the words could spell, the last one possibly a plural ("oak", "logs" spells "oak_log"). */
function idsSpelt(words: readonly string[]): string[] {
  const last = words.at(-1)!;
  return [last, last.replace(/s$/u, ""), last.replace(/es$/u, "")].map((end) => [...words.slice(0, -1), end].join("_"));
}

/** Whether words `start` to `end` are part of a longer run that spells an item's id: "wheat" in "wheat seeds". */
function partOfLonger(words: readonly string[], start: number, end: number): boolean {
  return words.slice(0, start + 1).some((_, from) => words.some((_word, last) => last + 1 >= end && last + 1 - from > end - start && idsSpelt(words.slice(from, last + 1)).some(isItemId)));
}

/**
 * Whether the request's words name the item, one or many of it, as its id or in words ("oak_log", "oak logs"). Words
 * that are part of another item's name ("wheat seeds", "a stone_sword") name that one, by the game's own item ids.
 */
function namesItem(what: string, item: string): boolean {
  const words = what.toLowerCase().split(/[^a-z0-9]+/u).filter((word) => word !== "");
  const size = item.split("_").length;
  return words.some((_, at) => idsSpelt(words.slice(at, at + size)).includes(item) && !partOfLonger(words, at, at + size));
}

/**
 * Goods of these items came in from the partner: each open request that names one is paid, and goes with no score (the
 * trade or gift that brought them scores itself). One the doer's code still has to report stays: the report scores it.
 */
export function closePaid(r: Relation, items: readonly string[]): Relation {
  const kept = r.requests.filter((q) => q.byCode === true || !items.some((item) => namesItem(q.what, item)));
  return kept.length === r.requests.length ? r : { ...r, requests: kept };
}

/**
 * {@link closePaid} in the partner's record of the book; a partner I hold no record of is left without one. `closed` is
 * told when a request went: the numbers moved under a model that is answering one.
 */
export async function payRequests(book: Pick<RelationBook, "get" | "update">, partner: string, items: readonly string[], closed: () => void): Promise<void> {
  const record = items.length > 0 ? book.get(partner) : null;
  if (record === null || closePaid(record, items) === record) return;
  closed();
  await book.update(partner, (r) => closePaid(r, items));
}

/**
 * Whether I asked the partner for something after request `n`: in a later request (one its agreement opened is no later
 * ask), or otherwise at `otherAskAt` (wall time).
 */
export function askedLater(r: Relation, n: number, otherAskAt?: number): boolean {
  const request = r.requests[n - 1];
  if (request === undefined) return false;
  return (otherAskAt !== undefined && otherAskAt > request.at) || r.requests.some((q) => q.byAnswer !== true && q.at > request.at);
}

/** The requests that ran out: `ignored` are those in earshot nobody answered in time with any line; the rest are dropped without a score. */
export function expireRequests(r: Relation, now: number, answerMinutes: number, o: ExpireOptions = {}): ExpiredRequests {
  if (o.waiting === true || r.requests.length === 0) return { relation: r, ignored: [], heardDropped: [] };
  const kept: OpenRequest[] = [];
  const ignored: OpenRequest[] = [];
  const heardDropped: OpenRequest[] = [];
  for (const q of r.requests) {
    const age = now - q.at;
    // After a restart the order code agreed to is gone, so nothing will report it: dropped.
    if (o.atLoad === true && q.byCode === true) continue;
    if (awaitsCode(q, o.doerOnBoard) || (q.agreed ? age <= AGREED_FORGET_MS : age < answerMinutes * MINUTE_MS)) kept.push(q);
    else if (q.agreed) continue;
    else if (q.heard) heardDropped.push(q);
    else if (q.inRange && o.atLoad !== true && o.offline !== true) ignored.push(q);
  }
  return kept.length === r.requests.length ? { relation: r, ignored, heardDropped } : { relation: { ...r, requests: kept }, ignored, heardDropped };
}

/** The requests that ran out are closed and each ignored one scores, as one change. */
export function withExpiredRequests(r: Relation, now: number, s: Scoring, o: ExpireOptions = {}): Relation {
  const { relation, ignored } = expireRequests(r, now, s.score.requestAnswerMinutes, o);
  return ignored.reduce((acc, q) => withScoreEvent(acc, { kind: "request_ignored", why: `did not answer when you asked for ${q.what}` }, now, s), relation);
}

/** "1. You asked Theo for 5 oak_log 1 min ago." for each open request, numbered as `answerRequest` counts. */
export function requestLines(r: Relation, partner: string, now: number): string[] {
  return r.requests.map((q, i) => `${i + 1}. You asked ${partner} ${named(q)} ${Math.max(0, Math.floor((now - q.at) / MINUTE_MS))} min ago${q.agreed ? "; they agreed" : ""}.`);
}
