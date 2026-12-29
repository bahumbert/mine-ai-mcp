// The mark of a neighbour's rows (spec players-in-villages D1), made where rows enter the brain: the runtime answers with
// it, so a skill that reads the store itself and the list the agent holds agree.
import type { KnowledgeRead } from "../runtime-query.ts";
import type { AreaOutcome, ProtectedArea } from "../runtime-types.ts";

/** Whether a house of `owner` makes a neighbour (`VillageKnowledge.isNeighbour`). */
export type NeighbourRule = (owner: string) => boolean;

/**
 * `areas` with each village row of a neighbour marked and no other: a new object only where the mark changes. The land
 * readers skip a marked row; the row stays, so nothing of it is dug or built over.
 */
export function markNeighbours<Area extends ProtectedArea>(areas: readonly Area[], isNeighbour: NeighbourRule): Area[] {
  return areas.map((area) => {
    const marked = area.village === true && isNeighbour(area.owner);
    if (marked === (area.neighbour === true)) return area;
    if (marked) return { ...area, neighbour: true };
    const { neighbour: _, ...row } = area;
    return row as Area;
  });
}

/** What a runtime offers the village part: the rule its answers are marked by. */
export interface NeighbourRuled {
  setNeighbourRule?(rule: NeighbourRule): void;
}

/** The marking a runtime does on every village row it answers with; with no rule set, no row is marked. */
export class NeighbourMarking implements NeighbourRuled {
  private neighbourRule: NeighbourRule = () => false;

  setNeighbourRule(rule: NeighbourRule): void {
    this.neighbourRule = rule;
  }

  protected marked<Area extends ProtectedArea>(areas: readonly Area[]): Area[] {
    return markNeighbours(areas, this.neighbourRule);
  }

  protected async markedRead<Area extends ProtectedArea>(read: Promise<KnowledgeRead<Area>>): Promise<KnowledgeRead<Area>> {
    const { values, complete } = await read;
    return { values: this.marked(values), complete };
  }

  protected async markedOutcome(answer: Promise<AreaOutcome>): Promise<AreaOutcome> {
    const outcome = await answer;
    return outcome.status === "succeeded" ? { ...outcome, area: this.marked([outcome.area])[0]! } : outcome;
  }
}
