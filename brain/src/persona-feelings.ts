// The prompt texts of a persona's feelings towards activities.
import { describeActivity, type Activity } from "./activities.ts";
import { FEELINGS, type Persona } from "./persona.ts";

/** Activity descriptions joined as a natural-language list. */
function describeActivities(activities: readonly Activity[]): string {
  const words = activities.map(describeActivity);
  if (words.length < 2) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

/** The short feeling text used in chat. */
export function feelings(persona: Persona): string {
  const preferences = persona.preferences;
  if (preferences === undefined) return "";
  const verbs = { loves: "love", likes: "like", dislikes: "dislike", hates: "hate" };
  const clauses = FEELINGS.flatMap((level) => {
    const activities = describeActivities(preferences[level]);
    return activities === "" ? [] : [`${verbs[level]} ${activities}`];
  });
  return clauses.length === 0 ? "" : `you ${clauses.join(", ")}`;
}

/** The persona prompt's feelings, leaving absent levels out. */
export function describePreferences(persona: Persona): string {
  const preferences = persona.preferences;
  if (preferences === undefined) return "";
  const [loves, likes, dislikes, hates] = FEELINGS.map((level) => describeActivities(preferences[level]));
  const positive = [loves ? `love ${loves}` : undefined, likes ? `like ${likes}` : undefined].filter((clause) => clause !== undefined).join(" and ");
  const negative = [dislikes ? `dislike ${dislikes}` : undefined, hates ? `hate ${hates}` : undefined].filter((clause) => clause !== undefined).join(" and ");
  const sentence = [positive, negative].filter((clause) => clause !== "").join("; you ");
  if (sentence === "") return "";
  // "In your own words": told to be "grumbling", Vex said "grumbling but I dig" (live 2026-10-04).
  return `You ${sentence}. Your feelings show whenever work comes up:
glad about what you love, reluctant about what you dislike or hate, even when you do it anyway, said in your own words.`;
}
