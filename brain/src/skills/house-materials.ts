// What a new house is made of (build): the step's role map, or its list of full blocks filled into the structural roles, and its door.
import { DIG_CLEAR_BLOCK } from "#src/actions/build-structure/dig-clear.ts";
import type { Step } from "../actions.ts";
import { STRUCTURAL_ROLES } from "../building/blueprint.ts";
import { carriedDoor, checkMaterials, roleCells, rolesFromBlocks, shapesForMaterials, temporaryRoles } from "../building/materials.ts";
import type { HousePlan, Materials } from "../building/plan.ts";
import type { Template } from "../building/templates.ts";
import { houseDoor } from "../building/temporary-door.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";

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
 * The materials a new house's repeated step names: a list of blocks as the step gave it (as a role map its parts would
 * ask for stairs and slabs), else the house's roles, without a door code chose that the bot does not carry yet.
 */
export function repeatedMaterials(named: Extract<Step, { skill: "build" }>["materials"], chosen: Materials, inventory: BotSnapshot["inventory"]): Materials | readonly string[] {
  if (Array.isArray(named)) return named;
  const { door, ...others } = chosen;
  const unmet = named?.door === undefined && door !== undefined && !inventory.some((stack) => stack.name === door);
  return unmet ? others : chosen;
}
