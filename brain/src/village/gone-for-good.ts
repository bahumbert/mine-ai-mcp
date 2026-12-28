// When a bot this one waits on (a move's partner, an unfinished warehouse's builder) is gone for good, and what ends
// then: in no list of the bots playing for longer than the relation setting `goneForGoodMinutes` (wall time, kept in the
// village note, so a restart does not start it over), and looked for by this run long enough that a team started one bot
// at a time is in. A bot that left the board looks for nobody, so a stop of all bots ends nothing.
import { sameOwner } from "../../../src/world/plots.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { VillageDeps } from "./controller.ts";
import type { VillageNote } from "./memory-note.ts";
import type { EndedWarehouse } from "./places-note.ts";

/** A run ends nothing before it has looked this long for a bot: the roster adds a team one at a time, each on a model slot. */
export const ABSENCE_SEEN_MS = 10 * 60_000;

const MINUTE_MS = 60_000;

/** What the look reads of the village part it belongs to, and what it asks it to end. */
export interface WaitingBot {
  readonly deps: Pick<VillageDeps, "self" | "settings" | "board" | "memory" | "otherAgents" | "wallNow" | "now">;
  readonly note: () => VillageNote;
  readonly save: (note: VillageNote) => void;
  readonly endPending: (why: string) => void;
  /** Releases an unfinished warehouse's rows and tells its end. */
  readonly dropWarehouse: (ended: EndedWarehouse) => void;
}

/** One bot's look, at each status, for those it waits on. */
export class GoneForGood {
  /** Monotonic time this run first missed each name (lower case). */
  private readonly missedSince = new Map<string, number>();

  constructor(private readonly bot: WaitingBot) {}

  /** Ends the pending move whose partner is gone for good or gave this bot up, and drops the warehouse left unfinished. */
  atStatus(): void {
    // Removed while this status was in flight: the others left the lists with it, and none of them is missing.
    if (!this.bot.deps.board.isLocal(this.bot.deps.self)) return;
    const unfinished = this.unfinishedWarehouse();
    const partner = this.bot.note().pending?.partner;
    const gone = this.look([partner, unfinished?.builder].flatMap((name) => name ?? []));
    if (partner !== undefined) this.endMoveWith(partner, gone.has(partner.toLowerCase()));
    if (unfinished !== null && gone.has(unfinished.builder.toLowerCase())) this.bot.dropWarehouse({ ended: unfinished.door, builder: unfinished.builder, ...(unfinished.begun !== undefined && { begun: unfinished.begun }) });
  }

  /** Keeps in the note since when each of `waitedOn` is missing; returns those (lower case) gone for good. */
  private look(waitedOn: readonly string[]): ReadonlySet<string> {
    const { deps } = this.bot;
    const wall = (deps.wallNow ?? Date.now)();
    const now = (deps.now ?? monotonicNow)();
    const noted = this.bot.note().away ?? {};
    const playing = deps.otherAgents();
    const away: Record<string, string> = {};
    const gone = new Set<string>();
    for (const name of waitedOn) {
      if (playing.some((other) => sameOwner(other, name))) continue;
      const key = name.toLowerCase();
      const since = noted[key] ?? new Date(wall).toISOString();
      const missed = this.missedSince.get(key) ?? now;
      away[key] = since;
      this.missedSince.set(key, missed);
      if (wall - Date.parse(since) > deps.settings.goneForGoodMinutes * MINUTE_MS && now - missed >= ABSENCE_SEEN_MS) gone.add(key);
    }
    for (const key of this.missedSince.keys()) if (away[key] === undefined) this.missedSince.delete(key);
    if (JSON.stringify(away) !== JSON.stringify(noted)) {
      const { away: _, ...note } = this.bot.note();
      this.bot.save({ ...note, ...(Object.keys(away).length > 0 && { away }) });
    }
    return gone;
  }

  private endMoveWith(partner: string, gone: boolean): void {
    const { board, self, memory } = this.bot.deps;
    if (gone) {
      this.bot.save({ ...this.bot.note(), gaveUp: [...new Set([...(this.bot.note().gaveUp ?? []), partner])] });
      memory.rememberOwnOutcome(`${partner} has been out of the game for a long time: you no longer wait for it, and the move you agreed is off; choose other work.`);
      this.bot.endPending(`${partner} is gone for good`);
      board.endMove(self, partner);
    } else if (board.gaveUp(partner, self)) {
      memory.rememberOwnOutcome(`${partner} stopped waiting for you while you were away: the move you agreed is off; choose other work.`);
      this.bot.endPending(`${partner} stopped waiting for me`);
    }
  }

  /** The warehouse of another member's that was told and never ready; null with none. A row's own note tells no `facing`. */
  private unfinishedWarehouse() {
    const { memory, self } = this.bot.deps;
    const note = memory.villagePlaces;
    return note !== null && note.ready !== true && note.source !== "built" && note.facing !== undefined && !sameOwner(note.builder, self) ? note : null;
  }
}
