// A bot's record of the players about its village (spec players-in-villages D1-D2): who is one, which rows are a
// neighbour's, and the words said of them. `controller.ts` gives it each status and each card, and keeps the note.
import { sameOwner } from "../../../src/world/plots.ts";
import type { VillageDeps } from "./controller.ts";
import type { VillageKnowledge } from "./knowledge.ts";
import type { VillageNote } from "./memory-note.ts";
import { markNeighbours } from "./neighbour-mark.ts";
import { withOlderMembers, withSeenNames } from "./player-evidence.ts";
import { mergeWords, type PlayerWord } from "./player-words.ts";

/** What the record reads and writes of the bot it belongs to. */
export interface PlayerKeeping {
  readonly deps: Pick<VillageDeps, "self" | "runtime" | "memory" | "otherAgents" | "journal">;
  readonly knows: Pick<VillageKnowledge, "isAgent" | "isNeighbour" | "liveWords" | "wall">;
  readonly note: () => VillageNote;
  readonly save: (note: VillageNote) => void;
  readonly tellMembers: () => void;
}

export class VillagePlayers {
  /** Whether the stored note was recalled: until then no player is recorded, so a note not read is never written over. */
  private recalled = false;
  /** Whether a read of the rows for an older note's players is out. */
  private reading = false;
  /** The neighbours journaled in this run (lower case). */
  private readonly journaled = new Set<string>();

  constructor(private readonly owner: PlayerKeeping) {
    owner.deps.runtime.setNeighbourRule?.((name) => owner.knows.isNeighbour(name));
  }

  noteRecalled(): void {
    this.recalled = true;
  }

  /** Records who is a player among `listed` (`player-evidence.ts`), then marks the rows held again: a word may lapse too. */
  saw(listed: readonly string[]): void {
    if (!this.recalled) return;
    const { deps: { self, otherAgents }, knows, note, save } = this.owner;
    const next = withSeenNames(note(), { self, listed, otherAgents: otherAgents(), isAgent: (name) => knows.isAgent(name) });
    if (next !== note()) save(next);
    this.markRows();
  }

  /**
   * Gives a note from before players were kept its built yes (`withOlderMembers`), from the store's rows read whole:
   * until such a read answers, no row is marked and no card's word is taken. The next status reads again after a read
   * that failed or was cut short (the memory's own read of the rows logs that).
   */
  async readOlder(): Promise<void> {
    const { deps: { self, runtime }, knows, note, save } = this.owner;
    if (!this.recalled || this.reading || note().players !== undefined) return;
    this.reading = true;
    try {
      const read = await runtime.readProtectedRegions();
      if (!read.complete) return;
      save(withOlderMembers(note(), read.values, { self, isAgent: (name) => knows.isAgent(name) }, new Date(knows.wall()).toISOString()));
      this.markRows();
    } catch {
      // Nothing is kept: the next status reads again.
    } finally {
      this.reading = false;
    }
  }

  /**
   * The words of players a card tells (D2), or this bot's own, that still hold, merged with those kept that do; the rows are marked and the
   * members told again only when a word changed. None is taken before the note is recalled and keeps players.
   */
  keepWords(told: readonly PlayerWord[]): void {
    const { knows, note } = this.owner;
    if (!this.recalled || note().players === undefined) return;
    const held = knows.liveWords();
    const words = mergeWords(held, knows.liveWords(told));
    if (JSON.stringify(words) !== JSON.stringify(held)) this.keep(words);
  }

  /** Keeps a yes as built once its house makes the player a member: it never lapses then. */
  noteBuilt(members: readonly string[]): void {
    const words = this.owner.knows.liveWords();
    const isNewlyBuilt = (word: PlayerWord) => word.answer === "yes" && word.built !== true && members.some((member) => sameOwner(member, word.name));
    const built = words.filter(isNewlyBuilt);
    if (built.length === 0) return;
    this.keep(words.map((word) => (built.includes(word) ? { ...word, built: true } : word)));
    for (const { name } of built) this.journal("player_built", name);
  }

  private keep(players: readonly PlayerWord[]): void {
    this.owner.save({ ...this.owner.note(), players });
    this.markRows();
    this.owner.tellMembers();
  }

  /**
   * Marks the neighbours' rows of the list held, in place (the runtime answers with the same marks); a new neighbour is
   * journaled. A changed mark changes which rows are land, and no later read of the rows would tell: the surveys held are
   * dropped here.
   */
  private markRows(): void {
    const { memory, runtime } = this.owner.deps;
    const { areas } = memory;
    const marked = markNeighbours(areas, (name) => this.owner.knows.isNeighbour(name));
    if (marked.some((area, index) => area !== areas[index])) {
      areas.splice(0, areas.length, ...marked);
      memory.areaRefresh?.changed(runtime);
    }
    for (const { neighbour, owner } of marked) {
      if (neighbour !== true || this.journaled.has(owner.toLowerCase())) continue;
      this.journaled.add(owner.toLowerCase());
      this.journal("neighbour", owner);
    }
  }

  private journal(event: "neighbour" | "player_built", partner: string): void {
    this.owner.deps.journal({ kind: "village", event, partner });
  }
}
