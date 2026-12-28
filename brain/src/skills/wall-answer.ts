// The words a `wall` step answers with (collaboration S5, spec D6 and D9): whether the wall is closed now, what to send
// next, the same step again, why a column is a gap and where the old wall stays standing.
import type { BotSnapshot } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { columnKey, innerRuns } from "../village/wall-line.ts";
import { type LeftColumn, leftColumns, oldIdOf, type OldKept } from "../village/wall-old.ts";
import { rereadUnits } from "../village/wall-read.ts";
import type { WallFacts } from "../village/wall-runs.ts";
import type { WallSite } from "../village/wall-site.ts";
import type { GapWhy } from "../village/wall-survey.ts";
import type { PartJob } from "./wall-job.ts";

/** Why nothing was sent to a part; `elsewhere`: the same step would be refused again, so the answer names another. */
export interface Refused {
  readonly detail: string;
  readonly elsewhere?: true;
}

export const PICK_ANOTHER = "pick another stretch or gate, or do something else";
export const couldNotRead = (id: string): string => `could not read ${id}: go closer to it, then send wall again`;

export const failed = (detail: string): SkillResult => ({ status: "failed", detail });

/** What an answer says of a gap, by the survey's reason; `occupied` names its block too. */
export const GAP_WORDS: Readonly<Record<GapWhy, string>> = {
  taken: "in another's claim", steep: "too steep", roofed: "under a roof", house: "part of a house", water: "under deep water", lava: "holding lava", occupied: "occupied",
};

/** The most ids or columns an answer lists: a village line has dozens of them. */
export const SHOWN_IDS = 8;

const leftWords = (left: LeftColumn): string => `${columnKey(left)} (${left.why === "under" ? `under ${left.block}` : GAP_WORDS[left.why]})`;

/**
 * Where the bot's old wall stays standing on purpose, and why: of the run `id` names, or of every run; undefined when no
 * column is left. `site`: with the note as it is now.
 */
export function staysClause(site: WallSite, kept: OldKept, id?: string): string | undefined {
  const runs = innerRuns(site.land, site.line).filter((run) => id === undefined || oldIdOf(run) === id);
  const left = leftColumns(site, kept, runs);
  if (left.length === 0) return undefined;
  const more = left.length - SHOWN_IDS;
  return `your old wall stays at ${left.slice(0, SHOWN_IDS).map(leftWords).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

/** The gates and stretches not read standing, by the note's runs (the old inner runs are no part of the line). */
const openRuns = (facts: WallFacts): Set<string> => new Set(facts.runs.filter((run) => run.state !== "old" && run.state !== "standing").map((run) => run.id));

/**
 * Every gate and stretch reads standing now. The ones kept as open are read first, one at a time (the step's own first),
 * so an open wall costs two reads; a missing gate is read with the other gates, its run id naming a side its unit's has not.
 */
async function wallClosed({ context, read, site, memo, part }: PartJob): Promise<boolean> {
  const reread = (wants: (id: string, inner: boolean) => boolean) => rereadUnits(read, site, memo, wants, context.signal);
  const open = [...openRuns((await reread(() => false)).facts)].sort((a, b) => Number(b === part.id) - Number(a === part.id));
  for (const id of open) {
    const wants = id.startsWith("gate ") ? (other: string) => other.startsWith("gate ") : (other: string) => other === id;
    if (openRuns((await reread(wants)).facts).has(id)) return false;
  }
  const all = await reread((_id, inner) => !inner);
  return all.facts.complete && all.missed.size === 0 && openRuns(all.facts).size === 0;
}

/** The hostile kinds whose nearest mob stands inside the wall: the status gives one place a kind, so at least so many. */
function hostileInside(site: WallSite, mobs: BotSnapshot["mobs"]): number {
  const line = new Set(site.line.map(columnKey));
  return mobs.filter(({ hostile, position }) => {
    if (!hostile || position === undefined) return false;
    const [x, y, z] = [Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)];
    return !line.has(columnKey({ x, z })) && site.land.some(({ min, max }) => x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z);
  }).length;
}

/** That the wall is closed, and the hostile mobs inside it, when both are so now; else nothing. */
export async function closedClause(job: PartJob): Promise<string> {
  if (!(await wallClosed(job))) return "";
  const inside = hostileInside(job.site, (await job.context.runtime.status()).mobs);
  const mobs = inside === 0 ? "" : `; at least ${inside} hostile mob${inside === 1 ? " is" : "s are"} inside it`;
  return `; the wall is closed${mobs}`;
}

/** The answer with what to send next, when the wall has something to say. */
export async function thenNext(job: PartJob, detail: string, not?: string): Promise<string> {
  const next = await job.next(not);
  return next === undefined ? detail : `${detail}; ${next}`;
}

/** This part set aside for good, and another named. */
export const elsewhere = (job: PartJob, detail: string): Promise<string> => thenNext(job, detail, job.part.id);

/** The step that goes on with this part, written whole. */
export function sameStep({ part, material }: PartJob): string {
  const does = part.takeDown !== undefined ? { take_down: true } : part.gate ? { gate: material } : { block: material };
  return `send ${JSON.stringify({ skill: "wall", stretch: part.id, ...does })} to go on`;
}

export const refusedPart = async (job: PartJob, refusal: Refused): Promise<SkillResult> => failed(refusal.elsewhere === true ? await elsewhere(job, refusal.detail) : refusal.detail);
