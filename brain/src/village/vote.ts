// A village vote (collaboration S4, spec D2-D4): the members of a village decide together whether a bot joins it, is
// invited to it or claims a free house, from three members on. This file holds the vote's shape and its count, both
// pure: `VoteBook` (`vote-board.ts`) keeps the open votes and counts the members' answers.
import type { Position } from "../runtime-client.ts";

/** Three or more members (the candidate never counted): a vote decides, not the host alone (spec D1). */
const VOTE_FROM_SIZE = 3;

/** `ask`: a player asks to live there (players-in-villages D4); its asker and host are the bot asked. */
export type VoteKind = "join" | "invite" | "claim" | "ask";
export type VoteResult = "passed" | "refused" | "silent" | "cancelled";

/** One open or closed vote. `answers` holds only what the voters said; a voter that did not answer has no entry. */
export interface Vote {
  readonly id: string;
  readonly kind: VoteKind;
  readonly asker: string;
  readonly candidate: string;
  readonly host: string | null;
  readonly door: Position | null;
  readonly size: number;
  readonly asked: readonly string[];
  readonly answers: ReadonlyMap<string, boolean>;
  readonly deadline: number;
  readonly result: VoteResult | null;
}

/** What a caller gives the board to open a vote: who asks whom about whom, and for which house. */
export interface VoteSpec {
  readonly kind: VoteKind;
  readonly asker: string;
  readonly candidate: string;
  readonly host: string | null;
  readonly door: Position | null;
}

/**
 * The result of a count over `asked` voters with `yes` and `no` answers so far. `over` is the deadline: after it a missing
 * answer is no answer (silent when nobody answered at all). Before it, null while the answers cannot yet decide the vote.
 */
export function tally(asked: number, yes: number, no: number, over: boolean): VoteResult | null {
  if (asked === 0) return "silent";
  if (!over) {
    if (2 * yes > asked) return "passed";
    if (2 * no >= asked) return "refused";
    return null;
  }
  if (yes + no === 0) return "silent";
  return yes > no ? "passed" : "refused";
}

/** Whether a village of this size (the candidate not counted) decides by a vote (spec D1). */
export function needsVote(size: number): boolean {
  return size >= VOTE_FROM_SIZE;
}

/** The bot whose hand acts on a closed vote: the host for a join, the asker for an invitation or a claim (spec D4). */
export function actingBot(vote: Pick<Vote, "kind" | "asker" | "host">): string {
  return vote.kind === "join" && vote.host !== null ? vote.host : vote.asker;
}

/** Which open vote a new one clashes with: its asker, its candidate, its host (a join or invitation), or its door. */
export type VoteClash = "asker" | "candidate" | "host" | "door";

/** What opening a vote gives: the new vote, the open one it clashes with, or nobody to ask (no vote opens). */
export type OpenVote = { readonly vote: Vote } | { readonly open: Vote; readonly why: VoteClash } | { readonly nobody: true };

/** How many voters said yes and how many no. */
export function countAnswers(vote: Pick<Vote, "answers">): { readonly yes: number; readonly no: number } {
  let yes = 0;
  let no = 0;
  for (const said of vote.answers.values()) {
    if (said) yes += 1;
    else no += 1;
  }
  return { yes, no };
}

/** A claim of a house whose door another claim holds or asks for (spec S4 D4). */
export const DOOR_CLAIMED_TEXT = "another claim of that house is being decided.";

/** The claim step's answer after a refusal. */
export function claimRefusedText(counts: { readonly yes: number; readonly no: number }): string {
  return `the members said no (${counts.yes} yes, ${counts.no} no).`;
}

/** A door as a map key: the three coordinates of the house's door block. */
export function doorKey(door: Position): string {
  return `${door.x},${door.y},${door.z}`;
}
