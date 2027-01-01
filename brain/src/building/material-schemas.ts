// The stored shapes of what a house is built with (blocks by role, substitute shapes, plain roles), as memory notes keep them.
import { z } from "zod";
import { BUILD_ROLES, SHAPES } from "./blueprint.ts";

export const materialsSchema = z.partialRecord(z.enum(BUILD_ROLES), z.string().min(1));
export const shapesSchema = z.partialRecord(z.enum(BUILD_ROLES), z.partialRecord(z.enum(SHAPES), z.string().min(1)));
export const plainRolesSchema = z.array(z.enum(BUILD_ROLES));
