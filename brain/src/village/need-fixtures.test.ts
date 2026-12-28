// The rig of the village board's need tests (`need-board*.test.ts`): a board on a manual clock, the members on it, the
// need they post and the one Theo has taken.
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { Position } from "../runtime-client.ts";
import { VillageBoard, type VillagePeer } from "./board.ts";
import type { Need, NeedDraft, NeedEnd } from "./need.ts";
import type { NeedJournalEvent } from "./notes.ts";

export const t0 = 1_000_000;
export const minute = 60_000;

// Needs (spec D4 bounds table): a need is posted, whispered, taken and ended by its bounds on the injected clock.
export const bounds = { answerMs: 2 * minute, startMs: 10 * minute, quietMs: 15 * minute };
export const needDraft = (overrides: Partial<NeedDraft> = {}): NeedDraft => ({
  id: "need-1", poster: "Finn", items: [{ item: "spruce_log", count: 64 }], activity: "woodcutting", to: ["Ayla", "Theo"], bounds, ...overrides,
});

/** A board of needs on a manual fake clock, with the journal it writes. */
export function needBoard() {
  const clock = createFakeClock({ mode: "manual", startMs: t0 });
  const journal: NeedJournalEvent[] = [];
  const b = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => clock.now(), log: () => {}, journal: (event) => journal.push(event) });
  return { b, clock, journal };
}

/** A member on the board: it records the needs it is told to expect, the ends it hears of and the need lines of its journal, and stands at `at`. */
export function member(at: Position | null = null) {
  const ended: { id: string; why: NeedEnd }[] = [];
  const expected: string[] = [];
  const lines: NeedJournalEvent[] = [];
  const fake: VillagePeer & { ended: typeof ended; expected: string[]; lines: NeedJournalEvent[] } = {
    ended,
    expected,
    lines,
    needEnded: (need: Need, why: NeedEnd) => { ended.push({ id: need.id, why }); },
    expect: (need: Need) => { expected.push(need.id); },
    needJournal: (event: NeedJournalEvent) => { lines.push(event); },
    position: () => at,
  };
  return fake;
}

export const gained = (item: string, count: number) => [{ item, count }];

/** The takers near the poster, as its tick names them. */
export const NEAR = new Set(["theo"]);

/** Finn's need of 4 spruce_log and 2 stone, whispered to Theo and taken by it. */
export function takenByTheo() {
  const made = needBoard();
  made.b.join("Finn", member());
  made.b.join("Theo", member());
  made.b.postNeed(needDraft({ to: ["Theo"], items: [...gained("spruce_log", 4), ...gained("stone", 2)] }));
  made.b.whispered("need-1", ["Theo"]);
  made.b.takeNeed("need-1", "Theo");
  return made;
}
