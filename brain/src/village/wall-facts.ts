// The village wall's facts for the bots (collaboration S5): the hint (Task 15, spec D7 and D10) and the work prompt's stretch
// list (Task 16, spec D6 and D10). A member's wall with work tells what it can do: gates first, then stretches to build, then
// the partly standing ones, each named with the blocks it needs; with none left, the bot's old stretches to take down (Task
// 20, spec D9). No taste gates the hint or the list: building is the model's choice.
import { sameOwner } from "../../../src/world/plots.ts";
import { feelingOf } from "../activity-draw.ts";
import type { Opportunity } from "../opportunities.ts";
import type { Preferences } from "../persona.ts";
import type { ProtectedArea } from "../runtime-types.ts";
import type { ColumnClaim, VillageBoard } from "./board.ts";
import { villageMembers } from "./land.ts";
import type { Column } from "./wall-line.ts";
import type { OldStretch } from "./wall-old.ts";
import type { WallFacts, WallRun } from "./wall-read.ts";

/**
 * What the hint needs of the bot's wall: whether it is a member of the village here, whether its persona has the `wall` skill (no
 * skill, no hint and no list: it could not build what they name), and the last read's facts (none before one).
 */
export type WallHintFacts = { readonly member: boolean; readonly skill: boolean; readonly wall?: WallFacts };

/** The most stretches the work prompt's list gives; a further one is `; ..` (spec D10). */
const LIST_SHOWN = 4;

/** What a stretch list needs of the world: the bot's position, who holds a stretch, and the other members and how each feels about building. */
export type WallListHost = {
  readonly at: { readonly x: number; readonly z: number };
  /** Another member holding a column of the run, or undefined when none does. */
  readonly holderOf: (run: Pick<WallRun, "id" | "from" | "to">) => string | undefined;
  readonly members: readonly string[];
  readonly feelingOf: (name: string) => ReturnType<typeof feelingOf>;
};

/** Who holds a column `covers` takes, other than `self`; undefined when no other bot does (the `wall` step and the stretch list). */
export function otherHolder(claims: readonly ColumnClaim[], self: string, covers: (column: Column) => boolean): string | undefined {
  return claims.find((claim) => !sameOwner(claim.by, self) && covers(claim))?.by;
}

/** The runs of a wall with something to build, split by kind: gates (a missing one), stretches, and partly standing ones. */
function buildable(wall: WallFacts): { gates: WallRun[]; stretches: WallRun[]; partlyStanding: WallRun[] } {
  const gateIds = new Set(wall.gates.filter((gate) => !gate.standing).map((gate) => gate.id));
  // A gap stretch with other columns to fill counts too: only its gap columns are no work.
  const toBuild = wall.runs.filter((run) => run.state === "to_build" || (run.state === "gap" && run.fill > 0));
  return {
    gates: toBuild.filter((run) => gateIds.has(run.id)),
    stretches: toBuild.filter((run) => !gateIds.has(run.id) && !run.partlyStanding),
    partlyStanding: toBuild.filter((run) => !gateIds.has(run.id) && run.partlyStanding),
  };
}

/** What the bot is told of a wall: the runs to build (none once closed) and the old stretches due to be taken down. */
function workOf(wall: WallFacts): ReturnType<typeof buildable> & { readonly old: readonly OldStretch[] } {
  const build = wall.closed ? { gates: [], stretches: [], partlyStanding: [] } : buildable(wall);
  return { ...build, old: wall.takeDownDue ? wall.old : [] };
}

/** `<k> old stretch(es) to take down`, the words of spec D9. */
const oldCount = (old: readonly OldStretch[]): string => `${old.length} old ${old.length === 1 ? "stretch" : "stretches"} to take down`;

/** One group of the hint: its count, and the first run named with its blocks (`; ..` when more than one). */
function groupPart(runs: readonly WallRun[], label: (count: number) => string): string | undefined {
  const first = runs[0];
  if (first === undefined) return undefined;
  return `${label(runs.length)} (${first.id}, needs ${first.fill}${runs.length > 1 ? "; .." : ""})`;
}

/**
 * The hint of a wall with work: nothing when the bot is no member here or has no wall skill, the wall is not read yet, or
 * nothing is to build or take down (a gap or an unread stretch is no work to do).
 */
export function wallHint(facts: WallHintFacts | undefined): Opportunity[] {
  const wall = facts?.wall;
  if (facts?.member !== true || facts.skill !== true || wall === undefined) return [];
  const { gates, stretches, partlyStanding, old } = workOf(wall);
  const build = [
    groupPart(gates, (count) => `${count} ${count === 1 ? "gate" : "gates"} to build`),
    groupPart(stretches, (count) => `${count} ${count === 1 ? "stretch" : "stretches"} to build`),
    groupPart(partlyStanding, (count) => `${count} partly standing`),
  ].filter((part): part is string => part !== undefined);
  const parts = [...build, ...(old.length === 0 ? [] : [`${oldCount(old)} (${old[0]!.id}${old.length > 1 ? "; .." : ""})`])];
  if (parts.length === 0) return [];
  const head = build.length > 0 ? "your village's wall is open" : "your village's wall";
  return [{ activities: ["building"], pressing: true, text: `${head}: ${parts.join(", ")}` }];
}

/** The blocks along a run: its length in its one axis (a gate is one block). */
const lengthOf = (run: WallRun): number => Math.max(Math.abs(run.to.x - run.from.x), Math.abs(run.to.z - run.from.z)) + 1;

/** The Manhattan distance from the bot to the nearer end of a run. */
const distanceOf = (run: Pick<WallRun, "from" | "to">, at: WallListHost["at"]): number =>
  Math.min(...[run.from, run.to].map((end) => Math.abs(end.x - at.x) + Math.abs(end.z - at.z)));

/** One list entry: `<id> <length> long needs <fill>`, then who is building it. */
function entryOf(run: WallRun, host: WallListHost): string {
  const head = `${run.id} ${lengthOf(run)} long needs ${run.fill}`;
  const holder = host.holderOf(run);
  return holder === undefined ? head : `${head}, ${holder} is building it`;
}

/** What the list says of a member's taste for building: nothing unless it loves or dislikes it. */
function tasteOf(name: string, host: WallListHost): string[] {
  const feeling = host.feelingOf(name);
  if (feeling === "loves") return [`${name} loves building`];
  return feeling === "dislikes" || feeling === "hates" ? [`${name} dislikes building`] : [];
}

/** An old stretch as the claim lookup and the distance take a run: its id and its two ends. */
const endsOf = (old: OldStretch): Pick<WallRun, "id" | "from" | "to"> => ({ id: old.id, from: old.columns[0]!, to: old.columns[old.columns.length - 1]! });

/** One old entry: `<id> <length> long`, then who holds it (short words: the longest list stays within the work budget). */
function oldEntryOf(old: OldStretch, host: WallListHost): string {
  const head = `${old.id} ${old.columns.length} long`;
  const holder = host.holderOf(endsOf(old));
  return holder === undefined ? head : `${head}, ${holder} is on it`;
}

/**
 * The work prompt's stretch list: the gates first, then the stretches to build and the partly standing ones, then the old
 * stretches to take down (with how to send them), each nearest first; at most four, the rest `; ..`; then each other member
 * who loves or dislikes building, once. Undefined when the bot is no member or has no wall skill, the wall is not read, or
 * there is nothing to build or take down.
 */
export function wallStretchList(facts: WallHintFacts | undefined, host: WallListHost): string | undefined {
  const wall = facts?.wall;
  if (facts?.member !== true || facts.skill !== true || wall === undefined) return undefined;
  const { gates, stretches, partlyStanding, old } = workOf(wall);
  const byDistance = <T extends Pick<WallRun, "from" | "to">>(runs: readonly T[]) => [...runs].sort((a, b) => distanceOf(a, host.at) - distanceOf(b, host.at));
  const built = [...byDistance(gates), ...byDistance([...stretches, ...partlyStanding])].map((run) => entryOf(run, host));
  const oldEntries = byDistance(old.map((stretch) => ({ ...endsOf(stretch), stretch }))).map(({ stretch }) => oldEntryOf(stretch, host));
  const ordered = [...built, ...oldEntries];
  if (ordered.length === 0) return undefined;
  const shown = ordered.slice(0, LIST_SHOWN);
  // The old ones' count and how to send them head the first old entry shown.
  if (shown.length > built.length) shown[built.length] = `${oldCount(old)} with "take_down":true: ${shown[built.length]}`;
  const more = ordered.length > LIST_SHOWN ? [".."] : [];
  return [...shown, ...more, ...host.members.flatMap((name) => tasteOf(name, host))].join("; ");
}

/**
 * The list's host of a bot: its position, the other bots' claims on the board (in the same dimension), the other members
 * and the tastes each one's card told the bot. The bot's own claims are not holders.
 */
export function wallListHost(input: {
  readonly at: WallListHost["at"];
  readonly self: string;
  readonly claims: readonly ColumnClaim[];
  readonly members: readonly string[];
  readonly tastesOf: (name: string) => Preferences | undefined;
}): WallListHost {
  const { at, self, claims, members, tastesOf } = input;
  return {
    at,
    members,
    holderOf: (run) => {
      // A stretch is straight and a gate one column, so the box of its two ends holds exactly its columns.
      const [minX, maxX] = [Math.min(run.from.x, run.to.x), Math.max(run.from.x, run.to.x)];
      const [minZ, maxZ] = [Math.min(run.from.z, run.to.z), Math.max(run.from.z, run.to.z)];
      return otherHolder(claims, self, (claim) => claim.x >= minX && claim.x <= maxX && claim.z >= minZ && claim.z <= maxZ);
    },
    feelingOf: (name) => feelingOf("building", tastesOf(name)),
  };
}

/**
 * The work prompt's wall part for a bot (`agent.ts` spreads it into the work input): `{ wall }` when the bot has a stretch
 * list, `{}` otherwise, so no village leaves the prompt as it was. The board supplies the holders and the members' tastes,
 * the rows (`areas`) the members.
 */
export function wallExtra(input: {
  readonly memory: WallHintFacts;
  readonly board: Pick<VillageBoard, "heldColumns" | "cardOf"> | undefined;
  readonly self: string;
  readonly areas: readonly ProtectedArea[];
  readonly at: WallListHost["at"];
  readonly dimension: string;
}): { readonly wall?: string } {
  const { memory, board, self, areas, at, dimension } = input;
  const wall = wallStretchList(memory, wallListHost({
    at, self, claims: board?.heldColumns(dimension) ?? [], members: villageMembers(areas, self),
    tastesOf: (name) => board?.cardOf(self, name)?.tastes,
  }));
  return wall === undefined ? {} : { wall };
}
