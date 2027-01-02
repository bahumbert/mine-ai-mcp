// The bot's way out of its shelter: which steps are a shelter now, and the line the prompts carry about the mobs there.
import type { PromptPart } from "../prompt-budget.ts";
import type { BotRuntime, BotSnapshot, Position } from "../runtime-client.ts";
import { mobWords, SHELTER_STAY, type ShelterHole } from "../shelter/resume.ts";
import { isInHoleDimension, isInShaft, POCKET_LENGTH, readMyHole } from "../shelter/spot.ts";
import type { Work } from "./work.ts";

/** A `sleep` step in the shelter it dug for its bed (spec 2026-12-07-l4b-shelter-bed D5). */
export function inBedShelterPhase(running: Work["running"] | undefined): boolean {
  return running?.step.skill === "sleep" && running.shelterPhase === true;
}

/** In that shelter and not asleep: the step is then treated as a running `dig_shelter`. */
export function inSleepShelter(running: Work["running"], snapshot: BotSnapshot): boolean {
  return inBedShelterPhase(running) && snapshot.clock?.sleeping !== true;
}

/** A step that shelters in a hole: a `dig_shelter` (not the home's shut-in), or a `sleep` in its bed shelter. */
export function isShelterStep(running: Work["running"]): boolean {
  return (running?.step.skill === "dig_shelter" && running.step.home !== true) || inBedShelterPhase(running);
}

/** Her feet are in the shaft at any height, or that near it and under the surface: where a running shelter has her. */
function isByShelter(position: Position, hole: ShelterHole): boolean {
  if (isInShaft(position, hole, hole.depth)) return true;
  const across = Math.abs(Math.floor(position.x) - hole.x);
  const along = Math.abs(Math.floor(position.z) - hole.z);
  const y = Math.floor(position.y);
  return Math.max(across, along) <= POCKET_LENGTH && y >= hole.y - hole.depth && y < hole.y;
}

/**
 * Whether she is at `hole`, and whether it is roofed there. While a shelter step runs, any cell of it or beside it counts
 * and the memory's roof is current. Else the test `dig_shelter` uses (`readMyHole`): on its floor with the hole whole,
 * the roof as read now.
 */
async function atHole(runtime: Pick<BotRuntime, "cellsAt" | "blockKinds">, status: Pick<BotSnapshot, "position" | "dimension">, hole: ShelterHole, sheltering: boolean): Promise<{ readonly roofed: boolean } | null> {
  if (sheltering) return isInHoleDimension(status.dimension, hole) && isByShelter(status.position, hole) ? { roofed: hole.roofed } : null;
  const mine = await readMyHole(runtime, status, hole);
  return mine === null ? null : { roofed: mine.roof !== null };
}

/**
 * The line for a bot in its remembered hole (or sheltering beside it) with a hostile mob that would reach its way out:
 * which mobs, how far, what a walk does and how to stay (spec 2027-01-01-p5-nights D4.3). Undefined otherwise: no hole,
 * away from it, no mob, or a read that failed.
 */
export async function wayOutLine(runtime: Pick<BotRuntime, "exitThreats" | "cellsAt" | "blockKinds">, memory: { readonly shelter: ShelterHole | null }, status: Pick<BotSnapshot, "position" | "dimension">, running: Work["running"]): Promise<string | undefined> {
  const hole = memory.shelter;
  if (hole === null) return undefined;
  const at = await atHole(runtime, status, hole, isShelterStep(running));
  if (at === null) return undefined;
  const threats = await runtime.exitThreats({ x: hole.x, y: hole.y, z: hole.z });
  if (threats.length === 0) return undefined;
  const walk = at.roofed ? "A walk digs out." : "A walk climbs out.";
  return `- From your way out (${hole.x} ${hole.y} ${hole.z}): ${threats.map(mobWords).join(", ")}. ${walk} ${SHELTER_STAY}`;
}

/** The way-out line as a part of the work and goal prompts, only when there is one. */
export function wayOutPart({ wayOut }: { readonly wayOut?: string | undefined }): PromptPart[] {
  return wayOut === undefined ? [] : [{ key: "way_out", render: () => wayOut, maxLevel: 0, before: "\n" }];
}
