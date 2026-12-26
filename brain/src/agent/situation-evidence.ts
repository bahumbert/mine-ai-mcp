// The evidence a situation event keeps for its journal lines: its event id, and a night's caution draw (split out of situation-host.ts).
import { randomUUID } from "node:crypto";
import { CAUTION_CURVE_VERSION, NIGHT_FACTOR, OVERWORLD_CAVE_DANGER, nightCautionChance } from "../../../src/world/risk-score.ts";
import type { SituationLogEvent } from "../brain-log.ts";
import type { Persona } from "../persona.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { SituationCaution, SituationView } from "./situation-options.ts";
import type { SituationInfo } from "./situations.ts";

/** The extra fields a situation journal line takes from its event's evidence and menu. */
export type JournalEvidence = Pick<SituationLogEvent, "eventId" | "caution" | "offeredForms" | "home" | "noGround" | "options" | "hidden">;

/** Each event's id and night caution draw, keyed by its info object; the host copies it to a refreshed bedtime info. */
export const evidence = new WeakMap<SituationInfo, { readonly eventId: string; readonly caution?: SituationCaution }>();

/** The event owns one draw, including skipped events; fresh menu facts never reroll it. */
export function eventEvidence(persona: Persona, deathId: string | null, random: () => number, info: SituationInfo, snapshot: BotSnapshot) {
  const stored = evidence.get(info);
  if (stored !== undefined) return stored;
  const eventId = `risk-curve/v1/${persona.id}/${deathId ?? "startup"}/${info.kind}/${info.raisedAt}/${randomUUID()}`;
  const boldness = persona.boldness;
  const exposure = snapshot.combat?.exposure ?? null;
  const chance = nightCautionChance(boldness, exposure ?? 1);
  const draw = info.kind === "night" ? random() : null;
  const entry = { eventId, ...(draw === null ? {} : { caution: Object.freeze({ curveVersion: CAUTION_CURVE_VERSION, danger: OVERWORLD_CAVE_DANGER, factor: NIGHT_FACTOR, chance, draw, playSafe: draw < chance, boldness, exposure }) }) };
  evidence.set(info, entry);
  return entry;
}

/** Journal exact menu forms beside evidence without adding another opportunity on later calls. */
export function journalEvidence(info: SituationInfo, view: SituationView): JournalEvidence {
  const asked = view.noGround === undefined ? {} : { noGround: view.noGround, options: view.options.map(({ label }) => label), hidden: view.hidden };
  return { ...evidence.get(info), offeredForms: view.options.map(({ form }) => form), home: view.home, ...asked };
}
