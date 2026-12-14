// Temporary scalar prompt text until the prompt tier reads full feeling lists.
import { describeActivity } from "./activities.ts";
import { FEELINGS, firstPreference, type Persona } from "./persona.ts";

/** The short feeling text used in chat. */
export function feelings(persona: Persona): string {
  const preferences = persona.preferences;
  if (preferences === undefined) return "";
  const verbs = { loves: "love", likes: "like", dislikes: "dislike", hates: "hate" };
  const clauses = FEELINGS.flatMap((level) => {
    const activity = firstPreference(preferences[level]);
    return activity === undefined ? [] : [`${verbs[level]} ${describeActivity(activity)}`];
  });
  return clauses.length === 0 ? "" : `you ${clauses.join(", ")}`;
}

/** The persona prompt's feelings, leaving absent levels out. */
export function describePreferences(persona: Persona): string {
  const preferences = persona.preferences;
  if (preferences === undefined) return "";
  const [loves, likes, dislikes, hates] = FEELINGS.map((level) => firstPreference(preferences[level]))
    .map((activity) => activity === undefined ? undefined : describeActivity(activity));
  const positive = [loves === undefined ? undefined : `love ${loves}`, likes === undefined ? undefined : `like ${likes}`].filter((clause) => clause !== undefined).join(" and ");
  const negative = [dislikes === undefined ? undefined : `dislike ${dislikes}`, hates === undefined ? undefined : `hate ${hates}`].filter((clause) => clause !== undefined).join(" and ");
  const sentence = [positive, negative].filter((clause) => clause !== "").join("; you ");
  if (sentence === "") return "";
  // "In your own words": told to be "grumbling", Vex said "grumbling but I dig" (live 2026-10-04).
  return `You ${sentence}. Your feelings show whenever work comes up:
glad about what you love, reluctant about what you dislike or hate, even when you do it anyway, said in your own words.`;
}
