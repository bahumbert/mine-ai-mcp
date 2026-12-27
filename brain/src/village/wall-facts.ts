// The village wall's facts for the bots (collaboration S5): the hint (Task 15, spec D7 and D10), the work prompt's stretch
// list (Task 16, spec D6 and D10) and the next part a `wall` step's answer names (amendment a1). A member's wall with work
// tells what it can do: gates first, then stretches to build, then the partly standing ones, each named with what it takes
// and, in the list, whether the bot carries it; with none left, the bot's old stretches to take down (Task 20, spec D9).
// The list and the answers say which step does it, written whole (Task 18c). No taste gates them: building is the model's
// choice.
import { sameOwner } from "../../../src/world/plots.ts";
import type { Step } from "../actions.ts";
import { feelingOf } from "../activity-draw.ts";
import { carried, type Stacks } from "../gathering/stacks.ts";
import type { Opportunity } from "../opportunities.ts";
import type { Preferences } from "../persona.ts";
import type { BlockKind } from "../runtime-blocks.ts";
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

type CarriedKind = { readonly name: string; readonly count: number };

/** The kinds the bot carries that a stretch takes and that a gate takes, each with how many. */
export type WallCarried = { readonly blocks: readonly CarriedKind[]; readonly gates: readonly CarriedKind[] };

/** Whether the `wall` step takes a block of this kind: any fence gate in a gate, a full block in a stretch. */
export const fitsWallPart = (gate: boolean, kind: BlockKind | null | undefined): boolean =>
  gate ? kind?.tags?.includes("fence_gates") === true : kind?.fullCube === true;

/** What the bot carries for the wall, kind by kind, in the inventory's order. */
export function carriedForWall(inventory: Stacks, kinds: ReadonlyMap<string, BlockKind | null>): WallCarried {
  const names = [...new Set(inventory.map((stack) => stack.name))];
  const fitting = (gate: boolean): CarriedKind[] => names.filter((name) => fitsWallPart(gate, kinds.get(name))).map((name) => ({ name, count: carried(inventory, name) }));
  return { blocks: fitting(false), gates: fitting(true) };
}

/**
 * What a stretch list needs of the world: the bot's position, who holds a stretch, the other members and how each feels
 * about building, and what the bot carries for the wall (absent: the block kinds could not be read, so nothing is said of it).
 */
export type WallListHost = {
  readonly at: { readonly x: number; readonly z: number };
  readonly carries?: WallCarried;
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

/**
 * What the bot is told of a wall: the runs to build (none once closed), the old stretches due to be taken down, and whether
 * a gate is still missing (the `wall` step then refuses every stretch).
 */
type Work = ReturnType<typeof buildable> & { readonly old: readonly OldStretch[]; readonly gateMissing: boolean };

function workOf(wall: WallFacts): Work {
  const build = wall.closed ? { gates: [], stretches: [], partlyStanding: [] } : buildable(wall);
  return { ...build, old: wall.takeDownDue ? wall.old : [], gateMissing: wall.gates.some((gate) => !gate.standing) };
}

/** The work a member with the wall skill has on its read wall; undefined for any other bot, and with no wall read yet. */
function memberWork(facts: WallHintFacts | undefined): Work | undefined {
  return facts?.member === true && facts.skill === true && facts.wall !== undefined ? workOf(facts.wall) : undefined;
}

/** `<k> old stretch(es) to take down`, the words of spec D9. */
const oldCount = (old: readonly OldStretch[]): string => `${old.length} old ${old.length === 1 ? "stretch" : "stretches"} to take down`;

/** What one part takes, the words of the hint and of the list: one gate, or the blocks a stretch still misses. */
const takesWords = (run: WallRun, gate: boolean): string => (gate ? "takes 1 fence gate" : `takes ${run.fill} block${run.fill === 1 ? "" : "s"}`);

/** One group of the hint: its count, and the first run named with what it takes (`; ..` when more than one). */
function groupPart(runs: readonly WallRun[], gate: boolean, label: (count: number) => string): string | undefined {
  const first = runs[0];
  if (first === undefined) return undefined;
  return `${label(runs.length)} (${first.id}, ${takesWords(first, gate)}${runs.length > 1 ? "; .." : ""})`;
}

/**
 * The hint of a wall with work: nothing when the bot is no member here or has no wall skill, the wall is not read yet, or
 * nothing is to build or take down (a gap or an unread stretch is no work to do).
 */
export function wallHint(facts: WallHintFacts | undefined): Opportunity[] {
  const work = memberWork(facts);
  if (work === undefined) return [];
  const { gates, stretches, partlyStanding, old } = work;
  const build = [
    groupPart(gates, true, (count) => `${count} ${count === 1 ? "gate" : "gates"} to build`),
    groupPart(stretches, false, (count) => `${count} ${count === 1 ? "stretch" : "stretches"} to build`),
    groupPart(partlyStanding, false, (count) => `${count} partly standing`),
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

/**
 * What a part takes, and whether the bot carries it now (first bench, 2026-12-25: "needs 14" read as "you lack 14" with 64
 * carried). A gate takes one gate, a stretch the blocks it still misses. A stretch's short count names the block it is
 * counted from: the step counts one kind, so the same count of another kind would not do.
 */
function takesOf(run: WallRun, gate: boolean, carries: WallCarried | undefined): string {
  const takes = takesWords(run, gate);
  if (carries === undefined) return takes;
  const most = (gate ? carries.gates : carries.blocks).reduce<CarriedKind | undefined>((best, next) => (best === undefined || next.count > best.count ? next : best), undefined);
  const missing = neededOf(run, gate) - (most?.count ?? 0);
  if (missing <= 0) return `${takes}, nothing to fetch`;
  const kind = gate || most === undefined ? "" : `${most.name} `;
  return `${takes}, ${missing} more ${kind}to fetch`;
}

/** How many of one kind the step takes for a part. */
const neededOf = (run: WallRun, gate: boolean): number => (gate ? 1 : run.fill);

/** The carried kinds that are each enough for the part on their own, in the inventory's order. */
export function enoughFor(run: WallRun, gate: boolean, carries: WallCarried | undefined): readonly CarriedKind[] {
  return (gate ? carries?.gates : carries?.blocks)?.filter((kind) => kind.count >= neededOf(run, gate)) ?? [];
}

type WallStep = Extract<Step, { skill: "wall" }>;

/**
 * The step that builds a part, with the item `named`; with none named, the one carried kind that is enough for it. With
 * none or several of those the choice stays the model's, and a place for the id is left.
 */
export function wallStepOf(run: WallRun, gate: boolean, carries: WallCarried | undefined, named?: string): WallStep {
  const enough = enoughFor(run, gate, carries);
  const item = named ?? (enough.length === 1 ? enough[0]!.name : undefined);
  const material = gate ? { gate: item ?? "<fence gate id>" } : { block: item ?? "<block id>" };
  return { skill: "wall", stretch: run.id, ...material };
}

/**
 * The list's first fact: which step builds this wall. Without it the model sent `build` with a wall template for the
 * village's wall (second bench, 2026-12-25: 78 of 80 gate answers).
 */
const WALL_STEP_FACT = `your village's wall is built and taken down with the "wall" step; a wall of the "build" step stands by itself and is no part of it`;

/** The kinds of list entry, as the written step names them: each takes its own fields. */
type EntryKind = "a gate" | "a stretch" | "an old stretch";

/** One list entry: what is said of it, and the step that does it (absent while the step would be refused). */
type Entry = { readonly kind: EntryKind; readonly words: string; readonly step?: WallStep };

/**
 * One entry of a part to build: the id in quotes, apart its length and what it takes, then who is building it. A part
 * another bot holds has no step, and neither has a stretch that waits for a gate.
 */
function entryOf(run: WallRun, gate: boolean, host: WallListHost, waits = false): Entry {
  const kind = gate ? "a gate" : "a stretch";
  const words = `"${run.id}" (${lengthOf(run)} long, ${takesOf(run, gate, host.carries)})`;
  const holder = host.holderOf(run);
  if (holder !== undefined) return { kind, words: `${words}, ${holder} is building it` };
  return waits ? { kind, words } : { kind, words, step: wallStepOf(run, gate, host.carries) };
}

/**
 * The entries as said, the step written whole (the exact JSON to send) after the first of each kind that has one. Once per
 * kind: a step on every entry does not fit the work budget (plan 2026-12-23-collab-s5-walls Task 18c).
 */
function written(entries: readonly Entry[]): string[] {
  const told = new Set<EntryKind>();
  return entries.map(({ kind, words, step }) => {
    if (step === undefined || told.has(kind)) return words;
    told.add(kind);
    return `${words}, step for ${kind}: ${JSON.stringify(step)}`;
  });
}

/** What the list says of a member's taste for building: nothing unless it loves or dislikes it. */
function tasteOf(name: string, host: WallListHost): string[] {
  const feeling = host.feelingOf(name);
  if (feeling === "loves") return [`${name} loves building`];
  return feeling === "dislikes" || feeling === "hates" ? [`${name} dislikes building`] : [];
}

/** An old stretch as the claim lookup and the distance take a run: its id and its two ends. */
const endsOf = (old: OldStretch): Pick<WallRun, "id" | "from" | "to"> => ({ id: old.id, from: old.columns[0]!, to: old.columns[old.columns.length - 1]! });

/** One old entry: the id in quotes and its length, then who holds it (short words: the longest list stays within the work budget). */
function oldEntryOf(old: OldStretch, host: WallListHost): Entry {
  const kind = "an old stretch";
  const words = `"${old.id}" (${old.columns.length} long)`;
  const holder = host.holderOf(endsOf(old));
  return holder === undefined ? { kind, words, step: { skill: "wall", stretch: old.id, take_down: true } } : { kind, words: `${words}, ${holder} is on it` };
}

/** Runs, or old stretches as runs, nearest first. */
const byDistance = <T extends Pick<WallRun, "from" | "to">>(runs: readonly T[], at: WallListHost["at"]): T[] => [...runs].sort((a, b) => distanceOf(a, at) - distanceOf(b, at));

const oldByDistance = (old: readonly OldStretch[], at: WallListHost["at"]): OldStretch[] =>
  byDistance(old.map((stretch) => ({ ...endsOf(stretch), stretch })), at).map(({ stretch }) => stretch);

/** Why an answer names no next part: others hold what is open, some of the wall was not read, or nothing is open. */
function noNextPart(wall: WallFacts, open: readonly WallRun[], host: WallListHost, gateMissing: boolean, not: string | undefined): string {
  if (open.some((run) => run.id !== not && host.holderOf(run) !== undefined)) {
    // A part set aside is being built by nobody: the sentence speaks of the others.
    const gates = not === undefined ? "missing gate" : "other missing gate";
    return `every ${gateMissing ? gates : "other open part of the wall"} is being built by another member: do something else`;
  }
  if (!wall.complete || wall.runs.some((run) => run.state === "unread")) return "part of the wall could not be read yet: do something else, or go closer to it";
  return "nothing else of the wall is open to you";
}

/**
 * The open parts of the line, nearest first (gates alone while one is missing); `trapped`: the one no other bot holds is the
 * last open stretch of a wall no gate leads out of; `run`: the nearest the step would take, `not` set aside.
 */
function openParts(wall: WallFacts, host: WallListHost, not: string | undefined) {
  const { gates, stretches, partlyStanding, old, gateMissing } = workOf(wall);
  const open = byDistance(gateMissing ? gates : [...stretches, ...partlyStanding], host.at);
  const free = open.filter((run) => host.holderOf(run) === undefined);
  const trapped = !gateMissing && free.length === 1 && !wall.gates.some((gate) => gate.leadsOut);
  const run = trapped ? undefined : free.find((candidate) => candidate.id !== not);
  return { old, open, run, trapped, gateMissing };
}

/** The gate or stretch {@link nextWallPart} would name, for the step to read it again first; undefined when it names none. */
export const nextOpenRun = (wall: WallFacts, host: WallListHost, not?: string): WallRun | undefined => openParts(wall, host, not).run;

/**
 * The nearest part the `wall` step would take from this bot now, with its step, as the list writes it: a gate or stretch,
 * else an old stretch that is due. With none, why. Undefined when the wall is closed and nothing is due: the answer has
 * said so. `not`: a part the answer has just set aside.
 */
export function nextWallPart(wall: WallFacts, host: WallListHost, not?: string): string | undefined {
  const { old, open, run, trapped, gateMissing } = openParts(wall, host, not);
  if (run !== undefined) return `nearest open part: ${written([entryOf(run, gateMissing, host)])[0]}`;
  const stretch = oldByDistance(old, host.at).find((candidate) => candidate.id !== not && host.holderOf(endsOf(candidate)) === undefined);
  if (stretch !== undefined) return `nearest open part: ${written([oldEntryOf(stretch, host)])[0]}`;
  if (wall.closed) return undefined;
  return trapped ? "nothing else of the wall is open to you" : noNextPart(wall, open, host, gateMissing, not);
}

/**
 * The work prompt's stretch list: which step builds this wall; the gates first, then the stretches to build and the partly
 * standing ones, then the old stretches to take down, each nearest first; at most four, the rest `; ..`; then each other
 * member who loves or dislikes building, once. Undefined when the bot is no member or has no wall skill, the wall is not
 * read, or there is nothing to build or take down.
 */
export function wallStretchList(facts: WallHintFacts | undefined, host: WallListHost): string | undefined {
  const work = memberWork(facts);
  if (work === undefined) return undefined;
  const { gates, stretches, partlyStanding, old, gateMissing } = work;
  const built = [
    ...byDistance(gates, host.at).map((run) => entryOf(run, true, host)),
    ...byDistance([...stretches, ...partlyStanding], host.at).map((run) => entryOf(run, false, host, gateMissing)),
  ];
  const oldEntries = oldByDistance(old, host.at).map((stretch) => oldEntryOf(stretch, host));
  const ordered = [...built, ...oldEntries];
  if (ordered.length === 0) return undefined;
  const shown = written(ordered.slice(0, LIST_SHOWN));
  // The old ones' count heads the first old entry shown.
  if (shown.length > built.length) shown[built.length] = `${oldCount(old)}: ${shown[built.length]}`;
  const more = ordered.length > LIST_SHOWN ? [".."] : [];
  return [WALL_STEP_FACT, ...shown, ...more, ...host.members.flatMap((name) => tasteOf(name, host))].join("; ");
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

/** What the bot carries for the wall; undefined when the block kinds cannot be read, so the list says nothing of it. */
export async function readCarried(inventory: Stacks, kindsOf: WallExtraInput["kindsOf"]): Promise<WallCarried | undefined> {
  const kinds = await kindsOf(inventory.map((stack) => stack.name)).catch(() => null);
  return kinds === null ? undefined : carriedForWall(inventory, kinds);
}

/** What {@link wallExtra} is made from. */
type WallExtraInput = {
  readonly memory: WallHintFacts;
  readonly board: Pick<VillageBoard, "heldColumns" | "cardOf"> | undefined;
  readonly self: string;
  readonly areas: readonly ProtectedArea[];
  readonly at: WallListHost["at"];
  readonly dimension: string;
  readonly inventory: Stacks;
  readonly kindsOf: (names: readonly string[]) => Promise<ReadonlyMap<string, BlockKind | null>>;
};

/**
 * The work prompt's wall part for a bot (`agent.ts` spreads it into the work input): `{ wall }` when the bot has a stretch
 * list, `wallTakeDown` with it while an old stretch is due (the usage line's second form), `{}` otherwise, so no village
 * leaves the prompt as it was. The board supplies the holders and the members' tastes, the rows (`areas`) the members.
 */
export async function wallExtra(input: WallExtraInput): Promise<{ readonly wall?: string; readonly wallTakeDown?: true }> {
  const { memory, board, self, areas, at, dimension } = input;
  const work = memberWork(memory);
  if (work === undefined) return {};
  const toBuild = work.gates.length + work.stretches.length + work.partlyStanding.length;
  // Old stretches alone take no block: nothing to look up.
  const carries = toBuild === 0 ? undefined : await readCarried(input.inventory, input.kindsOf);
  const wall = wallStretchList(memory, {
    ...wallListHost({
      at, self, claims: board?.heldColumns(dimension) ?? [], members: villageMembers(areas, self),
      tastesOf: (name) => board?.cardOf(self, name)?.tastes,
    }),
    ...(carries !== undefined && { carries }),
  });
  if (wall === undefined) return {};
  return work.old.length === 0 ? { wall } : { wall, wallTakeDown: true };
}
