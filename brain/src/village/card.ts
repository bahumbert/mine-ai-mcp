// The land card (collaboration S1): a village member's card, its home and the farms or pens it has on the host's land. The
// card's rows are written as village rows; the bot's own name is never written from a card.
import { sameOwner } from "../../../src/world/plots.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { protectPlot } from "../land/reserve.ts";
import type { Preferences } from "../persona.ts";
import type { Position } from "../runtime-client.ts";
import type { LandWriter } from "./land.ts";

export interface CardHouse {
  readonly owner: string;
  readonly door: Position;
}

/** A farm or a pen on the card owner's land, by its centre, with the bot it belongs to. */
export interface CardPlot {
  readonly kind: "farm" | "pen";
  readonly centre: Position;
  readonly owner: string;
}

/**
 * A member's card: its owner, the dimension it is in, the door of its home (null when it has none) and whether that home
 * is temporary (a temporary home is not written), the houses it lists, and the farms and pens of its home's land.
 */
export interface LandCard {
  readonly owner: string;
  readonly dimension: string;
  readonly door: Position | null;
  readonly temporary: boolean;
  readonly houses: readonly CardHouse[];
  readonly plots: readonly CardPlot[];
  /** The owner's own persona lists (spec D1: not stored; absent when its persona has none). */
  readonly tastes?: Preferences;
}

/**
 * Writes a card's home (under its owner, before its plots), the listed houses and the plots as village rows, each under its
 * owner. A card in another dimension is kept for later and writes nothing; no row of the bot's own name is written. A plot the rule
 * does not take yet (it does not touch the land until another row of the card lands) is tried again in a later pass; the
 * refusals left after the last pass are logged.
 */
export async function writeCard(writer: LandWriter, card: LandCard): Promise<"kept" | "written"> {
  if (!sameDimensionName(card.dimension, writer.dimension)) return "kept";
  const own = sameOwner(card.owner, writer.self);
  if (!own && card.door !== null && !card.temporary) await writeHome(writer, card.owner, card.door);
  for (const house of card.houses) if (!sameOwner(house.owner, writer.self)) await writeHome(writer, house.owner, house.door);
  await writePlots(writer, card.plots.filter((plot) => !sameOwner(plot.owner, writer.self)));
  return "written";
}

/** A member's home plot at its door, flagged village; a refusal is logged. */
async function writeHome(writer: LandWriter, owner: string, door: Position): Promise<void> {
  const write = await protectPlot(writer, "home", door, `${owner}'s home`, "a house on the village land", owner, true);
  if ("refused" in write) writer.log(`${owner}'s house at ${placeText(door)} is refused: ${write.refused}`);
}

/** Passes over the plots until a pass writes none new; the plots left after the last pass are logged with their refusal. */
async function writePlots(writer: LandWriter, plots: readonly CardPlot[]): Promise<void> {
  let pending = plots;
  let added = true;
  const refused = new Map<CardPlot, string>();
  while (added && pending.length > 0) {
    added = false;
    const next: CardPlot[] = [];
    for (const plot of pending) {
      const write = await protectPlot(writer, plot.kind, plot.centre, `${plot.owner}'s ${plot.kind}`, `a ${plot.kind} on the village land`, plot.owner, true);
      if ("refused" in write) {
        refused.set(plot, write.refused);
        next.push(plot);
        continue;
      }
      refused.delete(plot);
      added ||= write.created;
    }
    pending = next;
  }
  for (const plot of pending) writer.log(`${plot.owner}'s ${plot.kind} at ${placeText(plot.centre)} is refused: ${refused.get(plot) ?? "no answer"}`);
}
