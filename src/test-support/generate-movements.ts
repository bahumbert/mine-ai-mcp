/**
 * Asks the movement catalogue what it offers from one cell: the helper the catalogue tests and the panel-side tests
 * share. Moved out of `catalogue.test.ts` unchanged (plan 2026-12-24-door-first-a2 Task 10).
 */
import { type GeneratedMovement, type GenerationContext, createMovementCatalogue } from "../navigation/movements/catalogue.js";
import { type DigContext, createMovementPolicy } from "../navigation/movements/policy.js";
import type { StepField } from "../navigation/step-field.js";
import { MemoryWorld } from "../navigation/world/memory-world.js";
import { WELL_FED, planningStart } from "./navigation.js";

export type Cell = { x: number; y: number; z: number };

export interface GenerateOptions {
  readonly scaffolds?: number;
  readonly policy?: Parameters<typeof createMovementPolicy>[0];
  readonly player?: GenerationContext["player"];
  readonly onGround?: boolean;
  readonly protectedFeet?: GenerationContext["protectedFeet"];
  readonly stepField?: StepField | null;
  readonly routeFeet?: ReadonlySet<number>;
  readonly refusedDrop?: GenerationContext["refusedDrop"];
  readonly refusedRisk?: GenerationContext["refusedRisk"];
  readonly hurtDrops?: 0 | 1;
  /** Overrides the dig context of the cell (the standing body's eyes, its breath); the default is a body on dry land. */
  readonly digContext?: Partial<DigContext>;
}

/** Everything the catalogue offers from `feet`, under the default policy unless the test says otherwise. */
export function generateFrom(world: MemoryWorld, feet: Cell, options: GenerateOptions = {}): GeneratedMovement[] {
  return createMovementCatalogue()
    .generate(
      { ...planningStart(feet, options.scaffolds ?? 0), node: { ...planningStart(feet, options.scaffolds ?? 0).node, ...(options.hurtDrops && { hurtDrops: options.hurtDrops }) } },
      {
        world,
        policy: createMovementPolicy(options.policy),
        player: { ...WELL_FED, ...options.player },
        protectedFeet: options.protectedFeet,
        stepField: options.stepField ?? null,
        refusedDrop: options.refusedDrop,
        refusedRisk: options.refusedRisk,
      },
      {
        submergedAtEyes: false,
        onGround: options.onGround ?? true,
        aquaAffinity: false,
        effects: {},
        breathesUnderWater: false,
        eyesWetStanding: false,
        ...options.digContext,
      },
      options.routeFeet,
    )
    .toArray();
}
