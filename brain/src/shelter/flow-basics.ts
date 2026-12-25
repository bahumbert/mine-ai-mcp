// What the stages of a shelter share: its waits, stop result, resume bound, block words and the carried roof block.
import { freeInventory } from "../relations/items.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import type { ShelterContext } from "./resume.ts";
import { roofKinds } from "./spot.ts";

/** How often she looks at the sky while waiting. */
const WAIT_SLICE_MS = 15_000;
/** The longest wait for the status to show her landed after a dig (a lagging client shows the fall late), and how often it is read. */
const LANDING_MS = 3_000;
const LANDING_POLL_MS = 100;
/** The interruptions one shelter resumes before it gives up. */
export const MAX_RESUMES = 4;

export interface ShelterTimings {
  /** The longest wait, on the monotonic clock, for the status to show her one cell lower after a dig. */
  readonly landingMs: number;
  readonly landingPollMs: number;
  /** How often she looks at the sky (and at where she is) while waiting. */
  readonly waitSliceMs: number;
  readonly minuteMs: number;
}

/** Shelter waits with the caller's timing overrides. */
export const timingsOf = (context: Pick<ShelterContext, "timings">): ShelterTimings => ({ landingMs: LANDING_MS, landingPollMs: LANDING_POLL_MS, waitSliceMs: WAIT_SLICE_MS, minuteMs: 60_000, ...context.timings });

export const stopped: SkillResult = { status: "stopped" };
/** Whole block coordinates for the model's next action. */
export const cellOf = ({ x, y, z }: Position) => `${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)}`;

/**
 * The carried kinds a roof or a doorway may be made of now (never the objective's, and of each only what no open trade is
 * owed), each with its count, the first first. `unused` (the station and storage kinds, for a doorway) is left out only when given.
 */
export async function carriedRoofKinds(context: ShelterContext, unused: ReadonlySet<string> = new Set()): Promise<{ name: string; count: number }[]> {
  const inventory = freeInventory((await context.runtime.status()).inventory, context.owed?.() ?? []);
  const kinds = await context.runtime.blockKinds(inventory.map((stack) => stack.name));
  return roofKinds(inventory, kinds, new Set(context.needed ?? []), unused).map((kind) => ({ ...kind }));
}

/** The carried block a roof is made of now: the first of `carriedRoofKinds`; null when there is none. */
export async function carriedRoof(context: ShelterContext): Promise<string | null> {
  return (await carriedRoofKinds(context))[0]?.name ?? null;
}
