// What a move_things trip keeps of its haul: item counts, and the haul note of what is carried and what was given back.
import { sameCentre } from "../land/plots.ts";
import type { Position } from "../runtime-client.ts";
import type { SkillContext } from "../skills.ts";
import type { HaulNote } from "../village/notes.ts";
import type { ReleasedPlaces } from "../village/old-land.ts";

/** How many of each item. */
export type Counts = Map<string, number>;

/** Adds `count` of `item`; nothing for a count of zero or less. */
export const add = (counts: Counts, item: string, count: number): void => void (count > 0 && counts.set(item, (counts.get(item) ?? 0) + count));
/** The counts of a list, the entries of one item added up. */
export const countsOf = (entries: readonly { readonly item: string; readonly count: number }[]): Counts => {
  const counts: Counts = new Map();
  for (const { item, count } of entries) add(counts, item, count);
  return counts;
};
/** The counts as a list, as the note and the actions take them. */
export const entriesOf = (counts: Counts): { item: string; count: number }[] => [...counts].map(([item, count]) => ({ item, count }));
/** The counts in words: "3 torch, 64 cobblestone". */
export const listed = (counts: Counts): string => entriesOf(counts).map(({ item, count }) => `${count} ${item}`).join(", ");

/** The haul note of this trip: what it says is carried, what was given back, and the saves that change them. */
export interface Haul {
  carried(): Counts;
  keep(carried: Counts): void;
  /** Records a plot given back: its centre, and its door when the door's plot is the one (kept so recall drops what stood there). */
  gaveBack(part: GivenBack): void;
  /** The doors and centres given back so far, by this trip and the ones before. */
  released(): ReleasedPlaces;
  /** Removes a plot the store refused to give back (its centre, and its door): the note says only what was released. */
  takeBack(part: GivenBack): void;
  /** Whether the bot was already told of the animals in its old pens: the note keeps it, so a restart does not ask again. */
  animalsTold(): boolean;
  tellAnimals(): void;
}

/** A plot given back: its centre, and the old door when it is the door's plot. */
export interface GivenBack {
  readonly centre: Position;
  readonly door?: Position;
}

/** The note's `keep` through the village (`saveHaul`); undefined when no village keeps a note or no old door is noted. */
export function haulOf(context: SkillContext): { readonly haul: Haul; readonly oldDoor: Position } | undefined {
  const village = context.villageMove;
  const first = village?.haulNote?.() ?? null;
  if (village?.saveHaul === undefined || first === null || first.oldDoor === null) return undefined;
  let note: HaulNote = first;
  const haul: Haul = {
    carried: () => countsOf(note.carried),
    keep: (next) => {
      const carried = entriesOf(next);
      if (JSON.stringify(carried) === JSON.stringify(note.carried)) return;
      note = { ...note, carried };
      village.saveHaul!(note);
    },
    gaveBack: ({ centre, door }) => {
      const released = { doors: [...note.released.doors, ...(door === undefined ? [] : [door])], centres: [...note.released.centres, centre] };
      note = { ...note, released };
      village.saveHaul!(note);
    },
    released: () => note.released,
    takeBack: ({ centre, door }) => {
      const doors = door === undefined ? note.released.doors : note.released.doors.filter((at) => !sameCentre(at, door));
      note = { ...note, released: { doors, centres: note.released.centres.filter((at) => !sameCentre(at, centre)) } };
      village.saveHaul!(note);
    },
    animalsTold: () => note.animalsTold === true,
    tellAnimals: () => {
      note = { ...note, animalsTold: true };
      village.saveHaul!(note);
    },
  };
  return { haul, oldDoor: first.oldDoor };
}
