// Strict inputs and physical response boundaries for P4-26.
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ActionRunnerStatus } from "../../../src/session/action-runner.ts";
import type { FootingRecoverySnapshot } from "../../../src/survival/responses/footing.ts";
export interface TraceSample { readonly ordinal: number; readonly worldAge: number; readonly monotonicMs: number;
  readonly requestId: number | null; readonly session: ActionRunnerStatus; readonly footing: FootingRecoverySnapshot | null;
  readonly phase: "center" | "shaft_dig" | null }
export interface TraceEvent { readonly ordinal: number; readonly sample: TraceSample }
declare global { interface P426TraceSample extends TraceSample {} var __p426Trace: ((sample: P426TraceSample) => void) | undefined; var __p426Phase: P426TraceSample["phase"] | undefined; }
/** Every position is transformed exactly once, at the YAML boundary. */
export function trialParams(frame: ArenaFrame) {
  return z.strictObject({ mode: z.enum(["knock", "hold", "arm", "second_flight"]),
    hide_policy: z.enum(["when_exposed", "never", "when_recovery_possible"]),
    mobs: z.array(z.strictObject({ type: z.enum(["zombie", "skeleton"]), at: arenaPoint(frame) })).min(1),
    observe_ticks: z.number().int().positive().default(600), target: arenaPoint(frame), next_target: arenaPoint(frame),
    successor_ticks: z.number().int().positive(), foreground_ticks: z.number().int().positive().default(1100),
    evade_timeout_ms: z.number().positive().optional(), recovery_timeout_ms: z.number().positive().optional(),
    remove_threat_ticks: z.number().int().positive().optional(), drain_food: z.number().int().min(1).max(4).optional() })
    .refine(p => p.target.some((value, i) => value !== p.next_target[i]), "successor target must be distinct");
}
export type TrialParams = z.output<ReturnType<typeof trialParams>>;
type TrialVerdict = { status: "succeeded" | "failed"; proof: string; cause?: string };
/** A scene that exists to prove its path never passes without that proof; the proof is kept for the counts. */
function unproven(mode: TrialParams["mode"], proof: string, cause = `the ${mode} scene's proof is ${proof}`): TrialVerdict {
  return { status: "failed", proof, cause };
}
/** Report the trial outcome: an arm only records its window, every other declared mode passes on a green proof alone. */
export function trialStatus(mode: TrialParams["mode"], proof: string, horizon: { died: boolean }, lateDeath: boolean,
  successor: { arrived: boolean; observationError: string | null; late?: boolean } | null): TrialVerdict {
  if (mode === "arm") return { status: "succeeded", proof };
  if (horizon.died || lateDeath) return { status: "failed", proof: "red", cause: "died" };
  if (proof === "red") return { status: "failed", proof: "red" };
  if (proof !== "green") return unproven(mode, proof);
  if (successor?.arrived) return { status: "succeeded", proof: "green" };
  if (successor?.observationError) return unproven(mode, "not_counted", successor.observationError);
  return { status: "failed", proof: "red", cause: `next action did not arrive: ${JSON.stringify(successor)}` };
}
export interface TrialEvent { readonly ordinal: number; readonly worldAge: number; readonly receipt: SurvivalReceipt; readonly position?: { readonly x: number; readonly y: number; readonly z: number } }
/** Admission failures and physical completions have different evidence envelopes. */
export function trialOutcome(receipt: SurvivalReceipt): Record<string, unknown> {
  const evidence = objectOf(receipt.evidence);
  return evidence.outcome ? objectOf(evidence.outcome) : { response: evidence.response, outcome: evidence.kind, error: evidence.why };
}
/** Unknown data is missing evidence, never a fabricated successful response. */
export function objectOf(value: unknown): Record<string, unknown> { return z.record(z.string(), z.unknown()).catch({}).parse(value); }
/** Evade's existing 300-tick bound includes its final tick. */
export function responseEnded(o: Record<string, unknown>): boolean {
  return o.response === "hide" ? ["hidden", "capability_limit"].includes(String(o.outcome))
    : o.response === "evade" && ["safe_separation", "capability_limit"].includes(String(o.outcome)) &&
      typeof o.elapsedTicks === "number" && Number.isFinite(o.elapsedTicks) && o.elapsedTicks >= 0 && o.elapsedTicks <= 300;
}
/** Adjacent claim/terminal receipts must share a non-null request and response. */
function paired(claim: TrialEvent | undefined, end: TrialEvent | undefined): end is TrialEvent {
  return !!claim && !!end && claim.receipt.kind === "claim" && end.receipt.kind === "outcome" && claim.ordinal < end.ordinal &&
    claim.receipt.status.request?.requestId != null && claim.receipt.status.request.requestId === end.receipt.status.request?.requestId &&
    objectOf(claim.receipt.evidence).response === trialOutcome(end.receipt).response;
}
/** Qualification consumes ordered trace intervals, not collection success. */
export function qualifyKnock(events: readonly TrialEvent[], trace: readonly TraceEvent[], response: string): string {
  const claims = events.filter(e => e.receipt.source === "hostile_reflex" && e.receipt.kind === "claim");
  const claim = claims.find(e => objectOf(e.receipt.evidence).response === response);
  if (!claim) return "not_counted";
  const next = claims.find(e => e.ordinal > claim.ordinal)?.ordinal ?? Infinity;
  const end = events.find(e => e.ordinal > claim.ordinal && e.ordinal < next && e.receipt.source === "hostile_reflex" && e.receipt.kind === "outcome");
  const request = claim.receipt.status.request?.requestId;
  if (!paired(claim, end)) return "not_counted";
  const samples = trace.filter(e => e.ordinal > claim.ordinal && e.ordinal < end.ordinal && e.sample.requestId === request &&
    e.sample.session.owner === "takeover" && e.sample.session.activeAction?.action === "hostile_reflex").map(e => e.sample);
  if (new Set(samples.map(s => s.session.activeAction?.startedAt)).size !== 1) return "not_counted";
  if (!samples.some(s => s.footing?.phase === "pending" && (response !== "hide" || s.phase === "center" || s.phase === "shaft_dig"))) return "not_exercised";
  const outcome = trialOutcome(end.receipt);
  return responseEnded(outcome) && Number(outcome.knocks ?? 0) >= 1 ? "green" : "red";
}
/** The terminal decision must belong to the first admission, even when cleanup collected it after the horizon. */
export function qualifyArm(events: readonly TrialEvent[], combat: unknown): string {
  const claim = events.find(e => e.receipt.source === "hostile_reflex" && e.receipt.kind === "claim");
  const end = claim && events.find(e => e.ordinal > claim.ordinal && e.receipt.source === "hostile_reflex" && e.receipt.kind === "outcome");
  if (claim && end && events.some(e => e.ordinal > claim.ordinal && e.ordinal < end.ordinal && e.receipt.source === "hostile_reflex" && e.receipt.kind === "claim")) return "not_counted";
  if (!paired(claim, end)) return "not_counted";
  const inputs = objectOf(objectOf(objectOf(objectOf(end!.receipt.evidence).decision).selection).inputs);
  return inputs.recoveryAvailable === false && isDeepStrictEqual(inputs.policy, combat) ? "counted" : "not_counted";
}
/** A later fight is contact defence only after two distinct, consecutive evade endpoints. */
export function qualifySecondFlight(events: readonly TrialEvent[]): string {
  const rows = events.filter(e => e.receipt.source === "hostile_reflex" && ["claim", "outcome"].includes(e.receipt.kind));
  if (rows.length !== 6 || ![0, 2, 4].every(i => paired(rows[i], rows[i + 1]) && rows[i]!.receipt.status.request!.requestId === rows[0]!.receipt.status.request!.requestId && (!i || rows[i - 1]!.ordinal < rows[i]!.ordinal))) return "red";
  const [a, b, fight] = [1, 3, 5].map(i => trialOutcome(rows[i]!.receipt));
  const second = objectOf(objectOf(objectOf(rows[3]!.receipt.evidence).decision).selection);
  const defence = objectOf(objectOf(objectOf(rows[5]!.receipt.evidence).decision).selection);
  const answered = objectOf(defence.inputs).answered;
  return a!.response === "evade" && b!.response === "evade" && fight!.response === "fight" &&
    objectOf(second.decision).kind === "evade" && objectOf(second.decision).reason === "second_flight" &&
    rows[4]!.position && isDeepStrictEqual({ ...rows[4]!.position }, b!.finalPosition) && a!.finalPosition && b!.startPosition && b!.finalPosition &&
    isDeepStrictEqual(a!.finalPosition, b!.startPosition) && !isDeepStrictEqual(a!.finalPosition, b!.finalPosition) &&
    objectOf(defence.decision).kind === "fight" && Array.isArray(answered) && answered.includes("evade_second") ? "green" : "red";
}
/** A closed, continuously observed hold ends on its own terminal tick, never on successor time. */
export function qualifyHold(events: readonly TrialEvent[], p: TrialParams, hold: { began: number | undefined;
  removedAt: number | undefined; broken: boolean; readings: { tick: number; closed: boolean; near: boolean }[] } | undefined): string {
  const rows = events.filter(e => e.receipt.source === "hostile_reflex" && ["claim", "outcome"].includes(e.receipt.kind));
  const end = rows[1];
  if (rows.length !== 2 || !paired(rows[0], end)) return "red";
  return hold?.began !== undefined && !hold.broken && hold.readings.length > 0 &&
    hold.readings.every(r => r.closed && (r.near || r.tick >= (hold.removedAt ?? Infinity))) &&
    objectOf(trialOutcome(end!.receipt).hide).kind === "held" && end!.worldAge - hold.began >= (p.remove_threat_ticks ?? p.recovery_timeout_ms! / 50) &&
    (!p.remove_threat_ticks || (hold.removedAt !== undefined && hold.removedAt - hold.began >= p.remove_threat_ticks && end!.worldAge >= hold.removedAt &&
      !end!.receipt.status.answered.some(a => a.capability === "combat.protective_hold"))) &&
    objectOf(objectOf(trialOutcome(end!.receipt).hide).recovery).stop === (p.remove_threat_ticks ? "unavailable" : "exhausted") ? "green" : "red";
}
