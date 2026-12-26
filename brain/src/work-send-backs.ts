// The work tier's send-backs that a step or a `done` is sent back once per objective: a repeat of a step that just
// succeeded, a `done` right after a part that goes on (plan 2026-12-10-order-completion T2), and a `done` on an order with
// a part left (ticket #27). And one sent back every time: an `explore` for what it cannot look for.
import { knownByEarlierExplore } from "./chat-addressing.ts";
import type { StepRecord, WorkInput } from "./mind.ts";
import { SendBack } from "./model-ask.ts";

/** The key of the once-per-objective send-back of a `done` right after a part (shares the `resent` set). */
const DONE_AFTER_PART = "done after part";
/** The key of the once-per-objective send-back of a `done` on an order with a part left. */
const DONE_WITH_PART_LEFT = "done with a part left";

/** A step that just succeeded, sent again identically, goes back once per objective (live 2026-10-11, orders test:
 * "give 4 oak_log to Tester" done 9 times, 36 logs; the guards skip a step that gains). Not after a part of a job, nor
 * after a result that says the same step again is a normal move: "answer done" would end an order still waiting. */
export function repeatSendBack(label: string, last: StepRecord | undefined, resent: Set<string>): string | null {
  if (last !== undefined && last.outcome === "done" && last.goesOn === undefined && !last.sendAgain && last.step === label && !resent.has(label)) {
    resent.add(label);
    return `"${label}" just succeeded: if the objective is reached, answer done; send it again only if the objective needs it done once more`;
  }
  return null;
}

/**
 * `explore` looks for blocks and mobs (live 2026-10-11, improve test: "for player" x3, "for air" x7): other things go back
 * before they run, every time. The runtime's own refusal stays for the rest. Throws {@link SendBack}.
 */
export function checkExploreTarget(wanted: string, { snapshot, objective, steps }: Pick<WorkInput, "snapshot" | "objective" | "steps">): void {
  const player = snapshot.players.find((entry) => entry.username.toLowerCase() === wanted.toLowerCase());
  if (player !== undefined || wanted === "player") {
    throw new SendBack(`"${player?.username ?? wanted}" is a player: go_to_player reaches a player you can see; if you cannot see them, ${objective.requester !== null ? "give it up saying where you looked: whoever asked hears it" : "say so"}`, "explore-a-player");
  }
  if (wanted === "air") throw new SendBack("air is everywhere: to find a clear site, use the coordinates the last failure gave", "explore-air");
  // A block the last explore already found known is fetched, not explored for again (live 2026-10-11 run 10: Kenji and
  // Theo, "explore for oak_log" over and over, each result naming one 2-6 blocks away). Every time, from the records only.
  const known = knownByEarlierExplore(steps, wanted);
  if (known !== null) throw new SendBack(`your explore for ${wanted} found one known ${known}: get_items ${wanted} gathers it`, "explore-known");
}

/** A `done` right after a step that ended done and said it goes on is sent back once per objective (seen once in the
 * 2026-12-05 scale-12 run, `lvlt12`: a part taken for the whole order). The second `done` is taken. */
export function doneAfterPartSendBack(last: StepRecord | undefined, resent: Set<string>): string | null {
  if (last?.outcome === "done" && last.goesOn !== undefined && !resent.has(DONE_AFTER_PART)) {
    resent.add(DONE_AFTER_PART);
    return `the last step ("${last.step}") said it goes on (${last.goesOn}): answer done only if the order asked for just that part; else send the step again`;
  }
  return null;
}

/** A `done` on an order known to have a part left (`partLeft`, `agent/order-end.ts`) is sent back once per objective, the
 * order named again (live 2026-12-19: logs meant for Steve given to Tom, called done against three "goes on" of the check;
 * ticket #27). The second `done` is taken: the check can be wrong. */
export function doneWithPartLeftSendBack(order: string, left: boolean | undefined, resent: Set<string>): string | null {
  if (left !== true || resent.has(DONE_WITH_PART_LEFT)) return null;
  resent.add(DONE_WITH_PART_LEFT);
  return `The order ${JSON.stringify(order)} is not done yet: no result of your steps shows every part of it done. Send the step that does that part now. If that part cannot be done, answer give_up with the reason: whoever asked hears it.`;
}
