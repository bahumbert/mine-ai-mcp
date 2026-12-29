// What a status tells of who is a player (spec players-in-villages D1), and the player members of a world from before
// players were kept: both written into the village note.
import { sameOwner } from "../../../src/world/plots.ts";
import type { ProtectedArea } from "../runtime-client.ts";
import { villageMembers } from "./land.ts";
import type { VillageNote } from "./memory-note.ts";

/** The names one status gives, and which of them are agents. */
export interface StatusNames {
  readonly self: string;
  /** The players the status lists. */
  readonly listed: readonly string[];
  /** The other bots the launcher names, listed or not. */
  readonly otherAgents: readonly string[];
  readonly isAgent: (name: string) => boolean;
}

/** `held` with each of `names` not in it yet (in any case); `held` itself when none is new. */
function withNames(held: readonly string[], names: readonly string[]): readonly string[] {
  const all = [...held];
  for (const name of names) if (!all.some((known) => sameOwner(known, name))) all.push(name);
  return all.length === held.length ? held : all;
}

/** `note` with this status's names: an agent's in `knownAgents`, another listed one's in `seenPlayers`; `note` itself when none is new. */
export function withSeenNames(note: VillageNote, { self, listed, otherAgents, isAgent }: StatusNames): VillageNote {
  const others = listed.filter((name) => !sameOwner(name, self));
  const { knownAgents = [], seenPlayers = [] } = note;
  const known = withNames(knownAgents, [...otherAgents, ...others.filter(isAgent)]);
  const seen = withNames(seenPlayers, others.filter((name) => !isAgent(name)));
  if (known === knownAgents && seen === seenPlayers) return note;
  return { ...note, ...(known.length > 0 && { knownAgents: known }), ...(seen.length > 0 && { seenPlayers: seen }) };
}

/**
 * A note from before players were kept, given a built yes for each player whose house the store was already told of (spec
 * "Older worlds"): they stay members. A seen row was never told. `note` itself once it keeps players, an empty list too.
 */
export function withOlderMembers(note: VillageNote, areas: readonly ProtectedArea[], { self, isAgent }: Pick<StatusNames, "self" | "isAgent">, at: string): VillageNote {
  if (note.players !== undefined) return note;
  const owners = villageMembers(areas.filter((area) => area.seen !== true), self).filter((name) => !isAgent(name));
  return { ...note, players: owners.map((name) => ({ name, answer: "yes", at, built: true })) };
}
