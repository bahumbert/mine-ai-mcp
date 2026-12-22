// The unfinished note of a house: its plan, its box, and which note a finished or a new house leaves in the one slot.
import { HOUSE_SIZES, type HouseSize } from "../building/house.ts";
import { planHouse, styleOrDefault, type HousePlan } from "../building/plan.ts";
import { sameDimension } from "../bot-data-sql.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext, UnfinishedHouse } from "../skills.ts";
import { boxesOverlap } from "./protected-areas.ts";

/** A note a house keeps of the one it replaced: one level, so without its own `previous`. */
export type PreviousNote = NonNullable<UnfinishedHouse["previous"]>;

/**
 * The note a new house keeps of the one standing, without that note's own `previous`; `previous` of the note standing
 * when it is superseded by the new house (same dimension or none known, an overlapping box), so the note it replaced is
 * still resumed. Null for no note.
 */
export function previousOfReplaced(context: SkillContext, plan: HousePlan, dimension: string | undefined, note: UnfinishedHouse | null | undefined): PreviousNote | null {
  if (note === null || note === undefined) return null;
  if (superseded(context, note, plan, dimension)) return note.previous ?? null;
  const { previous: _replaced, ...kept } = note;
  return kept;
}

/**
 * The note a finished house leaves in the slot, given the note it replaced (`outer`, whole). That note is kept, without
 * its own `previous` when that one is superseded by the finished house. A superseded `outer` leaves its `previous` when
 * that one is not superseded, else null. Each level is judged apart. Null for no `outer`.
 */
export function noteAfterFinish(context: SkillContext, plan: HousePlan, dimension: string | undefined, outer: UnfinishedHouse | null): UnfinishedHouse | null {
  if (outer === null) return null;
  if (!superseded(context, outer, plan, dimension)) {
    const { previous, ...kept } = outer;
    return previous !== undefined && superseded(context, previous, plan, dimension) ? kept : outer;
  }
  const { previous } = outer;
  return previous !== undefined && !superseded(context, previous, plan, dimension) ? previous : null;
}

/**
 * Whether a note's house is superseded by the house planned at `plan` in `dimension`: the same dimension (or one of them
 * unknown) and an overlapping box. A note whose size is not known is not superseded: its plan cannot be made.
 */
function superseded(context: SkillContext, note: Omit<UnfinishedHouse, "previous">, plan: HousePlan, dimension: string | undefined): boolean {
  if (!(note.kind.split(" ")[0] in HOUSE_SIZES)) return false;
  if (dimension !== undefined && note.dimension !== undefined && !sameDimension(dimension, note.dimension)) return false;
  return boxesOverlap(houseBox(unfinishedPlan(context, note).batches.flat()), houseBox(plan.batches.flat()));
}

/**
 * The plan of an unfinished note, the blueprint a build and a visit resume: the same blueprint as build, without surveying
 * the world between visits.
 */
export function unfinishedPlan(context: SkillContext, house: Omit<UnfinishedHouse, "previous">): HousePlan {
  const size = house.kind.split(" ")[0] as HouseSize;
  if (!(size in HOUSE_SIZES)) throw new Error(`Unknown unfinished house size: ${size}`);
  return planHouse(styleOrDefault(context.style), size, house.site, house.materials ?? {}, house.shapes ?? {}, house.plainRoles ?? []);
}

/**
 * A house's protected box: its cells, a one-block ring around them and the layer under them, so gathering beside it
 * cannot undermine a wall or take the doorstep (live 2026-10-01: dirt dug under Tom's doorway).
 */
export function houseBox(cells: readonly Position[]): { readonly min: Position; readonly max: Position } {
  const xs = cells.map((cell) => cell.x);
  const ys = cells.map((cell) => cell.y);
  const zs = cells.map((cell) => cell.z);
  return {
    min: { x: Math.min(...xs) - 1, y: Math.min(...ys) - 1, z: Math.min(...zs) - 1 },
    max: { x: Math.max(...xs) + 1, y: Math.max(...ys), z: Math.max(...zs) + 1 },
  };
}
