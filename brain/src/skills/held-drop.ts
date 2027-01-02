// The drop below a held go_to walk (plan 2026-12-27-fix-stuck-bots Task 5): what the failed step is told, the damage the
// same go_to sends to take it, and when what was told is kept or spent (`FailedSteps`).
import { z } from "zod";
import { navigationEvidenceSchema } from "#src/actions/navigate/contract.js";
import { jumpWords } from "../../../src/navigation/index.ts";
import { HELD_STAY_BLOCKS, type FailedSteps, type WalkTo } from "../agent/failed-steps.ts";
import type { ActOutcome } from "../body.ts";
import { errorCode, type BotSnapshot } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { distanceBetween } from "./positions.ts";
import { bodyTaken } from "./step-outcome.ts";

const pointSchema = z.object({ x: z.number(), y: z.number(), z: z.number() });
/** The runtime's own kinds of risk. */
const riskKindSchema = navigationEvidenceSchema.shape.heldDrop.unwrap().shape.risk.unwrap().shape.kind;
/** A held walk's evidence (`navigationEvidenceSchema.heldDrop`, src/actions/navigate/contract.ts); loose, as the other evidence reads here. */
const heldSchema = z.object({
  navigation: z.object({
    heldDrop: z.object({
      blocks: z.number(),
      damage: z.number(),
      health: z.number(),
      criticalHealth: z.number(),
      takeable: z.boolean(),
      carried: z.string(),
      at: pointSchema,
      // A move over a fall or beside lava that is the only way on (navigationEvidenceSchema.heldDrop.risk): `held` when the
      // walk could not leave where it stood, `stepDown` for one that is no jump, `orLava` for a fall whose miss can end in
      // lava, `goFirst` for one past one search.
      risk: z.object({ kind: riskKindSchema, landing: pointSchema, held: z.literal(true).optional(), stepDown: z.number().optional(), orLava: z.literal(true).optional(), goFirst: z.literal(true).optional() }).optional(),
      // The drop tried led nowhere: the landing of the jump left, to walk to first.
      goByLanding: pointSchema.optional(),
    }),
    end: pointSchema,
    endDimension: z.string(),
  }),
});
const tookSchema = z.object({ navigation: z.object({ hurtingDrops: z.array(z.object({ blocks: z.number(), damage: z.number() })) }) });
const riskTakenSchema = z.object({ navigation: z.object({ tookRisk: z.literal(true) }) });

type HeldDrop = z.output<typeof heldSchema>["navigation"]["heldDrop"];

/** The drop memory of the failed steps. */
export type DropMemory = Pick<FailedSteps, "holdDrop" | "takeDrop" | "keepDrop" | "spendDrop" | "countNewLandingAlone">;

/** The lead of a walk that could not leave where it stood. */
const HELD_HERE = "You are held here: ";
/** The two openings of a jump or step of a walk that is not held, as the runtime words them. */
const ONLY_WAY = "The only way on is ";
const ONLY_FOUND_WAY = "The only way found goes over ";

/** The error code of a failed step's detail, read after the lead a held go_to puts before it. */
export const stepErrorCode = (detail: string): string | null =>
  errorCode([HELD_HERE, ONLY_WAY, ONLY_FOUND_WAY].some((opening) => detail.startsWith(opening)) ? detail.slice(detail.indexOf("[")) : detail);

/** The lead of a jump or step that is the only way on: what it is, what a miss costs, and the next step. */
function riskLead(risk: NonNullable<HeldDrop["risk"]>, blocks: number, numbers: string, untaken: boolean, carried: string): string {
  const jump = `a ${jumpWords(risk.kind, blocks, risk)} (${numbers})`;
  const opening = (words: string) => (risk.held ? `${HELD_HERE}${words.charAt(0).toLowerCase()}${words.slice(1)}` : words);
  if (risk.goFirst) {
    const { x, y, z } = risk.landing;
    return `${opening(ONLY_FOUND_WAY)}${jump}. go_to ${x} ${y} ${z} first: the jump is asked about there, and the same go_to again takes it. ${carried} `;
  }
  if (untaken) return `${risk.held ? `${HELD_HERE}${jump},` : `${ONLY_WAY}${jump}, and it`} could not be taken this time. ${carried} `;
  return `${opening(ONLY_WAY)}${jump}. Send this same go_to again to take it. ${carried} `;
}

/** The words put before a held step's detail: the drop, whether the same go_to takes it, and the block carried to build with. */
export function heldDropLead({ blocks, damage, health, criticalHealth, takeable, carried, risk }: Omit<HeldDrop, "at">, untaken: boolean): string {
  const size = `a drop of ${blocks} blocks, about ${damage} health`;
  // One decimal, as view-status.ts rounds the health it shows.
  const have = `you have ${Math.round(health * 10) / 10}`;
  if (!takeable) {
    const reason = damage >= health ? `fatal: ${have}` : `your danger line is ${criticalHealth} and ${have}`;
    return `${HELD_HERE}the only way down is ${size} (${reason}); it will not be taken. ${carried} `;
  }
  if (risk !== undefined) return riskLead(risk, blocks, `about ${damage} health if missed, ${have}`, untaken, carried);
  if (untaken) return `${HELD_HERE}${size} (${have}), could not be taken this time. ${carried} `;
  return `${HELD_HERE}the only way down is ${size} (${have}). Send this same go_to again to take it. ${carried} `;
}

/** One go_to call's drop. */
export interface DropCall {
  /** The field the next walk sends: the told damage, until one walk of the call answers with a drop taken. */
  input(): { readonly accept_fall_damage?: number };
  /** A walk answered: the drops it took. */
  saw(outcome: ActOutcome): void;
  /** The step's result after its last walk `last`: the record kept or spent, a drop held now told and kept, a drop taken named. */
  close(last: ActOutcome, result: SkillResult): SkillResult;
}

/** A go_to step that may take a held drop: its key, and the place it was sent to (as the model sent it). */
export interface DropStep { readonly key: string; readonly to: WalkTo }

/** The drop call of the go_to `step`, begun at `start` for `requester`. */
export function openDropCall(memory: DropMemory, step: DropStep, start: BotSnapshot, requester: string | undefined): DropCall {
  const { key, to } = step;
  const sent = memory.takeDrop(key, to, { snapshot: start, requester });
  const taken: { blocks: number; damage: number }[] = [];
  // A walk that took a risk jump (`tookRisk`) spends the consent: the next walk of this step is a new drop, told afresh.
  let tookRisk = false;
  return {
    input: () => (sent === undefined || taken.length > 0 || tookRisk ? {} : { accept_fall_damage: sent }),
    saw: (outcome) => {
      const answer = tookSchema.safeParse(outcome.result);
      if (answer.success) taken.push(...answer.data.navigation.hurtingDrops);
      if (riskTakenSchema.safeParse(outcome.result).success) tookRisk = true;
    },
    close: (last, result) => {
      // Spent by the walk's answer, not by the send: a reflex that took the body before any drop leaves the leave open, but
      // not after a risk jump (the leave was spent by that jump).
      if (bodyTaken(last) && taken.length === 0 && !tookRisk) memory.keepDrop(key);
      else memory.spendDrop(key);
      if (result.status === "done") return sent === undefined ? result : { ...result, detail: `${result.detail}${taken.map(({ blocks, damage }) => `; dropped ${blocks} blocks, about ${damage} health`).join("")}` };
      if (result.status !== "failed") return result;
      const held = heldSchema.safeParse(last.result);
      // A drop named away from where the walk ended (a boat ride went on) is no longer the bot's.
      if (!held.success || distanceBetween(held.data.navigation.heldDrop.at, held.data.navigation.end) > HELD_STAY_BLOCKS) return result;
      const { heldDrop, end, endDimension } = held.data.navigation;
      // A number sent and no drop taken for it: the same drop again is not to be had by sending it once more. A walk that took
      // the jump on the way is a new drop (`tookRisk`), told afresh.
      const untaken = sent !== undefined && taken.length === 0 && heldDrop.damage <= sent && !tookRisk;
      // A jump past one search is not taken by this go_to with any number, and a drop that led nowhere is not the way: the
      // walk to the named landing is the model's own, and the same go_to sent after it may fail on the next jump.
      const walkFirst = heldDrop.risk?.goFirst ? heldDrop.risk.landing : heldDrop.goByLanding;
      if (walkFirst) memory.countNewLandingAlone(key, walkFirst);
      if (heldDrop.takeable && !untaken && !heldDrop.risk?.goFirst) {
        memory.holdDrop({ key, to, requester, dimension: endDimension, position: end, death: start.lastDeath?.observedAt ?? null, damage: heldDrop.damage, criticalHealth: heldDrop.criticalHealth, ...(heldDrop.risk !== undefined && { risk: true }) });
      }
      return { ...result, detail: `${heldDropLead(heldDrop, untaken)}${result.detail}` };
    },
  };
}
