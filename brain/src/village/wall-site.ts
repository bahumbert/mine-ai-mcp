// What a bot reads the village wall with, and the land that wall stands on (collaboration S5, spec D2 and D5): the line,
// others' areas, the houses and the doors that want a way out.
import { type Plot, sameCentre, sameDimension } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { SignClaimFact } from "../runtime-signs.ts";
import type { BlockArea, Position, ProtectedArea } from "../runtime-types.ts";
import { contactBox, type PlotBox, sameOwner } from "../../../src/world/plots.ts";
import { claimedHouseBox } from "../../../src/world/protected-regions.ts";
import { holds } from "../../../src/world/zone-plot.ts";
import { isDoorRow, landBoxes, type LandBox, onVillageLand, villageLand } from "./land.ts";
import type { BuiltCell } from "./notes.ts";
import { type Column, wallLine } from "./wall-line.ts";

/** The one read the wall needs: `blocksIn` of the runtime (`runtime-client.ts`). */
export type WallSource = { blocksIn(min: Position, max: Position): Promise<BlockArea> };

export type WallContext = {
  readonly source: WallSource;
  readonly self: string;
  readonly dimension: string;
  /** The bot's position: a unit with no column within `HOME_LIGHT_RANGE` of it is not read this pass. */
  readonly at: Position;
  readonly home: Pick<HomeRecord, "door" | "dimension" | "min" | "max"> | null;
  readonly areas: readonly ProtectedArea[];
  /** Others' sign claims in the dimension (`signClaims`). */
  readonly claims: readonly SignClaimFact[];
  /** The light block's name (`persona.settings.light.block`, as the production caller passes it). */
  readonly lightBlock: string;
  /** The cells the bot placed for the wall (the `village_built` note); none when absent. */
  readonly built?: readonly BuiltCell[];
};

/** The land the wall is read on, as the survey takes it. `doors` and `wanting` feed the gates (spec D2). */
export type WallSite = {
  readonly land: LandBox[];
  readonly line: Column[];
  readonly foreign: PlotBox[];
  readonly houses: PlotBox[];
  readonly plots: readonly Plot[];
  readonly doors: Column[];
  readonly wanting: PlotBox[];
  readonly homeDoor: Column;
  /** The bot's noted cells (`WallContext.built`). */
  readonly built: readonly BuiltCell[];
};

const sameBox = (box: PlotBox, area: { readonly min: Position; readonly max: Position }): boolean => sameCentre(box.min, area.min) && sameCentre(box.max, area.max);
const boxOf = (area: { readonly min: Position; readonly max: Position }): PlotBox => ({ min: area.min, max: area.max });
const columnOf = (p: Position): Column => ({ x: p.x, z: p.z });

/**
 * The rows as every member reads them for the wall: a village house kept as a box (no plot) takes its sign claim's box,
 * since each member stores it cut clear of its own ground (second review F2). The row is that claim's when it holds the
 * claim's door and lies in its box; with no such claim read, it stays as stored.
 */
function withClaimedBoxes({ areas, claims, dimension }: WallContext): ProtectedArea[] {
  return areas.map((area) => {
    if (area.village !== true || area.plot !== undefined || !sameDimension(area, dimension)) return area;
    const claim = claims.find((found) => found.door !== undefined && sameOwner(found.owner, area.owner)
      && isDoorRow(area, found.door) && holds(found, area.min) && holds(found, area.max));
    return claim === undefined ? area : { ...area, min: claim.min, max: claim.max };
  });
}

/**
 * The land of the wall, or undefined when this bot does not read a wall: no home, another dimension, or no member of a
 * village on its home's land (`onVillageLand`: a member's walls only).
 */
export function wallSite(context: WallContext): WallSite | undefined {
  const { home, self, dimension, claims } = context;
  if (home === null || home.dimension !== dimension) return undefined;
  const areas = withClaimedBoxes(context);
  if (!onVillageLand(areas, self, dimension, home.door)) return undefined;
  const land = landBoxes(areas, self, dimension, home.door);
  const plots = villageLand(areas, self, dimension, home.door);
  // A plot row is read by its contact box, as `landBoxes` draws it.
  const isLand = (area: ProtectedArea) => land.some((box) => sameBox(box, contactBox(area)));
  const ownsLand = (owner: string) => areas.some((area) => isLand(area) && sameOwner(area.owner, owner));
  const isHouseLand = (area: { readonly min: Position; readonly max: Position }) => land.some((box) => box.house && sameBox(box, area));
  const memberClaims = claims.filter((claim) => ownsLand(claim.owner));
  const foreignAreas = areas.filter((area) => sameDimension(area, dimension) && !sameOwner(area.owner, self) && !isLand(area));
  const foreignClaims = claims.filter((claim) => !ownsLand(claim.owner));
  // A member's open house (an `area` claim) is a house too: `build_structure` refuses a wall cell in the same box.
  const houses = [...memberClaims.map((claim) => boxOf(claimedHouseBox(claim))), ...land.filter((box) => box.house), { min: home.min, max: home.max }];
  // A member's claim door counts only for a house of the village: a far farm-only member's house adds no gate (spec D2).
  const houseDoors = memberClaims.flatMap((claim) => (claim.door === undefined || !isHouseLand(claim) ? [] : [columnOf(claim.door)]));
  const doors = [...plots.filter((plot) => plot.kind === "home").map((plot) => columnOf(plot.centre)), ...houseDoors];
  return {
    land,
    line: wallLine(land),
    foreign: [...foreignAreas.map(boxOf), ...foreignClaims.map(boxOf)],
    houses,
    plots,
    doors,
    wanting: plots.filter((plot) => plot.kind !== "home").map(boxOf),
    homeDoor: columnOf(home.door),
    built: context.built ?? [],
  };
}
