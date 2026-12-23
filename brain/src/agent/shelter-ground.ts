// The dig offer meets the ground: the menu lists dig_shelter only where the flow's own search finds a spot, or in a closed cell.
import type { BotRuntime, ProtectedArea } from "../runtime-client.ts";
import { readClosed } from "../shelter/closed-cell.ts";
import { searchShelter } from "../shelter/dig-in.ts";
import { describeNoSpot } from "../shelter/spot.ts";
import { sleepMs } from "../wall-timers.ts";
import { SHELTER_FORM, withoutShelter, type SituationView } from "./situation-options.ts";

/** The most wall time the ground read may take: 9.7 times the slowest of 341 live single searches (516 ms; p99 213 ms; `reports/2026-11-29-stage1-menu-truth-analysis.md`, Phase 0 "Step time of the single-search failures"). Not paced by server ticks. */
export const GROUND_READ_MS = 5_000;

export interface GroundCheck {
  readonly runtime: Pick<BotRuntime, "status" | "blocksIn" | "peerRegions">;
  readonly areas: readonly ProtectedArea[];
  readonly signal: AbortSignal;
}

/**
 * The menu as it stands when the model is asked: without the dig when the flow's own search (a fresh status, then
 * `searchShelter`) finds no spot and the bot stands in no closed cell. A read that fails, takes over the bound or is
 * aborted leaves the menu alone: unknown is not "no ground", and the dig's own result then tells the truth.
 */
export async function checkShelterOffer(view: SituationView, check: GroundCheck): Promise<SituationView> {
  // A running dig has the bot in its own hole: any step climbs out first, so where it would stand is not readable.
  if (view.sheltering === true || check.signal.aborted || !view.options.some(({ form }) => form === SHELTER_FORM)) return view;
  const timer = new AbortController();
  const stop = AbortSignal.any([check.signal, timer.signal]);
  try {
    // Both reads share the bound. With no spot, a closed cell the bot stands in is the shelter (`holdIfClosed` waits in it):
    // its read failing is unknown, so the offer stays. The rejection is caught inside the raced promise: a read that fails
    // after the bound is no unhandled rejection.
    const read = (async () => {
      const status = await check.runtime.status();
      const search = await searchShelter(check.runtime, status, check.areas);
      if (search.spots.length > 0) return { keep: true, reason: "" };
      const closed = await readClosed(check.runtime, status.position);
      return { keep: closed !== null, reason: describeNoSpot(search) };
    })().catch(() => null);
    const found = await Promise.race([read, sleepMs(GROUND_READ_MS, stop).then(() => null, () => null)]);
    return found === null || found.keep ? view : withoutShelter(view, found.reason);
  } finally { timer.abort(); }
}
