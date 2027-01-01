// The bot's way out of its shelter: which steps are a shelter now, and the line the prompts carry about the mobs there.
import type { PromptPart } from "../prompt-budget.ts";
import { stayPart } from "../prompt-parts-stay.ts";
import type { StayView } from "./stay.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import type { ShelterHole } from "../shelter/resume.ts";
import { isInShaft } from "../shelter/spot.ts";
import type { Work } from "./work.ts";

/** How far beside the hole's column her feet are still at it: the length of a bed pocket. */
const POCKET_LENGTH = 2;

/** A `sleep` step in the shelter it dug for its bed (spec 2026-12-07-l4b-shelter-bed D5). */
export function inBedShelterPhase(running: Work["running"] | undefined): boolean {
  return running?.step.skill === "sleep" && running.shelterPhase === true;
}

/** In that shelter and not asleep: the step is then treated as a running `dig_shelter`. */
export function inSleepShelter(running: Work["running"], snapshot: BotSnapshot): boolean {
  return inBedShelterPhase(running) && snapshot.clock?.sleeping !== true;
}

/** A step that shelters in a hole: a `dig_shelter` (not the home's shut-in), or a `sleep` in its bed shelter. */
function isShelterStep(running: Work["running"]): boolean {
  return (running?.step.skill === "dig_shelter" && running.step.home !== true) || inBedShelterPhase(running);
}

/**
 * Her feet are at `hole`: in its shaft, or on the floor of a bed pocket beside it (the memory keeps no pocket, so the
 * four ways out are taken). While a shelter step runs, any cell that near and under the surface counts.
 */
function isAtHole(position: Position, hole: ShelterHole, sheltering: boolean): boolean {
  if (isInShaft(position, hole, hole.depth)) return true;
  const across = Math.abs(Math.floor(position.x) - hole.x);
  const along = Math.abs(Math.floor(position.z) - hole.z);
  const y = Math.floor(position.y);
  if (sheltering) return Math.max(across, along) <= POCKET_LENGTH && y >= hole.y - hole.depth && y < hole.y;
  return Math.min(across, along) === 0 && Math.max(across, along) <= POCKET_LENGTH && y === hole.y - hole.depth;
}

/**
 * The line for a bot in its remembered hole (or sheltering beside it) with a hostile mob that would reach its way out:
 * which mobs, how far, what a walk does and how to stay (spec 2027-01-01-p5-nights D4.3). Undefined otherwise: no hole,
 * away from it, no mob, or a read that failed.
 */
export async function wayOutLine(runtime: Pick<BotRuntime, "exitThreats">, memory: { readonly shelter: ShelterHole | null }, status: Pick<BotSnapshot, "position">, running: Work["running"]): Promise<string | undefined> {
  const hole = memory.shelter;
  if (hole === null || !isAtHole(status.position, hole, isShelterStep(running))) return undefined;
  const threats = await runtime.exitThreats({ x: hole.x, y: hole.y, z: hole.z });
  if (threats.length === 0) return undefined;
  const mobs = threats.map(({ name, distance }) => `${name} ${Math.round(distance)} ${Math.round(distance) === 1 ? "block" : "blocks"}`).join(", ");
  const walk = hole.roofed ? "A walk digs out." : "A walk climbs out.";
  return `- From your way out (${hole.x} ${hole.y} ${hole.z}): ${mobs}. ${walk} To stay: {"skill":"dig_shelter","minutes":<1-15>}.`;
}

/** The stay facts and the way-out line of the work and goal prompts, each only when there is one. */
export function stayAndWayOutParts(input: { readonly stay?: StayView | null; readonly wayOut?: string | undefined; readonly snapshot: BotSnapshot }): PromptPart[] {
  const { stay, wayOut } = input;
  return [
    ...(stay == null ? [] : [stayPart(stay, input.snapshot.inventory)]),
    ...(wayOut === undefined ? [] : [{ key: "way_out", render: () => wayOut, maxLevel: 0, before: "\n" }]),
  ];
}
