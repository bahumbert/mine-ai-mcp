// The light read of a home (what the zone read found, and the unlit ground a village member's area read saves as a note) and its record.
import type { Memory } from "../memory.ts";
import type { LightPlan } from "../skills/light-plan.ts";

/** What the light read of the home found: the uncovered points of its room and of its area (null: not read yet), when each was read, and what the craft clause was worked out for. */
export interface LightRead {
  interior: number | null;
  area: number | null;
  interiorAt: number;
  areaAt: number;
  failing: boolean;
  /** The light block carried at the last goal call. */
  carried: number;
  craft: { readonly need: number; readonly text: string } | null;
  /** Whether the last goal call found the bot in the home's dimension and within {@link HOME_LIGHT_RANGE} of the door, or (room lit) of the home's land. */
  inRange: boolean;
  /** The lists of the last `village_unlit` note saved from this read (a JSON key of them); null: none saved yet (see {@link noteUnlit}). */
  unlitSaved: string | null;
}

export const unreadLight = (): LightRead => ({ interior: null, area: null, interiorAt: Number.NEGATIVE_INFINITY, areaAt: Number.NEGATIVE_INFINITY, failing: false, carried: 0, craft: null, inRange: false, unlitSaved: null });

/** The most entries each list of a `village_unlit` note keeps: the first ones in the plan's grid order (plan 2026-12-23-collab-s5-walls Task 2). */
export const UNLIT_LIST_MAX = 128;

/**
 * A member's area read saves its unlit spots and the grid points with no place for a torch as a `village_unlit` note, once
 * per change of the lists (the monitor draws them); the caller checks the land. The lists are kept only when the save
 * succeeded, so a failed save is tried again at the next read (plan 2026-12-23-collab-s5-walls Task 2).
 */
export async function noteUnlit(light: LightRead, plan: LightPlan, save: (memory: Memory) => Promise<boolean>): Promise<void> {
  const spots = plan.uncovered.slice(0, UNLIT_LIST_MAX);
  const noPlace = plan.noPlace.slice(0, UNLIT_LIST_MAX);
  const key = JSON.stringify([spots, noPlace]);
  if (key === light.unlitSaved) return;
  if (await save({ kind: "village_unlit", spots, noPlace, at: new Date().toISOString() })) light.unlitSaved = key;
}
