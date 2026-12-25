// The village part of a deliberate opening (move-in plan Task 5f): the partner a move can be proposed to, with the facts its call is shown.
import type { BotSnapshot } from "../runtime-client.ts";
import type { VillageController } from "./controller.ts";

/** The partner an opening may propose a move to, and the facts its call is given: the first of `names` a proposal can be made to now (undefined: none). */
export function openingFacts(names: readonly string[], snapshot: BotSnapshot, village: Pick<VillageController, "chatInput">): { readonly partner: string; readonly facts: string } | undefined {
  for (const partner of names) {
    const input = village.chatInput(partner, snapshot);
    if (input?.proposable === true) return { partner, facts: input.facts };
  }
  return undefined;
}
