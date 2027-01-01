// The survey's wiring for the work prompt (plan 2026-12-21-land-plots-w2 Task 13): each step's end is heard, a judge of each kind
// offered starts when its counts are stale (never awaited), and the room text is read from memory without a call.
import type { Step } from "../actions.ts";
import { farmsInReach } from "../farming/farm-skill.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import type { KnownFarm } from "../memory.ts";
import type { HomeRecord } from "../mind.ts";
import type { TillFacts } from "../farming/site.ts";
import type { BotRuntime, Position, ProtectedArea } from "../runtime-client.ts";
import { farmLand } from "./farm-land.ts";
import { plotPlaces } from "./places.ts";
import { homeLand, ownPlots, landOutOfReach, sameDimension as inDimension, type Plot } from "./plots.ts";
import { roomText, type RoomOffer } from "./room.ts";
import type { LandSurvey } from "./survey.ts";

/** What the wiring needs of the agent: its survey, runtime, name, soil facts, the run's stop signal and its log. */
export interface RoomHost {
  readonly survey: LandSurvey;
  readonly runtime: BotRuntime;
  readonly self: string;
  readonly soil: TillFacts;
  readonly signal: () => AbortSignal;
  readonly log: (line: string) => void;
}

/** A kind the model is offered, judged from its spot: a farm from where the bot stands, a pen from its home's door. */
export interface Offer {
  readonly kind: "farm" | "pen";
  readonly at: Position;
  /** The bot's home when the offer was made: a farm is judged on the land it works (after a move, the new door's). */
  readonly home: Pick<HomeRecord, "door" | "dimension" | "moved"> | null;
}

/** The kinds offered at `position`: a farm when a farm is offered, a pen from the home's door when the prompt offers one here. */
export function offersOf(position: Position, dimension: string, home: Pick<HomeRecord, "door" | "dimension" | "moved"> | null, kinds: { readonly farm: boolean; readonly pen: boolean }): Offer[] {
  const offers: Offer[] = [];
  if (kinds.farm) offers.push({ kind: "farm", at: position, home });
  if (kinds.pen && home !== null && sameDimensionName(home.dimension, dimension)) offers.push({ kind: "pen", at: home.door, home });
  return offers;
}

/**
 * The rows of `dimension` and the land an offer is judged and read on, as `findPlot` picks them: the home's own land for a
 * pen (none while this home has no plot), the joined land of the nearest worked plot for a farm.
 */
function offerLand(offer: Offer, areas: readonly ProtectedArea[], self: string, dimension: string): { readonly here: readonly ProtectedArea[]; readonly land: readonly Plot[] } {
  const here = areas.filter((area) => inDimension(area, dimension));
  if (offer.kind === "pen") return { here, land: homeLand(ownPlots(here, self, dimension), offer.at) };
  return { here, land: farmLand(here, self, dimension, offer.home, offer.at) };
}

export class RoomSurvey {
  constructor(private readonly host: RoomHost) {}

  /**
   * A step ended at `end`, begun at `start` (the bot's place when the step was chosen) with the farms known then. A farm step that
   * tends a known farm moves no ground outside the land's plots: a growth works inside the farm's plot, and a new farm's plot
   * drops the counts when it is reserved. Only a step with no `beside` and no `side` is counted as such a tend: one that names
   * its farm by `beside` may take the new-farm path, so it drops the counts, at the cost of at most one extra re-count.
   */
  stepEnded(step: Step, start: { readonly position: Position; readonly dimension: string }, end: Position, farms: readonly KnownFarm[]): void {
    const tended = step.skill === "farm" && step.beside === undefined && step.side === undefined && farmsInReach(farms, start.position, start.dimension).length > 0;
    this.host.survey.stepEnded(step, end, tended);
  }

  /**
   * Starts a judge of each offer whose counts are stale, none under way and none that just came to nothing. Not awaited: no
   * work call waits on its reads.
   */
  startJudges(offers: readonly Offer[], dimension: string, standing: Position): void {
    for (const offer of offers) {
      if (this.host.survey.busy(offer.kind)) continue;
      this.judgeOne(offer, dimension, standing).catch((error: unknown) => this.host.log(`could not judge the ground beside the land: ${String(error)}`));
    }
  }

  private async judgeOne(offer: Offer, dimension: string, standing: Position): Promise<void> {
    const { here, land } = offerLand(offer, await this.host.runtime.protectedRegions(), this.host.self, dimension);
    const landId = land[0]?.landId;
    if (landId === undefined || !this.host.survey.isStale(offer.kind, landId) || this.host.survey.resting(offer.kind, landId)) return;
    // Counted from where the bot stands: a land out of its reach is not judged from far off (the room names it once it is near).
    if (landOutOfReach(land, { position: standing, dimension }, offer.kind) !== null) return;
    await this.host.survey.judge(offer.kind, this.host.runtime, land, here, standing, this.host.self, { signal: this.host.signal(), soil: this.host.soil });
  }

  /** The room text of the offers, read from the survey's memory: undefined when no offer has a place. */
  room(offers: readonly Offer[], areas: readonly ProtectedArea[], dimension: string, standing: Position): string | undefined {
    const rooms: RoomOffer[] = [];
    for (const offer of offers) {
      const { here, land } = offerLand(offer, areas, this.host.self, dimension);
      const landId = land[0]?.landId;
      // The room names only a land within the bot's reach, as `judgeOne` judges only one (the same check, the same standing).
      if (landId === undefined || landOutOfReach(land, { position: standing, dimension }, offer.kind) !== null) continue;
      rooms.push({ kind: offer.kind, land, work: this.host.survey.work(offer.kind, landId, plotPlaces(offer.kind, land, here, standing, this.host.self)) });
    }
    return roomText(rooms);
  }
}
