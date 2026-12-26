// The situation event of the work tier's user message as a part with shrink levels (spec D5): split out of prompt-parts.ts.
import { SHELTER_OPTION_LABEL } from "./agent/situation-options.ts";
import type { Objective, WorkInput } from "./mind.ts";
import { cut, type PromptPart } from "./prompt-budget.ts";

/** The objective as a situation event shows it: JSON text of at most 120 characters (spec D5). */
function eventObjectiveText(objective: Objective): string {
  return JSON.stringify(cut(objective.text, 120));
}

/** The event's first line: the cause, then what runs now (deciding) or what is set aside (a later call), when there is one. */
function eventLine(situation: NonNullable<WorkInput["situation"]>): string {
  const { info, objective, running, deciding, chosen } = situation;
  let clause = "";
  if (deciding && running !== null) clause = ` Running now: ${running}${objective === null ? "" : ` for ${eventObjectiveText(objective)}`}.`;
  if (!deciding && objective !== null) clause = ` Set aside: ${eventObjectiveText(objective)}.`;
  if (chosen !== undefined) clause += ` Chosen just before, not started yet: ${chosen}. Another step replaces it; carry on lets it run.`;
  return `- Event: ${info.cause}.${clause}`;
}

/** The options as the model answers them: `label: form` each; the stop sentence only while a running step can be stopped. */
function eventOptionsLine(situation: NonNullable<WorkInput["situation"]>): string {
  const forms = situation.view.options.map((option) => `${option.label}: ${option.form}`).join("; ");
  const stop = situation.deciding && situation.running !== null ? " Any other answer stops the running step at a safe place first." : "";
  const notListed = situation.view.noGround === undefined ? "" : ` Not listed: ${SHELTER_OPTION_LABEL}: ${situation.view.noGround}.`;
  const { refused } = situation;
  const askedAgain = refused === undefined ? "" : ` Your last answer ${refused.pick} was not offered: ${refused.reason}. Choose one of the options listed above.`;
  // A deciding hit may add one chat line (spec 2026-12-23-relation-score-range section 5); a later call of it cannot speak one.
  const say = situation.info.kind === "hit" && situation.deciding ? ` You may add "say": one short chat line, spoken now.` : "";
  return `- What you can do now (your choice): ${forms}.${notListed}${stop}${askedAgain}${say}`;
}

/**
 * The situation event of the work tier (spec D5): its cause and what runs or is set aside, its facts, its `Weigh` line
 * and the options as bare forms. Level 1 cuts the facts line to the view's kept facts, or drops it when it keeps none
 * (the shrink keeps the `Weigh` line and every form).
 */
export function situationEventPart(situation: NonNullable<WorkInput["situation"]>): PromptPart {
  const { view } = situation;
  const render = (level: number): string => {
    const facts = level === 0 ? view.facts : view.kept;
    const lines = [eventLine(situation)];
    if (facts.length > 0) lines.push(`- Facts: ${facts.join("; ")}`);
    lines.push(`- Weigh: ${view.weigh.join("; ")}`, eventOptionsLine(situation));
    return lines.join("\n");
  };
  const label = () => (view.kept.length > 0 ? "situation-event: facts cut to the kept ones" : "situation-event: facts line dropped");
  return { key: "situation-event", render, maxLevel: 1, label, before: "\n" };
}
