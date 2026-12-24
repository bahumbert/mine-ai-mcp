// What a new house is made of (build): the step's role map, or its list of full blocks filled into the structural roles, and its door.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import type { Step } from "../actions.ts";
import { STRUCTURAL_ROLES } from "../building/blueprint.ts";
import { carriedDoor, checkMaterials, roleCells, rolesFromBlocks, shapesForMaterials, temporaryRoles } from "../building/materials.ts";
import { planTemplate, type HousePlan, type Materials } from "../building/plan.ts";
import { stageCells } from "../building/stage-progress.ts";
import type { Stage, Template } from "../building/templates.ts";
import { doorHadNow, houseDoor } from "../building/temporary-door.ts";
import { areaKey, BodyDown, type BotRuntime, type BotSnapshot, type Position } from "../runtime-client.ts";
import type { SkillContext, UnfinishedHouse } from "../skills.ts";
import { DOORS_TAG } from "./house-parts.ts";

/**
 * What a new house is made of: the step's role map or its list of full blocks filled into the structural roles; else the
 * sentence that refuses them. A temporary house of the bot's `own` takes the door the bot can have ({@link houseDoor}).
 */
export async function newHouseMaterials(context: SkillContext, template: Template, step: Extract<Step, { skill: "build" }>, snapshot: Pick<BotSnapshot, "inventory" | "position">, own: boolean): Promise<Pick<HousePlan, "materials" | "shapes" | "plainRoles"> | string> {
  const listed = step.materials;
  const { inventory } = snapshot;
  if (!Array.isArray(listed)) {
    const materials = own ? await withTemporaryDoor(context.runtime, template, listed ?? {}, snapshot) : listed ?? {};
    const refusal = Object.keys(materials).length === 0 ? null : checkMaterials(materials, template, await context.runtime.blockKinds(Object.values(materials).filter((block) => block !== DIG_CLEAR_BLOCK)));
    return refusal ?? { materials, shapes: shapesForMaterials(template, materials), plainRoles: [] };
  }
  const door = own ? await houseDoor(context.runtime, template.palette.door, snapshot) : undefined;
  const kinds = await context.runtime.blockKinds([...new Set([...listed, ...inventory.map((stack) => stack.name), ...(door === undefined ? [] : [door])])]);
  const falling = listed.find((block) => kinds[block]?.falls === true);
  if (falling !== undefined) return `${falling} falls when nothing holds it up: list full blocks that stay in place`;
  const unknown = listed.find((block) => kinds[block] === undefined);
  if (unknown !== undefined) return `${unknown} is no block id: list full blocks you carry`;
  const notFull = listed.find((block) => kinds[block]?.fullCube !== true);
  if (notFull !== undefined) return `${notFull} is not a full block: list full blocks you carry`;
  const carried = new Map<string, number>();
  for (const stack of inventory) carried.set(stack.name, (carried.get(stack.name) ?? 0) + stack.count);
  const { materials } = rolesFromBlocks(listed, roleCells(template), carried, own ? door : carriedDoor(inventory, (name) => kinds[name]));
  return checkMaterials(materials, template, kinds) ?? { materials, shapes: {}, plainRoles: STRUCTURAL_ROLES };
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

/** Whether a door stands at the cell `at`, or may: an unloaded cell and a failed read say yes, so no standing door is swapped. */
async function doorMayStand(runtime: BotRuntime, at: Position): Promise<boolean> {
  try {
    const { blocks, kinds } = await runtime.blocksIn(at, at);
    const kind = kinds[blocks.get(areaKey(at.x, at.y, at.z)) ?? ""];
    return kind === undefined || kind.known === false || (kind.tags ?? []).includes(DOORS_TAG);
  } catch (error) {
    if (error instanceof BodyDown) throw error;
    return true;
  }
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
  const asked = Array.isArray(step.materials) ? undefined : step.materials?.door;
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

/**
 * The materials a new house's repeated step names: a list of blocks as the step gave it (as a role map its parts would
 * ask for stairs and slabs), else the house's roles, without a door the step did not name: code chooses one again.
 */
export function repeatedMaterials(named: Extract<Step, { skill: "build" }>["materials"], chosen: Materials): Materials | readonly string[] {
  if (Array.isArray(named)) return named;
  const { door: _door, ...others } = chosen;
  return named?.door === undefined ? others : chosen;
}
