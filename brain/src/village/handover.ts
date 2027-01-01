// The hand-over of a free house another has claimed (collaboration S3 D6): its builder, or a member that knows it, lets the
// builder's rows at the door go and writes the claimer's village home. The claimer's own side is claim-house.ts.
import { isLevelingMargin, plotBox, sameOwner, sharesBlock } from "../../../src/world/plots.ts";
import { holds } from "../../../src/world/zone-plot.ts";
import { placeText } from "../../../src/world/place-text.ts";
import { sameDimension as sameDimensionName } from "../bot-data-sql.ts";
import { templateOfHouse } from "../building/templates.ts";
import { sameCentre, sameDimension } from "../land/plots.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { claimsAtDoorsQuery } from "../runtime-signs.ts";
import type { VillageDeps } from "./controller.ts";
import { isDoorRow, releaseRow, writeHouses, type LandWriter } from "./land.ts";
import type { EndedPlace, FreeHouseNote } from "./places-note.ts";

/** A word that `claimer` holds the house at `door`: the claimer's own card, or a sign claim read at that door. */
export interface DoorClaim {
  readonly door: Position;
  readonly claimer: string;
  readonly dimension: string;
}

/**
 * The ends of those free `houses` of the writer's dimension that another has claimed (`told` by the claimers' cards, else
 * a sign claim read at the door), each once the builder's rows are released and the claimer's home is written. A refused
 * release or write leaves its house out, so the next status tries again. A claim read that fails hands nothing over.
 */
export async function handOverClaimed(writer: LandWriter, houses: readonly FreeHouseNote[], told: readonly DoorClaim[]): Promise<EndedPlace[]> {
  const here = houses.filter((house) => house.dimension === undefined || sameDimensionName(house.dimension, writer.dimension));
  if (here.length === 0) return [];
  const claims = [...told, ...await signClaimsAt(writer, here.map((house) => house.door))];
  const ends: EndedPlace[] = [];
  for (const house of here) {
    const claim = claims.find((found) => sameCentre(found.door, house.door) && sameDimensionName(found.dimension, writer.dimension)
      && !sameOwner(found.claimer, house.builder));
    if (claim !== undefined && await handOver(writer, house, claim.claimer)) ends.push({ ended: house.door, builder: house.builder, claimedBy: claim.claimer });
  }
  return ends;
}

/** The builder's remembered free house says who claimed it, so the models stop reading it as free; saved for the next run. */
export function renameClaimedPlaces(memory: Pick<VillageDeps["memory"], "places" | "memorize">, end: EndedPlace): void {
  for (const [index, place] of memory.places.entries()) {
    if (place.house?.as !== "free" || !sameCentre(place.house.door, end.ended)) continue;
    const renamed = { ...place, name: `the ${templateOfHouse(place.house)?.kind ?? "house"} you built, claimed by ${JSON.stringify(end.claimedBy)}` };
    memory.places[index] = renamed;
    void memory.memorize({ kind: "place", place: renamed });
  }
}

/** The claims of others at `doors` as the bot data holds them; none when they cannot be read. */
async function signClaimsAt(writer: LandWriter, doors: readonly Position[]): Promise<DoorClaim[]> {
  try {
    const rows = await writer.runtime.queryBotData(claimsAtDoorsQuery(writer.self, writer.dimension, doors));
    return rows.map(([owner, x, y, z]) => ({ claimer: String(owner), door: { x: Number(x), y: Number(y), z: Number(z) }, dimension: writer.dimension }));
  } catch (error) {
    writer.log(`could not read the claims on the free houses: ${String(error)}`);
    return [];
  }
}

/**
 * Releases the builder's rows of the house and writes `claimer`'s village home there; false when either was refused or
 * threw (a name the store cannot take), so one house never stops the cards of the pass.
 */
async function handOver(writer: LandWriter, house: FreeHouseNote, claimer: string): Promise<boolean> {
  const claimed = `${house.builder}'s free house at ${placeText(house.door)} is claimed by ${claimer}`;
  try {
    for (const row of builderRows(writer, house)) {
      const refused = await releaseRow(writer, row);
      if (refused !== null) {
        writer.log(`${claimed}, but its row #${row.regionId} is not released: ${refused}`);
        return false;
      }
    }
    const [outcome] = await writeHouses(writer, [{ owner: claimer, door: house.door, min: house.min, max: house.max }]);
    return outcome?.written !== "refused";
  } catch (error) {
    writer.log(`${claimed}, but it could not be handed over: ${String(error)}`);
    return false;
  }
}

/**
 * The builder's rows that keep its free house, its boxes before its plot. Another bot's row (`holder`) is its holder's to
 * release, and has no id here.
 */
function builderRows(writer: LandWriter, house: FreeHouseNote): ProtectedArea[] {
  const rows = writer.areas.filter((area) => area.holder === undefined && area.seen !== true && sameOwner(area.owner, house.builder)
    && sameDimension(area, writer.dimension) && keepsHouse(area, house));
  return rows.sort((a, b) => Number(a.plot !== undefined) - Number(b.plot !== undefined));
}

/**
 * Whether a row of the builder's keeps the house: the home plot on its door, or, of its own boxes, each that lies on the
 * house, whatever its corners, since one left opens the house to the builder (second review, watch 1). A box reaching
 * past the door's home plot keeps more than this house: releasing it would open ground no row of the claimer's holds.
 * A box held as a village row is the row of its door (`isDoorRow`); a leveling margin is its job's.
 */
function keepsHouse(area: ProtectedArea, house: FreeHouseNote): boolean {
  if (area.plot !== undefined || area.village === true) return isDoorRow(area, house.door);
  const plot = plotBox("home", house.door);
  return !isLevelingMargin(area) && sharesBlock(area, house) && holds(plot, area.min) && holds(plot, area.max);
}
