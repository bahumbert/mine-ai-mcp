// The room text of the work prompt (plan 2026-12-21-land-plots-w2 Task 13): the room line of each kind offered, joined.
import type { PlotKind } from "../../../src/world/plots.ts";
import type { PlaceWork, Plot } from "./plots.ts";
import { roomLine } from "./places.ts";

/** One kind offered to the model, with the places the survey gives it (`LandSurvey.work`) and the land they are on. */
export interface RoomOffer {
  readonly kind: PlotKind;
  readonly land: readonly Plot[];
  readonly work: readonly PlaceWork[];
}

/** The room lines of the offers that have a place, joined by "; "; undefined when none has one. */
export function roomText(offers: readonly RoomOffer[]): string | undefined {
  const lines = offers.map((offer) => roomLine(offer.kind, offer.land, offer.work)).filter((line): line is string => line !== null);
  return lines.length === 0 ? undefined : lines.join("; ");
}
