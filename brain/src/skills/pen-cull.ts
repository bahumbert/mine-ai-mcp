// pen-cull: the pen's cull, kills the grown animals of one kind beyond the number kept (plan 2026-12-14-animal-farm-pen; split out of pen.ts by plan 2026-12-19 l6-review-b-fixes Task 4).
import { z } from "zod";
import type { CensusAnswer } from "../agent/pen-census.ts";
import type { ActOutcome } from "../body.ts";
import type { KnownPen, PenCensus } from "../memory.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { fail, penInReach, penStep, penWords, regionOf, NO_PEN, type PenStep } from "./pen-note.ts";
import { fewerClause, gatesAfterVisit } from "./pen-visit.ts";
import { afterGoalClause, answered, partDoneDetail } from "./step-outcome.ts";

/** The most kills one hunt takes: the tool's own bound (`max_kills` 1-64, `src/actions/hunt-mob/contract.ts`); a surplus above it is a second cull. */
const CULL_MAX_KILLS = 64;

/** What a cull's hunt reports of itself (`HuntMobResult.hunt`): the kills it counted and the loose drops it picked up; anything else it said is not read. */
const huntAnswerSchema = z.object({
  hunt: z.object({
    kills: z.number().int().nonnegative().optional(),
    cull: z.object({ gains: z.array(z.object({ item: z.string(), count: z.number() })).optional(), end: z.string().nullable().optional() }).optional(),
  }).optional(),
});

/** The grown and the young of one kind in a census; a kind not in it has none of either. */
function herdOf(census: PenCensus, animal: string): { adults: number; young: number } {
  const kind = census.animals.find((entry) => entry.name === animal);
  return { adults: kind?.adults ?? 0, young: kind?.young ?? 0 };
}

/** The refusal a read of the pen that gave no census stands for: a pen not loaded says go to its gate, a failed read says it failed and names the error. */
function unreadText(answer: CensusAnswer, named: string): string {
  if (answer.kind === "no_pen") return NO_PEN;
  if (answer.kind === "failed") return `the animals of ${named} could not be read: ${answer.error}`;
  return `${named} is not in view now: go to its gate`;
}

/** What a cull stands on once its pen is found: the kind and the number to keep, the pen's own region, a census read at once and the reader for the one after the hunt. */
interface Cull {
  readonly animal: string;
  readonly keep: number;
  readonly pen: KnownPen;
  readonly regionId: number;
  readonly census: PenCensus;
  readonly read: () => Promise<CensusAnswer>;
}

/** The pen a cull is made in, or the refusal when the pen is not there, too far, has no region of its own or cannot be read; `keep` is asked after the pen, as `bring` asks its pen first. */
async function cullPlace(context: SkillContext, step: PenStep): Promise<Cull | SkillResult> {
  const kept = await penInReach(context);
  if ("status" in kept) return kept;
  if (step.animal === undefined) return fail('cull needs "animal": which kind to cull');
  if (step.keep === undefined) return fail(`cull needs "keep": how many grown ${step.animal} to leave`);
  const region = regionOf(await context.runtime.protectedRegions(), kept, context.self);
  if (region === undefined) return fail(`${penWords(kept)} has no protected region of its own: ${penStep(kept, "build")} mends it first`);
  const read = context.penCensus;
  if (read === undefined) return fail(`${penWords(kept)} cannot be read here`);
  const answer = await read();
  if (answer.kind !== "census") return fail(unreadText(answer, penWords(kept)));
  return { animal: step.animal, keep: step.keep, pen: kept, regionId: region.regionId, census: answer.census, read };
}

/** What stands in the pen after a hunt, in words: the grown and young of the kind, or that they could not be counted (never a count the read did not give). */
function leftText(after: CensusAnswer, animal: string): string {
  if (after.kind !== "census") return "the animals left could not be counted";
  const { adults, young } = herdOf(after.census, animal);
  return `${adults} grown and ${young} young left`;
}

/** What a cull's answer says of the gates and the pen after a stop that came once the hunt had answered: neither was read, the stop ended the step before the visit. */
const notChecked = (pen: Pick<KnownPen, "animal" | "size">): string => `the gates of ${penWords(pen)} were not checked: stopped; ${penStep(pen, "build")} checks and shuts them`;

/**
 * The answer of a cull's hunt: its kills (its own count, else the grown ones the census lost), its loose drops, and what is left; the hunt's error leads a failed
 * one, and a part-done one (`partial`: a counted gain, no more) is a done step part way, `part done: <error>` first. What came after the goal (`afterGoal`) follows the drops.
 * `visit` is the pen after the hunt: the clause of the visit's gates (`gatesAfterVisit`) and the census read after it, whose fall past the kills is named after the gates
 * (`fewerClause`); null when a stop came once the hunt had answered: nothing was read after it, and the answer says so.
 */
function cullAnswer(cull: Cull, hunt: ActOutcome, visit: { readonly after: CensusAnswer; readonly gates: string } | null): SkillResult {
  const report = huntAnswerSchema.safeParse(hunt.result ?? {});
  const kills = report.data?.hunt?.kills ?? (visit?.after.kind === "census" ? Math.max(0, herdOf(cull.census, cull.animal).adults - herdOf(visit.after.census, cull.animal).adults) : null);
  const left = visit === null ? "the animals left were not counted" : leftText(visit.after, cull.animal);
  const visited = visit === null ? `; ${notChecked(cull.pen)}` :`; ${visit.gates}${fewerClause(cull.census, visit.after, kills === null ? null : { animal: cull.animal, count: kills }, penWords(cull.pen))}`;
  if (hunt.status !== "succeeded" && hunt.status !== "partial") return fail(`${hunt.error ?? `collect_mob_drop ${hunt.status}`}; ${kills === null ? "" : `${kills} killed; `}${left}${visited}`);
  const gains = report.data?.hunt?.cull?.gains ?? [];
  // The hunt ends done with its kills when the inventory fills (`cull.end` `inventory_full`): the grown ones above the keep are still there, and why.
  const full = report.data?.hunt?.cull?.end === "inventory_full" ? "; your inventory is full, which ended the hunt: make room, then cull again" : "";
  const got = gains.length === 0 ? "nothing" : gains.map((gain) => `${gain.count} ${gain.item}`).join(", ");
  const culled = `culled ${kills === null ? "" : `${kills} `}${cull.animal}, got ${got}${full}${afterGoalClause(hunt.result)}; ${left}${visited}`;
  return hunt.status === "partial"
    ? { status: "done", partly: true, detail: `${partDoneDetail(hunt.error ?? "collect_mob_drop partial")}; ${culled}` }
    : { status: "done", detail: culled };
}

/**
 * Kills the grown animals of one kind in the pen beyond `keep`, the model's number: a census read at once says how many
 * stand grown, then one hunt of that kind in the pen's own region (`max_kills` the surplus, at most 64, `keep_adults` the
 * floor the runtime counts again before each attack; young are never quarry). The hunt walks into the pen, so the step ends as a
 * visit does (plan 2026-12-19 l6-review-b-fixes Task 2, review s2 B1): the gates are read and shut from outside, then the pen is
 * counted again, and the answer says the gates and the animals gone past the kills.
 */
export async function cullPen(context: SkillContext, step: PenStep): Promise<SkillResult> {
  const cull = await cullPlace(context, step);
  if ("status" in cull) return cull;
  if (context.signal.aborted) return { status: "stopped" };
  const grown = herdOf(cull.census, cull.animal).adults;
  if (grown - cull.keep <= 0) return { status: "done", detail: `you have ${grown} grown ${cull.animal} in ${penWords(cull.pen)}; keep ${cull.keep} leaves none to cull` };
  context.progress?.(`culling my ${cull.animal} in ${penWords(cull.pen, { whose: "my" })} down to ${cull.keep}`);
  const input = { mob_name: cull.animal, region_id: cull.regionId, max_kills: Math.min(grown - cull.keep, CULL_MAX_KILLS), keep_adults: cull.keep };
  const hunt = await context.body.act("collect_mob_drop", input, `Cull my grown ${cull.animal} in my pen down to ${cull.keep}.`, { signal: context.signal });
  // A stop after the hunt answered (a kill count, or a part of it) is read after the answer: the kills stand, and the gates and the pen are not visited (`answered`).
  if (context.signal.aborted) return answered(hunt) ? cullAnswer(cull, hunt, null) : { status: "stopped" };
  const gates = await gatesAfterVisit(context, cull.pen);
  if ("stopped" in gates) return { status: "stopped" };
  return cullAnswer(cull, hunt, { after: await cull.read(), gates: gates.clause });
}
