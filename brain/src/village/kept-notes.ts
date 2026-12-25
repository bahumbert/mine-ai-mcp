// The two notes a bot keeps of the village across restarts (collaboration S2b): the work a member covered for it (spec D6)
// and the haul from its old house (D8).
import type { AgentMemory } from "../agent/agent-memory.ts";
import type { Recalled } from "../memory.ts";
import { endedUndone, type Need, type NeedEnd } from "./need.ts";
import type { HaulNote, HelpNote } from "./notes.ts";

export class KeptNotes {
  private help: HelpNote["covered"] = {};
  private haul: HaulNote | null = null;

  constructor(private readonly memory: Pick<AgentMemory, "memorize">) {}

  /** The notes recalled at start; none recalled leaves none. */
  load(kept?: Pick<Recalled, "help" | "haul">): void {
    this.help = kept?.help?.covered ?? {};
    this.haul = kept?.haul ?? null;
  }

  /** Each activity a member covered, with that member's name. */
  get covered(): HelpNote["covered"] {
    return this.help;
  }

  saveHelp(note: HelpNote): void {
    this.help = note.covered;
    void this.memory.memorize(note);
  }

  saveHaul(note: HaulNote): void {
    this.haul = note;
    void this.memory.memorize(note);
  }

  haulNote(): HaulNote | null {
    return this.haul;
  }

  /** A need delivered in full covers its work by its taker; one that left the work undone drops the cover (saved on a change). */
  noteCovered(need: Need, why: NeedEnd): void {
    const was = this.help[need.activity];
    if (why === "delivered" && need.taker !== null) {
      if (was !== need.taker) this.saveHelp({ kind: "help", covered: { ...this.help, [need.activity]: need.taker } });
    } else if (was !== undefined && endedUndone(need, why)) {
      const { [need.activity]: _gone, ...rest } = this.help;
      this.saveHelp({ kind: "help", covered: rest });
    }
  }
}
