// The night cause texts: what happens if nobody sleeps, how many sleepers end the night, and how long the last nights took.
// Pure text: the caller passes the minutes to day (`minutesToDay`) and the runtime's clock facts.

/** The runtime's night facts (`view_status` `clock`); each unset until the runtime has seen one. */
export interface NightFacts {
  readonly sleepersNeeded?: number;
  readonly lastNightsMinutes?: readonly number[];
}

/** The minutes to day in the bracket the analysis scripts read, then what happens if nobody sleeps. */
export function nightShort(minutes: number): string {
  return `(day comes in ${minutes.toFixed(1)} min) if nobody sleeps`;
}

/** The short text, the sleepers that end the night, and the last nights' lengths (that clause only once a night is seen). */
export function nightFull(minutes: number, facts: NightFacts = {}): string {
  const clauses = [nightShort(minutes), sleepersClause(facts.sleepersNeeded)];
  const nights = facts.lastNightsMinutes ?? [];
  if (nights.length > 0) clauses.push(`your last nights took ${nights.map((night) => night.toFixed(1)).join(", ")} min`);
  return clauses.join("; ");
}

/** One sleeper is singular; a count the runtime has not heard yet is not guessed. */
function sleepersClause(needed: number | undefined): string {
  if (needed === undefined) return "enough sleeping players end it sooner";
  return needed === 1 ? "1 sleeping player ends the night" : `${needed} sleeping players end the night`;
}
