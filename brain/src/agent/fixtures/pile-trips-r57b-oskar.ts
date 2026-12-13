// Oskar's six deaths and seven recovery trips of run r57b (run set 57, 2026-12-13), replayed by failed-steps.test.ts.
// The data is in pile-trips-r57b-oskar.json beside this file, with its source (the r57b bot database and the run data).
// Every death is at -2308.5 69 -1673.7 (D5 at z -1673.5), "Oskar fell from a high place", health 20. Every trip started with an empty bag.
// The 17:12:31 attempt is the one today's guard refused (its pile D5 is the death of trip G, which the guard lifted for nothing).
import type { LastDeath } from "../../last-death.ts";
import type { Position } from "../../runtime-client.ts";
import data from "./pile-trips-r57b-oskar.json" with { type: "json" };

type DeathName = keyof typeof data.deaths;
type TripName = keyof typeof data.trips;
type PlaceName = keyof typeof data.positions;

/** One death of Oskar's: where it was, when it was seen, what it carried (341, 109, 25, 1, 1 and 0 items). */
function death(name: DeathName): LastDeath {
  const record = data.deaths[name];
  const place: PlaceName = "position" in record ? (record.position as PlaceName) : "death";
  return {
    dimension: "overworld",
    position: data.positions[place],
    observedAt: record.observedAt,
    minutesAgo: 0,
    cause: data.cause,
    worldTicksAgo: null,
    carried: record.carried,
  };
}

const DEATHS: Record<DeathName, LastDeath> = {
  D1: death("D1"),
  D2: death("D2"),
  D3: death("D3"),
  D4: death("D4"),
  D5: death("D5"),
  D6: death("D6"),
};

export const OSKAR_DEATHS: Readonly<Record<DeathName, LastDeath>> = DEATHS;

/** A trip as the bot began it: the state it started from (`lastDeath` and `recentDeaths`, newest first) and how it ended. */
export interface OskarTrip {
  readonly at: string;
  readonly from: Position;
  readonly lastDeath: LastDeath;
  readonly recentDeaths: readonly LastDeath[];
  /** `died`: the trip's own step ended in a death; `stopped`: set aside by the work tier; `refused`: today's guard refused it. */
  readonly end: "died" | "stopped" | "refused";
}

function trip(name: TripName): OskarTrip {
  const record = data.trips[name];
  return {
    at: record.at,
    from: data.positions[record.from as PlaceName],
    lastDeath: DEATHS[record.lastDeath as DeathName],
    recentDeaths: record.recentDeaths.map((death) => DEATHS[death as DeathName]),
    end: record.end as OskarTrip["end"],
  };
}

/** Every trip of Oskar's, in order (trips A to G, then the 17:12:31 attempt). The bag is empty at each start. */
export const OSKAR_TRIPS: Readonly<Record<TripName, OskarTrip>> = {
  A: trip("A"),
  B: trip("B"),
  C: trip("C"),
  D: trip("D"),
  E: trip("E"),
  F: trip("F"),
  G: trip("G"),
  attempt1712: trip("attempt1712"),
};
