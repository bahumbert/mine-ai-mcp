// The unfinished note of a house: which note a finished or a new house leaves in the one slot. Its plan is
// `unfinishedHousePlan` (`building/house-facts.ts`) and its box `houseBox` (`building/house-site.ts`), one of each.
import { unfinishedHousePlan } from "../building/house-facts.ts";
import { houseBox } from "../building/house-site.ts";
import type { Step } from "../actions.ts";
import type { HousePlan, Materials } from "../building/plan.ts";
import type { Template } from "../building/templates.ts";
import { sameDimension } from "../bot-data-sql.ts";
import { overlapsBox } from "../protected-areas.ts";
import type { SkillContext, UnfinishedHouse } from "../skills.ts";

/** The clause a resumed house's result ends with: what it resumed, its saved materials, and that the step's were not used when it named others. */
export function resumedClause(resumed: UnfinishedHouse, template: Template, step: Extract<Step, { skill: "build" }>): string {
  const saved = Object.entries(resumed.materials ?? {}).map(([role, block]) => `${role} ${block}`);
  const withSaved = saved.length === 0 ? "" : ` with its saved materials (${saved.join(", ")})`;
  const others = step.materials !== undefined && namesOtherMaterials(resumed, template, step.materials);
  return `; resumed your unfinished ${template.kind}${withSaved}${others ? ", not the step's materials" : ""}`;
}

/**
 * Whether the step names materials the house is not built with. A list against a house from a list of blocks (one with
 * plain roles): a part's block is not listed; a part the note saves no block for is the template's own, and a listed
 * block that fills no part names nothing else. A role map: a role's block is neither the saved one nor, where the note
 * saves none, the template's own. A list against any other house: a listed block the saved materials do not hold.
 */
function namesOtherMaterials(resumed: UnfinishedHouse, template: Template, listed: Materials | string[]): boolean {
  const saved = resumed.materials ?? {};
  if (!Array.isArray(listed)) return Object.entries(listed).some(([role, block]) => (saved[role as keyof Materials] ?? template.palette[role as keyof Materials]) !== block);
  const plain = resumed.plainRoles ?? [];
  if (plain.length === 0) return listed.some((block) => !Object.values(saved).includes(block));
  return plain.some((role) => {
    const block = saved[role] ?? template.palette[role];
    return block !== undefined && !listed.includes(block);
  });
}

export { houseBox };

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
 * The note that leaves the record when a new house planned at `plan` takes the slot from `note` (the other side of
 * {@link previousOfReplaced}, which keeps one level): `note` itself when the new house supersedes it, else the
 * `previous` it held. Null when nothing leaves: no note, or a note with no `previous` that the new house keeps.
 * `finished`: the new house is built to its end in the step that started it, so a note it does not supersede comes back
 * whole, with its own `previous` ({@link noteAfterFinish} on the note as it stood): nothing leaves then.
 */
export function droppedByReplacing(context: SkillContext, plan: HousePlan, dimension: string | undefined, note: UnfinishedHouse | null | undefined, finished = false): PreviousNote | null {
  if (note === null || note === undefined) return null;
  if (!superseded(context, note, plan, dimension)) return finished ? null : note.previous ?? null;
  const { previous: _kept, ...dropped } = note;
  return dropped;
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
 * unknown) and an overlapping box. A note whose template is not known (an old note whose kind names no template, a
 * template no longer shipped) is not superseded: its plan cannot be made.
 */
function superseded(context: SkillContext, note: Omit<UnfinishedHouse, "previous">, plan: HousePlan, dimension: string | undefined): boolean {
  const noted = unfinishedHousePlan(note, context.templates);
  if (noted === null) return false;
  if (dimension !== undefined && note.dimension !== undefined && !sameDimension(dimension, note.dimension)) return false;
  return overlapsBox(houseBox(noted.batches.flat()), houseBox(plan.batches.flat()));
}
