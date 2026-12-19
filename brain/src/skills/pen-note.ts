// pen-note: the shared helpers of the pen skills: a failed answer, the cell words, the note's plan (plan 2026-12-19 l6-review-b-fixes Task 1).
import type { Step } from "../actions.ts";
import { planPen, type PenPlan } from "../building/pen.ts";
import type { KnownPen } from "../memory.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";

export type PenStep = Extract<Step, { skill: "pen" }>;

export const fail = (detail: string): SkillResult => ({ status: "failed", detail });
export const cellText = ({ x, y, z }: Position): string => `${x} ${y} ${z}`;
export const sameCell = (a: Position, b: Position): boolean => a.x === b.x && a.y === b.y && a.z === b.z;

/** The plan of a note: one gate for a note saved before the two-gate pens (`gates` absent), else the gates it has. */
export const planOf = (pen: KnownPen): PenPlan => planPen(pen.gate, pen.facing, pen.size, pen.gates ?? 1);
