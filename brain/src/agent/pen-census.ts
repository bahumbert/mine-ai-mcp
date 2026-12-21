// The census of a fenced pen: one whole read of its animals, gate and fences, saved on its note (plan 2026-12-14-animal-farm-herd e3).
import { sameDimension } from "../bot-data-sql.ts";
import { penState, planPen } from "../building/pen.ts";
import type { KnownPen, PenCensus } from "../memory.ts";
import type { AnimalsRead, BotRuntime, BotSnapshot, McpBotRuntime } from "../runtime-client.ts";

/** What a pen read needs of the runtime: the ring's blocks, the gate's `open` and the animals in the box (`view_animals`). */
type PenRuntime = Pick<BotRuntime, "blocksIn" | "cellsAt"> & Pick<McpBotRuntime, "viewAnimals">;

/** A whole read of a pen: its census without the stamps. */
type PenReading = Omit<PenCensus, "seenAt" | "changedAt">;

/**
 * The part of an agent memory the pen read needs: its pen, the pen notes being saved now (a count), the save of a pen note
 * (awaited) and of a changed census (queued, never writing `pen`).
 */
export interface PenHolder {
  pen: KnownPen | null;
  readonly penSaves: number;
  savePen(pen: KnownPen | null): Promise<boolean>;
  saveCensus(pen: KnownPen): void;
}

/** What a read at once answers (see {@link censusNow}). */
export type CensusAnswer =
  | { readonly kind: "census"; readonly census: PenCensus }
  | { readonly kind: "not_loaded" }
  | { readonly kind: "failed"; readonly error: string }
  | { readonly kind: "no_pen" };

/** What `refresh` answers: the answer of the read it made, or `skipped` when it made none (no pen, another dimension, too far, or a census seen under 30 s ago). */
export type RefreshAnswer = CensusAnswer | { readonly kind: "skipped" };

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

/** The pen read of one agent: its failure streak and the read under way. */
interface PenReader {
  /** The read before a goal call or a chat line: only near the gate, in the pen's dimension, unless the census on the note was seen under 30 s ago. */
  refresh(runtime: PenRuntime, snapshot: BotSnapshot): Promise<RefreshAnswer>;
  /** A read at once, whatever the age of the census on the note. */
  census(runtime: PenRuntime): Promise<CensusAnswer>;
}

/**
 * The reader of one agent's pen. A read that does not load the whole pen, or leaves a ring cell unread, keeps the last
 * census. A whole read refreshes `seenAt` in memory; a changed count is kept in memory at once and its note queued without
 * waiting (plan 2026-12-21-ranching-r4-prep Task 3). A failed read keeps the last census and is logged once per failure
 * streak, whatever made it fail. A pen saved while the read awaits is newer, and so is one still being saved when it ends:
 * the read is dropped. `stamp` is the wall clock of `seenAt`: the 30 s window compares it to the note's own `seenAt`, so
 * only a whole read opens it (an attempt that loaded nothing leaves no mark, plan 2026-12-20-ranching-r1-fixes-a2 B3).
 */
export function penReader(holder: PenHolder, log: (line: string) => void, stamp: () => string = () => new Date().toISOString()): PenReader {
  let failing = false;
  let inFlight: Promise<CensusAnswer> | null = null;
  /** A read already under way answers a second ask: two reads of one pen at once would judge each other's save as a changed pen. */
  function census(runtime: PenRuntime): Promise<CensusAnswer> {
    if (inFlight !== null) return inFlight;
    const reading = readNow(runtime).finally(() => { inFlight = null; });
    inFlight = reading;
    return reading;
  }
  /** A read that failed: the last census stays, and the first failure of a streak says why. */
  function failed(reason: string): CensusAnswer {
    if (!failing) log(`could not read the animals of your pen: ${reason}`);
    failing = true;
    return { kind: "failed", error: reason };
  }
  async function readNow(runtime: PenRuntime): Promise<CensusAnswer> {
    const pen = holder.pen;
    if (pen === null) return { kind: "no_pen" };
    try {
      const read = await readPen(runtime, pen);
      if (read === null) {
        failing = false;
        return { kind: "not_loaded" };
      }
      if (holder.pen !== pen) return failed("the pen note changed while its animals were read");
      if (holder.penSaves > 0) return failed("the pen note is being saved");
      const kept = keptCensus(pen, read, stamp());
      holder.pen = kept.pen;
      if (kept.changed) holder.saveCensus(kept.pen);
      failing = false;
      return { kind: "census", census: kept.pen.census! };
    } catch (error) {
      return failed(String(error));
    }
  }
  /** Whether the census on the note was seen under 30 s ago by `stamp`'s clock (a stamp ahead of the clock does not count). */
  function seenRecently(pen: KnownPen): boolean {
    if (pen.census === undefined) return false;
    const age = Date.parse(stamp()) - Date.parse(pen.census.seenAt);
    return age >= 0 && age < PEN_READ_MS;
  }
  async function refresh(runtime: PenRuntime, snapshot: BotSnapshot): Promise<RefreshAnswer> {
    const pen = holder.pen;
    if (pen === null || !sameDimension(snapshot.dimension, pen.dimension)) return { kind: "skipped" };
    if (Math.hypot(snapshot.position.x - pen.gate.x, snapshot.position.z - pen.gate.z) > PEN_READ_RANGE) return { kind: "skipped" };
    if (seenRecently(pen)) return { kind: "skipped" };
    return census(runtime);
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
 * The pen read before a goal call (`caringFor`) and before a chat line: when the bot has a pen in its dimension within 48
 * blocks of its gate, reads it unless the census on the note was seen under 30 s ago, and saves a changed census on the
 * note. An attempt that loaded nothing or failed does not hide the next read. A runtime with no `viewAnimals` reads
 * nothing and logs nothing.
 */
export async function refreshPen(holder: PenHolder, runtime: BotRuntime, snapshot: BotSnapshot, log: (line: string) => void): Promise<RefreshAnswer> {
  if (!readsAnimals(runtime)) return { kind: "skipped" };
  return readerOf(holder, log).refresh(runtime, snapshot);
}

/** A read of the pen at once, through the same reader: what a caller needing a fresh census (plan e5) asks for. */
export async function censusNow(holder: PenHolder, runtime: BotRuntime, log: (line: string) => void): Promise<CensusAnswer> {
  if (!readsAnimals(runtime)) return { kind: "failed", error: "this runtime cannot read the animals of a pen" };
  return readerOf(holder, log).census(runtime);
}
