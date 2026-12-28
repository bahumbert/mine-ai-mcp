// Giving the old land back (spec D8 step 4), the end of a move_things trip: the old pens' animals told first, the old rows released, the unfinished houses on them given up.
import { placeText } from "#src/world/place-text.js";
import { insideColumns, sameOwner } from "../../../src/world/plots.ts";
import { PEN_READ_RANGE } from "../agent/pen-census.ts";
import { unfinishedName } from "../building/house-facts.ts";
import { sameDimension } from "../land/plots.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { atDoor, releaseOrder, withoutReleasedHomes, type ReleasedPlaces } from "../village/old-land.ts";
import { noteUnfinished } from "./build-house.ts";
import type { GivenBack, Haul } from "./haul-record.ts";
import { releaseArea } from "./protect-area.ts";

/** The old land as a trip read it: its rows, every area read with them, and the dimension. */
export interface OldLandRead {
  readonly old: ProtectedArea[];
  readonly areas: readonly ProtectedArea[];
  readonly dimension: string;
}

/** What giving the old land back said: its words; `failed` when a release was refused or unconfirmed, `stopped` when cut by the agent. */
export interface GiveBack {
  readonly words: readonly string[];
  readonly failed?: true;
  readonly stopped?: true;
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * Gives up the unfinished homes of the bot's own on land its move has given back (no own area of `areas` stands there), as
 * `abandon_house` does (their areas went with the land), and says so; null when none stood there. A build told to go on
 * there would walk it back to that land.
 */
export function leaveReleasedHouses(context: SkillContext, released: ReleasedPlaces, areas: readonly ProtectedArea[], dimension: string): string | null {
  const note = context.building?.unfinished;
  const { self } = context;
  if (note === null || note === undefined || self === undefined) return null;
  const standing = areas.filter((area) => area.village !== true && area.seen !== true && sameOwner(area.owner, self));
  const kept = withoutReleasedHomes(note, self, released, standing, dimension);
  if (kept === note) return null;
  noteUnfinished(context, kept);
  const gone = [note, ...(note.previous === undefined ? [] : [note.previous])].filter((house) => house.site !== kept?.site);
  const named = gone.map((house) => `${unfinishedName(house, self)} at ${placeText(house.site.door)}`).join(" and ");
  return `gave up ${named}, on the land given back: ${gone.length === 1 ? "it is" : "they are"} no longer tracked, what stands there stays`;
}

/** The areas as they stand now; when that read fails, the trip's own less what it gave back, so the house note is still written. */
async function areasAfter(context: SkillContext, before: readonly ProtectedArea[], givenBack: ReadonlySet<number>): Promise<readonly ProtectedArea[]> {
  return await context.runtime.protectedRegions().catch(() => before.filter((area) => !givenBack.has(area.regionId)));
}

/**
 * Gives the old land back ({@link releaseOldRows}); an unfinished home of its own on what was given goes with it, told
 * after the release's words.
 */
async function giveBackOld(context: SkillContext, haul: Haul, oldDoor: Position, land: OldLandRead): Promise<GiveBack> {
  const given = await releaseOldRows(context, haul, oldDoor, land.old);
  const gaveUp = leaveReleasedHouses(context, haul.released(), await areasAfter(context, land.areas, given.ids), land.dimension);
  return gaveUp === null ? given : { ...given, words: [...given.words, gaveUp] };
}

/** "2 plots, 1 box": what was given back, in words. */
const releasedParts = (plots: number, boxes: number): string => [...(plots > 0 ? [plural(plots, "plot")] : []), ...(boxes > 0 ? [plural(boxes, "box")] : [])].join(", ");

/**
 * Releases the old rows, once every old chest was read and is empty (spec D8 step 4): its built boxes, then its plots,
 * the door's plot last. A plot is noted before its release is asked; a refused one is taken back out of the note, one whose
 * answer was cut is kept (the store may have released it: the next trip finds it released or releases it again). A failure
 * or a stop leaves the rest for the next trip. The journal gets `old_land_released` once all of it is given back.
 */
async function releaseOldRows(context: SkillContext, haul: Haul, oldDoor: Position, old: readonly ProtectedArea[]): Promise<GiveBack & { readonly ids: ReadonlySet<number> }> {
  let plots = 0;
  let boxes = 0;
  const ids = new Set<number>();
  const soFar = (): string => `released so far: ${releasedParts(plots, boxes) || "nothing"}`;
  for (const area of releaseOrder(old, oldDoor)) {
    if (context.signal.aborted) return { words: [`stopped giving back your old land (${soFar()}): send move_things again`], stopped: true, ids };
    const part: GivenBack | undefined = area.plot === undefined ? undefined : { centre: area.plot.centre, ...(atDoor(area, oldDoor) && { door: oldDoor }) };
    if (part !== undefined) haul.gaveBack(part);
    let outcome: SkillResult;
    try {
      outcome = await releaseArea(context, area.regionId);
    } catch (error) {
      return { words: [`could not confirm giving back your old land (${soFar()}): ${error instanceof Error ? error.message : String(error)}; send move_things again`], failed: true, ids };
    }
    if (outcome.status === "failed") {
      if (part !== undefined) haul.takeBack(part);
      return { words: [`could not give back your old land (${soFar()}): ${outcome.detail}; send move_things again`], failed: true, ids };
    }
    ids.add(area.regionId);
    if (part === undefined) boxes += 1;
    else plots += 1;
  }
  const words = `released your old land (${releasedParts(plots, boxes)})`;
  context.villageMove?.journalHaul?.({ kind: "village", event: "old_land_released", detail: words });
  return { words: [words], ids };
}

/** A pen on the old land with animals last counted in it: how many, and each kind's count at its gate. */
interface Herd {
  readonly animals: number;
  readonly words: string;
}

/** The pens standing on the old land that hold animals: they are never carried, so the trip's result tells of them. */
function herdsInOldPens(context: SkillContext, old: readonly ProtectedArea[]): Herd[] {
  const pens = (context.pens?.() ?? []).filter((pen) => old.some((area) => sameDimension(area, pen.dimension) && insideColumns(pen.box, area)));
  return pens.flatMap((pen) => {
    const kinds = (pen.census?.animals ?? []).map(({ name, adults, young }) => ({ name, count: adults + young })).filter(({ count }) => count > 0);
    if (kinds.length === 0) return [];
    const words = `${kinds.map(({ name, count }) => `${count} ${name}`).join(", ")} at gate ${placeText(pen.gate)}`;
    return [{ animals: kinds.reduce((sum, { count }) => sum + count, 0), words }];
  });
}

/**
 * Said in place of the first release while old pens hold animals (spec D8): where they are, the pen step that acts on them
 * from there (`cull`: no pen step takes animals out of a pen), and what the next trip does.
 */
const heldForAnimals = (herds: readonly Herd[]): string =>
  `your old pens hold ${herds.map(({ words }) => words).join(" and ")}, so your old land is not given up yet: {"skill":"pen","do":"cull","animal":"<id>","keep":<n>} kills the grown ones beyond keep for their drops (go_to that gate first: it acts on the pen within ${PEN_READ_RANGE} blocks of you that holds the most grown ones of that kind), or send move_things again: once your old chests are empty it gives the land up and the animals still there stay`;

/**
 * The end of a trip that may give the old land back (`releasable`), with what it says of the old pens' animals: the first
 * such trip only tells of them; with none, or already told, the land is given back.
 */
export async function releaseOrTell(context: SkillContext, haul: Haul, oldDoor: Position, land: OldLandRead, releasable: boolean): Promise<GiveBack> {
  const herds = herdsInOldPens(context, land.old);
  const animals = herds.reduce((sum, herd) => sum + herd.animals, 0);
  const stay = animals === 0 ? [] : [`${plural(animals, "animal")} in your old pens stay there`];
  if (!releasable) return { words: stay };
  if (context.signal.aborted) return { words: [], stopped: true };
  if (animals > 0 && !haul.animalsTold()) {
    haul.tellAnimals();
    return { words: [heldForAnimals(herds)] };
  }
  const given = await giveBackOld(context, haul, oldDoor, land);
  return { ...given, words: [...stay, ...given.words] };
}
