// The night menu of a small home the record called hung: the stay behind its door, and what the ground read makes of it
// (review 2026-12-24 level6-fixes-2 d2 finding 2; plan 2026-12-25-vg1-homes T1b).
import type { KnownPlace } from "../mind.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { HomeLayout } from "../shelter/home-shelter.ts";
import { doorShut, hasDoor, homeOccupant, type HomeRead } from "../shelter/home-shut.ts";
import { sameCell } from "../skills/structure-audit.ts";
import { digShelterFact, HOME_SHELTER_FORM, HOME_SHELTER_LABEL, HOME_SHELTER_NO_PAIR_LABEL, openHomeLayout, SHUT_IN_WALK_REASON, withPlainDig, type SituationView } from "./situation-options.ts";

/** The notes of a small home whose door is at `door`: the record's and any other of it. */
function smallHomeNotes(places: readonly KnownPlace[], door: Position): NonNullable<KnownPlace["house"]>[] {
  return places.flatMap((place) => place.house?.starter === true && sameCell(place.house.door, door) ? [place.house] : []);
}

/**
 * Whether the close home at `door` is one that shuts the night out, so the plain dig is hidden beside it. A small home
 * does only with its door hung and as the home record, the one house whose door a read checks: a starter not hung is no
 * shelter (task 2c), and nothing reads another's door (plan 2026-12-25-vg1-review-fixes RF1b).
 */
export function shutsNightOut(places: readonly KnownPlace[], door: Position): boolean {
  const notes = smallHomeNotes(places, door);
  return notes.length === 0 || (notes.some((house) => house.hung === true) && places.some((place) => place.home === true && place.house !== undefined && sameCell(place.house.door, door)));
}

/**
 * The cell a go home walk ends at: the inner cell of the nearest own small home when its note says hung (a walk to its door
 * would meet a shut door), else its door. The inner cell is the layout's, read as if the door hung open (plan
 * 2026-12-25-vg1-homes T2, 2026-12-25-vg1-review-fixes RF1b).
 */
export function goHomeCell(places: readonly KnownPlace[], home: { readonly door: Position }, snapshot: BotSnapshot): Position {
  const note = smallHomeNotes(places, home.door).find((house) => house.hung === true);
  return (note === undefined ? undefined : openHomeLayout({ ...note, hung: false }, snapshot.dimension)?.inner) ?? home.door;
}

/** The offer of a home with its door hung: she stays behind it, nothing placed (the text the bench `vg1-texts.ts` tried). */
export const HOME_STAY_LABEL = "go home, walk in and stay behind your shut door until day (you sleep there when a bed is in the room or carried)";
/** The same offer when a carried bed finds no pair of the room and none stands there: it would be put outside. */
export const HOME_STAY_NO_PAIR_LABEL = "go home, walk in and stay behind your shut door until day (you sleep there when a bed is in the room)";

/** A "go home..." label with the home's danger clause (`dangerClause`, "" for none) right after those two words. */
export function warnedGoHome(label: string, warning: string): string {
  if (warning === "") return label;
  const rest = label.slice("go home".length);
  return `go home${warning}${rest === "" || rest.startsWith(",") ? "" : ","}${rest}`;
}

/**
 * The home's offer under its one form: behind its door when hung, else blocks close its doorway. `noBedPair`: the room has
 * no bed and no pair free for the carried one (`bedFitsRoom` says no). `warning`: the home's danger clause.
 */
export const homeShelterOption = (hung: boolean, noBedPair = false, warning = ""): { readonly label: string; readonly form: string } => {
  const [usual, noPair] = hung ? [HOME_STAY_LABEL, HOME_STAY_NO_PAIR_LABEL] : [HOME_SHELTER_LABEL, HOME_SHELTER_NO_PAIR_LABEL];
  return { label: warnedGoHome(noBedPair ? noPair : usual, warning), form: HOME_SHELTER_FORM };
};

/** The menu with its listed shut-in or stay reworded as `option`. */
const reworded = (view: SituationView, option: ReturnType<typeof homeShelterOption>): SituationView => ({ ...view, options: view.options.map((listed) => listed.form === HOME_SHELTER_FORM ? option : listed) });

/**
 * The menu of a home recorded hung, its door not found gone, as the read finds that door: the stay only while every door
 * cell reads shut and nobody is inside; else the plain dig and go home. A doorway not loaded keeps the stay.
 */
export function atHungDoor(view: SituationView, layout: HomeLayout, home: HomeRead, snapshot: BotSnapshot, noBedPair: boolean): SituationView {
  const stay = noBedPair ? reworded(view, homeShelterOption(true, true, view.homeCheck?.warning)) : view;
  if (!hasDoor(home)) return stay;
  if (doorShut(home)) return homeOccupant(layout, snapshot) === null ? stay : withPlainDig(view);
  const dug = withPlainDig(view);
  return { ...dug, facts: [...dug.facts, "your small home: its door stands open"] };
}

/**
 * The menu of a home with no door which can be shut: the shut-in as offered, or, where the record called it hung and the
 * read found the door gone, in the stay's place, go home hidden.
 */
export function withShutIn(view: SituationView, noBedPair: boolean): SituationView {
  const home = view.homeCheck;
  const option = homeShelterOption(false, noBedPair, home?.warning);
  // The shut-in or the stay was offered: the doorless shut-in stands under the same form.
  if (home?.shutIn === true || home?.stay === true) return reworded(view, option);
  if (home?.gone === undefined) return view;
  const { goHome, dig } = home.gone;
  const dug = withPlainDig(view, dig);
  const walk = goHome === undefined ? [] : [{ form: goHome.form, text: `${goHome.label}: ${SHUT_IN_WALK_REASON}` }];
  const options = dug.options.filter(({ form }) => form !== goHome?.form);
  options.splice(home.at - (dug.options.length - options.length), 0, option);
  const facts = dug.facts.map((fact) => fact === digShelterFact(false) ? digShelterFact(true) : fact);
  return { ...dug, facts, options, hidden: [...walk.map(({ text }) => text), ...dug.hidden], withheld: [...walk, ...(dug.withheld ?? [])] };
}
