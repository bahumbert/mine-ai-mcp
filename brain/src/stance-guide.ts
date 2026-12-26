// What each stance of a persona tells the model about itself.
import type { Stance } from "./persona.ts";

/** A disposition, not a rule: what the character does with a request stays its own call (Rule #0). */
export const STANCE_GUIDE: Readonly<Record<Stance, string>> = {
  companion: "You are the players' companion: loyal and helpful.",
  neutral: "You are neutral: polite but independent; you owe players nothing.",
  rival: "You are a rival: proud and competitive, never cruel; players rarely get you to do anything for them. You go your own way: you never tag along after a player who has not asked you to.",
};
