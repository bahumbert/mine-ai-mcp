// The census of a fenced pen: one whole read of its animals, gate and fences, saved on its note (plan 2026-12-14-animal-farm-herd e3).
import { sameDimension } from "../bot-data-sql.ts";
import { penState, planPen } from "../building/pen.ts";
import { penKey, type KnownPen, type PenCensus } from "../memory.ts";
import type { AnimalsRead, BotRuntime, BotSnapshot, McpBotRuntime } from "../runtime-client.ts";

/** What a pen read needs of the runtime: the ring's blocks, the gate's `open` and the animals in the box (`view_animals`). */
type PenRuntime = Pick<BotRuntime, "blocksIn" | "cellsAt"> & Pick<McpBotRuntime, "viewAnimals">;

/** A whole read of a pen: its census without the stamps. */
type PenReading = Omit<PenCensus, "seenAt" | "changedAt">;

/**
 * The part of an agent memory the pen read needs: its pens, the pens notes being saved now (a count), a census kept in the
 * list with its note queued (`saveCensus`, never awaited) and a census kept with no note (`keepSeen`, a count that did not change).
 */
export interface PenHolder {
  readonly pens: readonly KnownPen[];
  readonly penSaves: number;
  saveCensus(pen: KnownPen): void;
  keepSeen(pen: KnownPen): void;
}

/** What a read at once answers (see {@link censusNow}). */
export type CensusAnswer =
  | { readonly kind: "census"; readonly census: PenCensus }
  | { readonly kind: "not_loaded" }
  | { readonly kind: "failed"; readonly error: string }
  | { readonly kind: "no_pen" };

/** What `refresh` answers for one pen it read: the pen's key and the answer of its read. A pen it made no read of (another dimension, too far, a census seen under 30 s ago) has none. */
export interface PenAnswer { readonly key: string; readonly answer: CensusAnswer }

/** How old the census on the note must be before the pen is read again at a goal call or a chat line: an attempt that loaded nothing does not count. */
const PEN_READ_MS = 30_000;
/** How far from the gate the pen is read, horizontally (the spec's 48 blocks; the tool counts a box loaded only within its own 32). */
export const PEN_READ_RANGE = 48;
/** The margin of the animal read around the pen's inside box: the margin must be loaded too for a read to count as loaded. */
const PEN_READ_MARGIN = 4;

/** Only `McpBotRuntime` has `view_animals`: a runtime without it (a fake of a test that never meant a pen) reads nothing. */
function readsAnimals(runtime: BotRuntime): runtime is BotRuntime & Pick<McpBotRuntime, "viewAnimals"> {
  return "viewAnimals" in runtime && typeof runtime.viewAnimals === "function";
}

/**
 * One whole read of the pen: its animals inside the inside box, the gate's `open` and the ring's gone fences and gate cells.
 * Null when the pen is not loaded (`view_animals` `loaded` false) or a ring cell is unread: no census then, the last kept.
 */
async function readPen(runtime: PenRuntime, pen: KnownPen): Promise<PenReading | null> {
  const plan = planPen(pen.gate, pen.facing, pen.size, pen.gates ?? 1);
  const animals = await runtime.viewAnimals(plan.inside.min, plan.inside.max, PEN_READ_MARGIN);
  if (!animals.loaded) return null;
  const area = await runtime.blocksIn(plan.box.min, plan.box.max);
  const cells = await runtime.cellsAt(plan.gates);
  const state = penState(area, plan, cells.map((cell) => cell.open ?? null));
  if (state.unread.length > 0) return null;
  return { animals: countAnimals(animals), gateOpen: state.gateOpen, gateMissing: state.gatesMissing.length, gone: state.gone.length };
}

/** The animals inside per kind, adults and young (an unknown age is in neither), by name; a kind with none inside is left out. */
function countAnimals(read: AnimalsRead): PenReading["animals"] {
  const counts = new Map<string, { adults: number; young: number }>();
  for (const group of read.groups) {
    if (group.age === "unknown" || group.inside === 0) continue;
    const kind = counts.get(group.name) ?? { adults: 0, young: 0 };
    counts.set(group.name, group.age === "adult" ? { ...kind, adults: kind.adults + group.inside } : { ...kind, young: kind.young + group.inside });
  }
  return [...counts].map(([name, kind]) => ({ name, ...kind })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Whether two censuses agree on every count (their stamps aside). */
function sameCount(last: PenCensus, read: PenReading): boolean {
  return last.gateOpen === read.gateOpen && last.gateMissing === read.gateMissing && last.gone === read.gone
    && last.animals.length === read.animals.length
    && last.animals.every((kind, index) => kind.name === read.animals[index]?.name && kind.adults === read.animals[index]?.adults && kind.young === read.animals[index]?.young);
}

/** The pen after a whole read: `seenAt` always; `changedAt` and `previous` only when a count changed. */
function keptCensus(pen: KnownPen, read: PenReading, stamp: string): { readonly pen: KnownPen; readonly changed: boolean } {
  const last = pen.census;
  if (last !== undefined && sameCount(last, read)) return { pen: { ...pen, census: { ...last, seenAt: stamp } }, changed: false };
  return { pen: { ...pen, census: { ...read, seenAt: stamp, changedAt: stamp }, ...(last !== undefined && { previous: last }) }, changed: true };
}

/** The pen read of one agent: its failure streak and the read under way, each per pen. */
interface PenReader {
  /** The read before a goal call or a chat line: each pen near its gate, in the bot's dimension, not seen under 30 s ago, nearest first, one after the other. */
  refresh(runtime: PenRuntime, snapshot: BotSnapshot): Promise<readonly PenAnswer[]>;
  /** A read of one pen at once, whatever the age of its census. */
  census(runtime: PenRuntime, pen: KnownPen | null): Promise<CensusAnswer>;
}

/**
 * The reader of one agent's pens. A read that does not load the whole pen, or leaves a ring cell unread, keeps the last
 * census. A whole read refreshes `seenAt` in memory; a changed count is kept in memory at once and its note queued without
 * waiting (plan 2026-12-21-ranching-r4-prep Task 3). A failed read keeps the last census and is logged once per failure
 * streak of its pen, whatever made it fail. A pen replaced or dropped while its read awaits, and one read while a pens note
 * is being saved, are dropped (plan 2026-12-21-several-pens D2). `stamp` is the wall clock of `seenAt`: the 30 s window
 * compares it to the note's own `seenAt`, so only a whole read opens it (an attempt that loaded nothing leaves no mark,
 * plan 2026-12-20-ranching-r1-fixes-a2 B3).
 */
export function penReader(holder: PenHolder, log: (line: string) => void, stamp: () => string = () => new Date().toISOString()): PenReader {
  const failing = new Set<string>();
  const inFlight = new Map<string, Promise<CensusAnswer>>();
  /** A read already under way answers a second ask for the same pen: two reads of one pen at once would judge each other's save as a changed pen. */
  function census(runtime: PenRuntime, pen: KnownPen | null): Promise<CensusAnswer> {
    if (pen === null) return Promise.resolve({ kind: "no_pen" });
    const key = penKey(pen);
    const under = inFlight.get(key);
    if (under !== undefined) return under;
    const reading = readNow(runtime, pen, key).finally(() => { inFlight.delete(key); });
    inFlight.set(key, reading);
    return reading;
  }
  /** A read that failed: the last census stays, and the first failure of a pen's streak says why. */
  function failed(key: string, reason: string): CensusAnswer {
    if (!failing.has(key)) log(`could not read the animals of your pen at ${key}: ${reason}`);
    failing.add(key);
    return { kind: "failed", error: reason };
  }
  async function readNow(runtime: PenRuntime, pen: KnownPen, key: string): Promise<CensusAnswer> {
    try {
      const read = await readPen(runtime, pen);
      if (read === null) {
        failing.delete(key);
        return { kind: "not_loaded" };
      }
      if (holder.pens.find((kept) => penKey(kept) === key) !== pen) return failed(key, "the pen note changed while its animals were read");
      if (holder.penSaves > 0) return failed(key, "the pen note is being saved");
      const kept = keptCensus(pen, read, stamp());
      if (kept.changed) holder.saveCensus(kept.pen);
      else holder.keepSeen(kept.pen);
      failing.delete(key);
      return { kind: "census", census: kept.pen.census! };
    } catch (error) {
      return failed(key, String(error));
    }
  }
  /** Whether the census on the note was seen under 30 s ago by `stamp`'s clock (a stamp ahead of the clock does not count). */
  function seenRecently(pen: KnownPen): boolean {
    if (pen.census === undefined) return false;
    const age = Date.parse(stamp()) - Date.parse(pen.census.seenAt);
    return age >= 0 && age < PEN_READ_MS;
  }
  /** How far the bot is from the pen's gate, horizontally; infinite for a pen of another dimension. */
  const distance = (pen: KnownPen, snapshot: BotSnapshot): number => (sameDimension(snapshot.dimension, pen.dimension) ? Math.hypot(snapshot.position.x - pen.gate.x, snapshot.position.z - pen.gate.z) : Infinity);
  async function refresh(runtime: PenRuntime, snapshot: BotSnapshot): Promise<readonly PenAnswer[]> {
    // A failure streak belongs to a pen that is still kept: a new pen at the gate of a dropped one starts clean.
    for (const key of failing) if (!holder.pens.some((pen) => penKey(pen) === key)) failing.delete(key);
    const due = holder.pens.filter((pen) => distance(pen, snapshot) <= PEN_READ_RANGE && !seenRecently(pen))
      .sort((a, b) => distance(a, snapshot) - distance(b, snapshot));
    const answers: PenAnswer[] = [];
    for (const pen of due) answers.push({ key: penKey(pen), answer: await census(runtime, pen) });
    return answers;
  }
  return { refresh, census };
}

/** One reader per agent memory, as `house-opportunities.ts` keeps one `HomeSurvey` per runtime. */
const readers = new WeakMap<PenHolder, PenReader>();

function readerOf(holder: PenHolder, log: (line: string) => void): PenReader {
  const existing = readers.get(holder);
  if (existing !== undefined) return existing;
  const created = penReader(holder, log);
  readers.set(holder, created);
  return created;
}

/**
 * The pen reads before a goal call (`caringFor`) and before a chat line: each pen in the bot's dimension within 48 blocks
 * of its gate is read unless the census on its note was seen under 30 s ago, nearest first, one after the other, and a
 * changed census is saved on the notes. Answers one entry per pen read (none when none was due). An attempt that loaded
 * nothing or failed does not hide the next read. A runtime with no `viewAnimals` reads nothing and logs nothing.
 */
export async function refreshPen(holder: PenHolder, runtime: BotRuntime, snapshot: BotSnapshot, log: (line: string) => void): Promise<readonly PenAnswer[]> {
  if (!readsAnimals(runtime)) return [];
  return readerOf(holder, log).refresh(runtime, snapshot);
}

/**
 * A read of one pen at once, through the same reader: what a caller needing a fresh census (plan e5) asks for. The pen
 * is the one given (`null`: none, answers `no_pen`); only an omitted argument means the first pen of the list.
 */
export async function censusNow(holder: PenHolder, runtime: BotRuntime, log: (line: string) => void, pen?: KnownPen | null): Promise<CensusAnswer> {
  if (!readsAnimals(runtime)) return { kind: "failed", error: "this runtime cannot read the animals of a pen" };
  return readerOf(holder, log).census(runtime, pen === undefined ? holder.pens[0] ?? null : pen);
}
