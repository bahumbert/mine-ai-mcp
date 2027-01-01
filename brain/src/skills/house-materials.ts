// What a new house is made of (build): the step's role map and its door.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import type { Step } from "../actions.ts";
import { type MaterialCount, STRUCTURAL_ROLES } from "../building/blueprint.ts";
import { checkMaterials, shapesForMaterials, temporaryRoles } from "../building/materials.ts";
import { planTemplate, type HousePlan, type Materials } from "../building/plan.ts";
import { buildAgain, doorMayStand, stageCells, type StageShortfall } from "../building/stage-progress.ts";
import type { FirstStepChoices, Stage, Template } from "../building/templates.ts";
import { doorHadNow, houseDoor, otherDoor } from "../building/temporary-door.ts";
import { type BotRuntime, type BotSnapshot } from "../runtime-client.ts";
import type { SkillContext, SkillResult, UnfinishedHouse } from "../skills.ts";

/**
 * What a new house is made of: the step's role map; else the sentence that refuses it. A temporary house of the bot's
 * `own` takes the door the bot can have ({@link houseDoor}).
 */
export async function newHouseMaterials(context: SkillContext, template: Template, step: Extract<Step, { skill: "build" }>, snapshot: Pick<BotSnapshot, "inventory" | "position">, own: boolean): Promise<Pick<HousePlan, "materials" | "shapes" | "plainRoles"> | string> {
  const named = step.materials ?? {};
  const materials = own ? await withTemporaryDoor(context.runtime, template, named, snapshot) : named;
  const refusal = Object.keys(materials).length === 0 ? null : checkMaterials(materials, template, await context.runtime.blockKinds(Object.values(materials).filter((block) => block !== DIG_CLEAR_BLOCK)));
  return refusal ?? { materials, shapes: shapesForMaterials(template, materials), plainRoles: [] };
}

/**
 * A role map that names no door but builds a structural part temporary takes the door the bot can have, when that is not
 * the template's own. A template with no door, and any other map, stay as they are.
 */
async function withTemporaryDoor(runtime: BotRuntime, template: Template, materials: Materials, snapshot: Pick<BotSnapshot, "inventory" | "position">): Promise<Materials> {
  const usual = template.palette.door;
  if (usual === undefined || materials.door !== undefined || !temporaryRoles(materials, template).some((role) => STRUCTURAL_ROLES.includes(role))) return materials;
  const door = await houseDoor(runtime, usual, snapshot);
  return door === undefined || door === usual ? materials : { ...materials, door };
}

/**
 * `plan` with its door chosen again (D5): a temporary house of the bot's `own` with no door standing is made again for
 * the same site with the door the bot can have now ({@link houseDoor}), when that is another; any other plan is returned
 * as it is. A door a step named (`named`, the house's note) is kept while it is built.
 */
export async function chooseDoorAgain(context: SkillContext, plan: HousePlan, own: boolean, named?: string): Promise<HousePlan> {
  const { template, site, materials, shapes, plainRoles } = plan;
  const usual = template.palette.door;
  const current = materials.door ?? usual;
  if (!own || current === undefined || named !== undefined || !temporaryRoles(materials, template, plainRoles).some((role) => STRUCTURAL_ROLES.includes(role))) return plan;
  if (await doorMayStand(context.runtime, site.door)) return plan;
  const door = await houseDoor(context.runtime, usual, await context.runtime.status());
  return door === undefined || door === current ? plan : planTemplate(template, site, { ...materials, door }, shapes, plainRoles);
}

/**
 * `plan` made again with the door its resumed step names, `asked` (spec D3, part 1): for the same site, when that is a door
 * block other than the house's, the house's door is not carried, no door stands (or may stand) in the doorway, and `asked`
 * is carried or craftable now. Undefined otherwise: the house keeps its door.
 */
async function askedDoorPlan(context: SkillContext, plan: HousePlan, asked: string, inventory: BotSnapshot["inventory"]): Promise<HousePlan | undefined> {
  const { template, site, materials, shapes, plainRoles } = plan;
  const current = materials.door ?? template.palette.door;
  if (template.palette.door === undefined || asked === current || inventory.some((stack) => stack.name === current)) return undefined;
  if (await doorMayStand(context.runtime, site.door)) return undefined;
  if (checkMaterials({ door: asked }, template, await context.runtime.blockKinds([asked])) !== null) return undefined;
  if ((await doorHadNow(context.runtime, asked, inventory)) === undefined) return undefined;
  return planTemplate(template, site, { ...materials, door: asked }, shapes, plainRoles);
}

/** A house as it stands while it is built: its plan, whose door may be chosen again before the stage that hangs it. */
export interface DoorChoice {
  readonly plan: HousePlan;
  /** The door a step named (the first step's, or a resumed step's that could be had now), kept while it is built; undefined: code chooses it. */
  readonly namedDoor: string | undefined;
  /** Chooses the door again when `stage` hangs it ({@link chooseDoorAgain}); false when the call was cancelled meanwhile. */
  readonly redoorFor: (stage: Stage) => Promise<boolean>;
  /** A small home's refusal of the blocks chosen now (null when they cover it); absent for a house whose blocks are chosen once. */
  readonly shortNow?: (again: FirstStepChoices) => SkillResult | null;
  /** A small home's blocks still to place, as chosen now; absent for a house whose bill is fixed (its `remaining`). */
  readonly billNow?: () => readonly MaterialCount[];
}

/** What {@link houseDoorChoice} is told of the house: its step, whose it is, the note it is resumed from and how a note is saved. */
interface DoorChoiceOf {
  readonly step: Extract<Step, { skill: "build" }>;
  readonly own: boolean;
  readonly resumed: UnfinishedHouse | null;
  readonly note: (context: SkillContext, record: UnfinishedHouse) => void;
}

/** The {@link DoorChoice} of a house from the plan it starts with; a resumed one's door is chosen again here, before anything reads the plan. */
export async function houseDoorChoice(context: SkillContext, { step, own, resumed, note }: DoorChoiceOf, planned: HousePlan): Promise<DoorChoice> {
  let plan = planned;
  // The door the step names. A resumed house keeps the door its first step named (in its note), unless the step names
  // another one that can be had now in its place (spec D3).
  const asked = step.materials?.door;
  let namedDoor = resumed !== null ? resumed.namedDoor : asked;
  const saveDoor = (): void => {
    const record = context.building?.unfinished;
    if (record !== null && record !== undefined) note(context, { ...record, materials: plan.materials, ...(namedDoor !== undefined && { namedDoor }) });
  };
  const redoor = async (): Promise<void> => {
    const next = await chooseDoorAgain(context, plan, own, namedDoor);
    if (next === plan) return;
    plan = next;
    saveDoor();
  };
  if (resumed !== null && asked !== undefined) {
    const named = await askedDoorPlan(context, plan, asked, (await context.runtime.status()).inventory);
    if (named !== undefined) {
      plan = named;
      namedDoor = asked;
      saveDoor();
    }
  }
  if (resumed !== null) await redoor();
  return {
    get plan() { return plan; },
    namedDoor,
    redoorFor: async (stage) => {
      if (!stageCells(plan, stage).some((cell) => cell.role === "door")) return true;
      await redoor();
      return !context.signal.aborted;
    },
  };
}

/** The materials a new house's repeated step names: the house's roles, without a door the step did not name: code chooses one again. */
export function repeatedMaterials(named: Extract<Step, { skill: "build" }>["materials"], chosen: Materials): Materials {
  const { door: _door, ...others } = chosen;
  return named?.door === undefined ? others : chosen;
}

/**
 * The two sentences of spec D3, part 2: the `door` the bot has instead of the `named` one that cannot be had now, carried
 * (`had: "carried"`) or craftable from what it carries (`had: "craftable"`), and `step`, the build step with that door.
 * With `others` (more than the door is lacking, spec D6) they say those items are fetched too: the step hangs no door before.
 */
export function doorWords({ had, door, named, step, others = false }: { readonly had: "carried" | "craftable"; readonly door: string; readonly named: string; readonly step: string; readonly others?: boolean }): string {
  return had === "craftable"
    ? `; or a ${door} can be crafted from what you carry: craft it, ${others ? "fetch the other missing items too, " : ""}then ${step} hangs it instead of the ${named}`
    : `; or hang the ${door} you carry instead of the ${named}${others ? " once the other missing items are fetched" : ""}: ${step}`;
}

/**
 * The words a refusal or stage stop ends with (spec D3, part 2, widened by spec D6): when the door its step named, `namedDoor`,
 * is among what is lacking (other items may be lacking too; no blocks to stand on) and cannot be had now, no door stands (or may stand) in the doorway, and
 * another door can be had. Else `""`. The step quoted is
 * `again`, the first step's choices, with the other door in place of the named one.
 */
export async function doorOffer(context: SkillContext, { plan, namedDoor }: { readonly plan: HousePlan; readonly namedDoor: string | undefined }, shortfall: Pick<StageShortfall, "missing" | "scaffold">, again: FirstStepChoices, inventory: BotSnapshot["inventory"]): Promise<string> {
  if (namedDoor === undefined || shortfall.scaffold !== null || !shortfall.missing.some((entry) => entry.item === namedDoor)) return "";
  if (await doorMayStand(context.runtime, plan.site.door)) return ""; // the step naming another door would not be taken then
  const other = await otherDoor(context.runtime, namedDoor, inventory);
  if (other === undefined) return "";
  const step = buildAgain(plan, { ...again, materials: { ...again.materials, door: other.door } });
  return doorWords({ had: other.had, door: other.door, named: namedDoor, step, others: shortfall.missing.some((entry) => entry.item !== namedDoor) });
}

/**
 * A refusal or stage stop with the door words (`doorOffer`) at the end of its detail. `stopped` when the run was cancelled
 * while the words were worked out: a cancelled step is no refusal to keep.
 */
export async function withDoorWords(context: SkillContext, result: SkillResult, house: { readonly plan: HousePlan; readonly namedDoor: string | undefined }, shortfall: Pick<StageShortfall, "missing" | "scaffold">, again: FirstStepChoices, inventory: BotSnapshot["inventory"]): Promise<SkillResult> {
  const words = await doorOffer(context, house, shortfall, again, inventory);
  if (context.signal.aborted) return { status: "stopped" };
  return words === "" || result.status === "stopped" ? result : { ...result, detail: `${result.detail}${words}` };
}
