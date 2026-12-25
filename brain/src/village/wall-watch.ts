// The bot's own watch on its village wall (collaboration S5, Task 10): when a pass of wall-read.ts runs, what it keeps
// between passes, the log of failed reads and the `village_wall` note.
import { sameDimension } from "../bot-data-sql.ts";
import { landOutOfReach } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { SignClaimFact } from "../runtime-signs.ts";
import type { Position, ProtectedArea } from "../runtime-types.ts";
import { isHomeHouse } from "../skills/set-home.ts";
import { onVillageLand, villageLand } from "./land.ts";
import { newWallMemo, readWall, wallDue, type WallFacts, type WallMemo, wallNoteRuns, type WallRun, type WallSource } from "./wall-read.ts";

/** The wall's memo, the home record it was read for, the last read's facts (its standing cells, for T24), whether the last read failed, and whether the bot is a member here now (a member of the home's village in the home's dimension). */
export type WallReader = { memo: WallMemo; home: HomeRecord | null; facts?: WallFacts; failing: boolean; member: boolean };

export function newWallReader(): WallReader {
  return { memo: newWallMemo(), home: null, failing: false, member: false };
}

/** The memo this home's wall is read into, by the watch and by a `wall` step: another home starts over. */
export function wallMemoFor(reader: WallReader, home: HomeRecord): WallMemo {
  // A new record of the same house (improve_house, set_home again) keeps its read; another door is another home.
  if (!isHomeHouse(reader.home, home.door, home.dimension)) {
    reader.memo = newWallMemo();
    reader.facts = undefined;
  }
  reader.home = home;
  return reader.memo;
}

/** The cells that stand at the wall's last read, while the bot is a member in the home's dimension; none otherwise or before a read. */
export function standingCellsOf(reader: WallReader): readonly Position[] {
  return reader.member ? reader.facts?.standing ?? [] : [];
}

/** What the bot gives {@link readVillageWall}: its runtime, its name, its home, where it stands and what it knows. */
export type VillageWallInput = {
  readonly source: WallSource;
  readonly self: string;
  readonly home: HomeRecord | null;
  readonly snapshot: { readonly position: Position; readonly dimension: string };
  readonly areas: readonly ProtectedArea[];
  readonly claims: readonly SignClaimFact[];
  readonly lightBlock: string;
  /** How long a read waits for the next one, in ms of the caller's clock. */
  readonly periodMs: number;
  readonly log: (line: string) => void;
};

/** The input's source with its failures logged: the first one, then none until a read works again. */
function loggedSource(reader: WallReader, { source, log }: VillageWallInput): WallSource {
  return {
    blocksIn: (min, max) => source.blocksIn(min, max).then(
      (read) => { reader.failing = false; return read; },
      (error: unknown) => {
        if (!reader.failing) log(`could not read your village wall: ${String(error)}`);
        reader.failing = true;
        throw error;
      },
    ),
  };
}

/**
 * The village wall on its own timer (Task 10, spec D7): a member only, within reach of the land, in the home's dimension,
 * whatever the room's light. `write` gets the `village_wall` note's runs and wall time only when the runs changed.
 */
export async function readVillageWall(reader: WallReader, input: VillageWallInput, now: number, write: (note: { runs: WallRun[]; at: string }) => void): Promise<void> {
  const { home, snapshot } = input;
  reader.member = home !== null && sameDimension(snapshot.dimension, home.dimension) && onVillageLand(input.areas, input.self, home.dimension, home.door);
  if (home === null || !reader.member) return;
  const memo = wallMemoFor(reader, home);
  const plots = villageLand(input.areas, input.self, home.dimension, home.door);
  if (landOutOfReach(plots, snapshot, "") !== null || !wallDue(memo, now, input.periodMs)) return;
  const facts = await readWall({ source: loggedSource(reader, input), self: input.self, dimension: home.dimension, at: snapshot.position, home, areas: input.areas, claims: input.claims, lightBlock: input.lightBlock }, reader.memo, now);
  if (facts === undefined) return;
  reader.facts = facts;
  const runs = wallNoteRuns(reader.memo, facts);
  if (runs !== undefined) write({ runs, at: new Date().toISOString() });
}
