// The village lines of the chat tier (collaboration S1, spec D4-D5): the open offer and the feeling about it, the facts
// line, the reply field `village` and its instructions; a member's need (collaboration S2b, spec D5) with the reply field
// `help`; and a village vote (collaboration S4, spec D2-D6): its line, the reply field `vote`, and the facts and answers
// the two sides are given. The code states facts and reads the fields; the model answers.
import { z } from "zod";
import { sameOwner } from "../../../src/world/plots.ts";
import type { ChatDecision, ChatInput, VillageDecision } from "../mind.ts";
import { quotedSignText } from "../claim-text.ts";
import { sideText } from "../relations/items.ts";
import { bandWords } from "../relations/record.ts";
import type { Band } from "../relations/types.ts";
import type { Position } from "../runtime-client.ts";
import { DOOR_CLAIMED_TEXT, needsVote, type countAnswers, type VoteClash } from "./vote.ts";

export { claimRefusedText } from "./vote.ts";

/** The feeling line under the open offer: whether the one asked feels like accepting its proposer, in its record's words (spec D4 "Feeling"); none when neutral. */
export function acceptHint(b: Band, partner: string): string | null {
  if (b === "neutral") return null;
  const feeling = b === "like" || b === "friend" ? "You feel like accepting" : "You do not feel like accepting";
  return `${feeling}: ${bandWords(b, partner)}.`;
}

/** The line that tells the one asked what the open offer is and how to answer it (spec D5); `mover` is who moves, as the one asked sees it. */
export function openOfferLine(proposer: string, mover: "me" | "them"): string {
  const moves = mover === "me" ? "you would move" : `${proposer} would move`;
  const stays = mover === "me" ? `${proposer} stays` : "you stay";
  return `${proposer} proposed living together: ${moves}, ${stays}: answer with "village" "accept" or "refuse".`;
}

/** The system prompt's bullet for the `village` field, shown only with the village field (spec D5). */
export function villageInstructions(): string {
  return `- "village" (before "say"): null, unless it proposes living together, answers an open offer, or cancels a move: then {"action": "propose" | "accept" | "refuse" | "cancel", "mover": "me" | "them"}. "mover" is who moves to the other's land; left out, as "By default" says. A proposal's "say" asks exactly that, in your own words.`;
}

/** The opening prompt's bullet for the `village` field: the opening call proposes living together, and its `say` asks it (plan 2026-12-23-collab-s1-move-in Task 5e). */
export function openingVillageInstructions(): string {
  return `- "village": null, or {"action": "propose", "mover": "me" | "them"} when your line asks them to live together; "mover" is who moves to the other's land: "me" you, "them" they; left out, as "By default" says. With it, "say" asks for exactly that, in your own words.`;
}

/**
 * The system prompt's bullet for the three answer fields, shown only with a message that asks one of them (plan
 * 2026-12-23-collab-s2b-needs Task 11b): a field the reply object never named was answered in words instead. The reply
 * example lists the asked one before "say" (`replyExample`, `chat-reply.ts`).
 */
export function answerInstructions(asked: readonly string[] = []): string {
  // "lent" (a player's words on this bot's own chest ask) is named only for the call that asks it: every other prompt stays as it was.
  const [field, words] = asked.includes("lent") ? [`, "lent"`, `, "lent" what their message says to yours: "yes", "no", "stop" or numbers`] : ["", ""];
  const lend = asked.includes("lend") ? `"yes", "no", "stop" or numbers` : `"yes", "no" or "stop"`;
  // "join" (a player who would live there) asked alone is named alone: the player's line has 600 characters in all.
  const [join, yesOrNo] = asked.includes("join") ? [`, "join"`, `"help", "vote" and "join"`] : ["", `"help" and "vote"`];
  const toTheLine = `(before "say"): your answer to the line of the message that names it, also when "route" is "ignore" or "say" is "":`;
  if (asked.length === 1 && asked[0] === "join") return `- "join" ${toTheLine} "yes" or "no"; null gives no answer.`;
  return `- "help", "vote", "lend"${field}${join} ${toTheLine} ${yesOrNo} "yes" or "no", "lend" ${lend}${words}; null gives no answer.`;
}

/** A bot's land as the facts line shows it: its home (none, a temporary house or a real one), farms and pens. */
export interface VillageLand {
  readonly home: "none" | "temporary" | "real";
  readonly farms: number;
  readonly pens: number;
}

function landWords(land: VillageLand): string {
  const home = land.home === "none" ? "no home" : land.home === "temporary" ? "home (a temporary house)" : "home";
  return `${home}, ${land.farms} farms, ${land.pens} pens`;
}

/**
 * The facts line's end while this bot could propose: without it, the talk it opened to ask stayed small talk (bench
 * 2026-12-24). It says only that no proposal is open: a refused or lapsed one may have been made before.
 */
export const PROPOSABLE_LINE = `No proposal between you is open: your line can propose it, with "village" "propose".`;

/**
 * The agreement's facts line (spec D5 "chat, facts"): the partner's land with the distance, mine, and who moves by default
 * (`defaultMover`, as the one asked sees it: "me" is the one asked). `freeHouse`: a free house of theirs stands there
 * (S3 D5). The text states facts; the model answers.
 */
export function villageFactsText(partner: string, theirs: VillageLand, yours: VillageLand, blocksAway: number | null, defaultMover: "me" | "them", freeHouse = false): string {
  const mover = defaultMover === "me" ? `you would move to ${partner}'s land` : `${partner} would move to your land`;
  const away = blocksAway === null ? "" : `, ${blocksAway} blocks away`; // unknown: no home of theirs and not seen
  const free = freeHouse ? " A free house of theirs stands there." : "";
  return `Living together with ${partner}: their land: ${landWords(theirs)}${away}. Yours: ${landWords(yours)}. By default ${mover}. Members share farms; each keeps its own house.${free}`;
}

const villageSchema = z.object({
  action: z.enum(["propose", "accept", "refuse", "cancel"]),
  mover: z.enum(["me", "them"]).optional(),
});

/** Reads the `village` field of a chat reply; absent or malformed is no decision (the reply's line still stands). */
export function parseVillage(raw: unknown): VillageDecision | null {
  if (raw === undefined || raw === null) return null;
  const parsed = villageSchema.safeParse(raw);
  if (!parsed.success) return null;
  const { action, mover } = parsed.data;
  return mover === undefined ? { action } : { action, mover };
}

/** The village decision of a chat reply, read only when the chat input shows the village field (as `relationReplyFields` does for trades). */
export function villageReplyFields(input: Pick<ChatInput, "village">, reply: { readonly village?: unknown }): Pick<ChatDecision, "village"> {
  if (input.village === undefined) return {};
  const village = parseVillage(reply.village);
  return village === null ? {} : { village };
}

/** A feeling about the work as `who` has it ("they hate it", "you love it"); null when neutral: nothing to say. */
function feelingWords(who: "they" | "you", feeling: NonNullable<ChatInput["need"]>["mine"]): string | null {
  return feeling === "neutral" ? null : `${who} ${feeling.slice(0, -1)} it`;
}

/** The line of a member's need (spec S2b D5): who asks, what, the work and how both feel about it, the needs already held, and the "help" answer (only "no" when the roll turned the asker down); "" when none is shown. */
export function needLine(need: ChatInput["need"], refuses = false): string {
  if (need === undefined) return "";
  const feelings = [feelingWords("they", need.theirs), feelingWords("you", need.mine)].filter((words) => words !== null).join(", ");
  const work = `${need.work}${feelings === "" ? "" : `: ${feelings}`}`;
  const asks = `${quotedSignText(need.from)} asks you for ${sideText(need.list)} (${work}).`;
  return `${asks} You hold ${need.held} such request${need.held === 1 ? "" : "s"}. Say in "help": ${refuses ? "" : `"yes" or `}"no".`;
}

/** The answer to a need, "yes" or "no", read only when the chat input shows one (as `villageReplyFields`); anything else is no answer. */
export function helpReplyFields(input: Pick<ChatInput, "need">, reply: { readonly help?: unknown }): Pick<ChatDecision, "help"> {
  if (input.need === undefined) return {};
  return reply.help === "yes" || reply.help === "no" ? { help: reply.help } : {};
}

/** The agreement's facts line, as the controller wrote it; none when the village field is absent or has no facts. */
export function villageFactsLine(village: ChatInput["village"]): string {
  return village === undefined ? "" : village.facts;
}

/**
 * The open-offer line, with its feeling line right under it when there is one; none unless an offer to this one is open,
 * and none under a join vote on its proposer: the host answers the vote line in its place (spec S4 D3).
 */
export function villageOfferBlock(village: ChatInput["village"], vote?: ChatInput["vote"]): string {
  if (village === undefined || !village.offered || village.proposer === undefined || village.mover === undefined) return "";
  if (vote?.kind === "join" && sameOwner(vote.asker, village.proposer)) return "";
  const offer = openOfferLine(village.proposer, village.mover);
  return village.hint === undefined ? offer : `${offer}\n${village.hint}`;
}

/** A house by its door, as the vote texts name it. */
function doorWords(door: Position): string {
  return `${door.x} ${door.y} ${door.z}`;
}

/** The question of one kind of vote (spec S4 D3); the feeling about the candidate is stated only when it is not the speaker. */
function voteLine(vote: NonNullable<ChatInput["vote"]>): string {
  const asker = quotedSignText(vote.asker);
  const answer = `Say in "vote": "yes" or "no".`;
  switch (vote.kind) {
    case "join":
      return `Vote: ${asker} asks to live on your village's land (${vote.size} members, you are one). The most yes wins, a tie refuses. ${answer}`;
    case "invite": {
      const candidate = quotedSignText(vote.candidate);
      const feeling = vote.feeling === undefined || sameOwner(vote.candidate, vote.asker) ? "" : ` You count ${candidate}: ${vote.feeling}.`;
      return `Vote: ${asker} wants to invite ${candidate} to live on your village's land (${vote.size} members).${feeling} ${answer}`;
    }
    case "claim": {
      const house = vote.door === undefined ? "the free house" : `the free house at ${doorWords(vote.door)}`;
      return `Vote: ${asker} asks to take ${house} as theirs (${vote.size} members). ${answer}`;
    }
    case "ask":
      return `Vote: ${quotedSignText(vote.candidate)}, a player, asks to live on your village's land (${vote.size} members, you are one). The most yes wins, a tie refuses. ${answer}`;
  }
}

/** The line of the speaker's vote that asks this bot, with its feeling line right under it when there is one; "" when none is shown. */
export function voteBlock(vote: ChatInput["vote"]): string {
  if (vote === undefined) return "";
  const line = voteLine(vote);
  return vote.hint === undefined ? line : `${line}\n${vote.hint}`;
}

/** The answer to a vote, "yes" or "no", read only when the chat input shows one (as `helpReplyFields`); anything else is no answer. */
export function voteReplyFields(input: Pick<ChatInput, "vote">, reply: { readonly vote?: unknown }): Pick<ChatDecision, "vote"> {
  if (input.vote === undefined) return {};
  return reply.vote === "yes" || reply.vote === "no" ? { vote: reply.vote } : {};
}

// A player who would live on the village's land (spec players-in-villages D4): the line of a chat call they speak in, and
// the words code whispers them.

/** Where a player stands for the texts: their house is `held` on the land already, or where one would touch it, or nowhere read. */
export type PlayerPlace = "held" | { readonly x: number; readonly z: number } | null;

const spotWords = ({ x, z }: { readonly x: number; readonly z: number }): string => `around x ${x}, z ${z}`;

/** "they may build a house touching your land, around x 12, z -4", or that theirs does already. */
const theirHouseWords = (would: "may" | "would", place: PlayerPlace): string =>
  place === "held" ? "their house already touches your land" : `they ${would} build a house touching your land${place === null ? "" : `, ${spotWords(place)}`}`;

/** The facts line of a chat call whose speaker is a player, by what this bot may answer (`members`: the size a vote reads). */
export function playerJoinText(kind: "ask" | "vote" | "answer" | "agreed" | "refused" | "deciding", player: string, place: PlayerPlace, members: number): string {
  const who = quotedSignText(player);
  const notAnOrder = "This is not one of their requests to follow.";
  switch (kind) {
    case "ask": {
      const touch = place === null ? "" : place === "held" ? " Their house already touches your land." : ` A house of theirs would touch your land ${spotWords(place)}.`;
      return `${who} is a player, no member. If their message asks to live on your land, in any words, answer in "join": "yes" or "no"; else null. ${notAnOrder}${touch}`;
    }
    case "vote":
      return `${who} is a player, no member. Your village (${members} members) votes on who joins. If their message asks to live there, in any words, say in "join" your own vote, "yes" or "no", else null; "say" goes to them and to the members: promise nothing. ${notAnOrder}`;
    case "answer": {
      const spot = place === null || place === "held" ? "" : `, ${spotWords(place)}`;
      const held = place === "held" ? " Their house already touches your land." : "";
      return `You invited ${who} to live on your village's land${spot}. If their message accepts or declines that, say in "join": "yes" or "no"; else null.${held}`;
    }
    case "agreed": {
      const sign = place === "held" ? "" : `, and put a sign beside its door with ${who} on the first line`;
      return `Your village already said yes to ${who}: ${theirHouseWords("may", place)}${sign}.`;
    }
    case "refused":
      return `Your village said no to ${who} lately.`;
    case "deciding":
      return `Your village is still deciding on ${who}: promise nothing.`;
  }
}

/** The facts line of a move for a player this bot could invite: its line can do it (D3). */
export function playerInviteFactsText(player: string, place: PlayerPlace): string {
  return `${quotedSignText(player)} is a player and your best friend: ${theirHouseWords("would", place)}. No invitation is open: your line can invite them, with "village" "propose".`;
}

/**
 * Whispered to a player by code after the line that invited them (`invited`), or that said yes to their asking: where to
 * build and how to sign.
 */
export function playerPlaceText(player: string, place: PlayerPlace, invited: boolean): string {
  if (place === "held") return `Your house already touches our land${invited ? ": it counts once you say yes" : ""}.`;
  const sign = `put a sign beside your door with ${quotedSignText(player)} on the first line.`;
  return place === null ? `Build your house touching our land, and ${sign}` : `Our land is at x ${place.x}, z ${place.z}: build touching it, and ${sign}`;
}

/** Told to a bot whose line to a player proposed that it move to them: a player is the one who moves. */
export function playerStaysText(player: string): string {
  return `${quotedSignText(player)} is a player: you do not move to their land. Invite them to build beside yours.`;
}

/** The result of the vote on a player, whispered to them by code: the counts, and on a yes where to build and how to sign. */
export function playerResultText(player: string, passed: boolean, { yes, no }: VoteCounts, place: PlayerPlace): string {
  const counts = `(${yes} yes, ${no} no)`;
  if (!passed) return `No: the members do not agree ${counts}.`;
  if (place === "held") return `Yes: the members agree ${counts}. Your house here is one of the village's now.`;
  const where = place === null ? "" : `, ${spotWords(place)},`;
  return `Yes: the members agree ${counts}. Build your house touching our land${where} and put a sign beside its door with ${quotedSignText(player)} on the first line.`;
}

/** The line of a player speaker, with its feeling line right under it when there is one; "" when none is shown. */
export function playerBlock(player: ChatInput["player"]): string {
  if (player === undefined) return "";
  return player.hint === undefined ? player.facts : `${player.facts}\n${player.hint}`;
}

/** Whether the call asks for "join": the lines that only state where a player stands ask nothing. */
export function asksJoin(input: Pick<ChatInput, "player">): boolean {
  const kind = input.player?.kind;
  return kind === "ask" || kind === "vote" || kind === "answer";
}

/** The answer on a player, "yes" or "no", read only when the call asks for one (as `voteReplyFields`); anything else is no answer. */
export function joinReplyFields(input: Pick<ChatInput, "player">, reply: { readonly join?: unknown }): Pick<ChatDecision, "join"> {
  if (!asksJoin(input)) return {};
  return reply.join === "yes" || reply.join === "no" ? { join: reply.join } : {};
}

/** Whispered to a player who asks while this bot's other vote is open: on a newcomer, or on a member's claim of a free house. */
export const PLAYER_VOTE_BUSY_TEXT = "The village is voting on something else: ask me again in a few minutes.";

// The chat facts of a village vote (spec S4 D3, D5, D6): the controller adds them to its facts line.

/** What a proposer is told of a village that votes (three members on); "" for a smaller one. */
export function villageSizeFact(size: number): string {
  return needsVote(size) ? `Their village has ${size} members, who vote.` : "";
}

/** What a proposer is told while the vote on its proposal to `host` is open. */
export function votingFact(host: string): string {
  return `The members of ${quotedSignText(host)}'s village are voting on your proposal.`;
}

/** How the voters said, as two numbers: the candidate is never told who said what. */
type VoteCounts = ReturnType<typeof countAnswers>;

/** What a refused proposer is told: how long ago, and the two numbers when its note kept them. */
export function refusedFact(host: string, minutes: number, counts?: VoteCounts): string {
  const numbers = counts === undefined ? "" : ` (${counts.yes} yes, ${counts.no} no)`;
  return `${quotedSignText(host)}'s village refused you ${minutes} minute${minutes === 1 ? "" : "s"} ago${numbers}.`;
}

/** What an inviter is told while its village votes on `candidate`: its line has not reached them. */
export function votesFirstFact(candidate: string): string {
  return `Your village votes first: your words go to the members, not to ${quotedSignText(candidate)}.`;
}

// How a talk ends when a vote holds the partner's answer: the step is done with one of these facts.

/** The inviter's: its line went to its members. */
export const invitationPutText = (candidate: string): string => `put inviting ${candidate} to a vote of your village`;

/** The proposer's: the host answers with its vote, which is not said. */
export const proposalPutText = (host: string): string => `put your proposal to ${host} to a vote of its village`;

/** The invited friend's, which is told nothing of the vote (spec S4 D4). */
export const noAnswerYetText = (partner: string): string => `${partner} has not answered yet`;

// What an inviter is told of the vote on the friend it asked for (spec S4 D4, D5): the friend is told nothing before a
// pass, and nobody who voted how.

/** An invitation while the village votes on another newcomer. */
export const OWN_VILLAGE_VOTING_TEXT = "Your village is voting on another newcomer: try again later.";

/** An invitation of a bot the village voted down lately, whether it was to be invited or had asked to join. */
export function inviteRefusedText(candidate: string): string {
  return `Your village voted against ${quotedSignText(candidate)} living with you lately: you cannot invite them again yet.`;
}

export function inviteVotedNoText(candidate: string, counts: VoteCounts): string {
  return `Your village voted no on inviting ${quotedSignText(candidate)} (${counts.yes} yes, ${counts.no} no): you cannot invite them again yet.`;
}

export function inviteCancelledText(candidate: string): string {
  return `Your invitation of ${quotedSignText(candidate)} is cancelled: ${candidate} was told nothing.`;
}

export function inviteUnfriendedText(candidate: string): string {
  return `Your invitation of ${quotedSignText(candidate)} is cancelled, and ${candidate} was told nothing: you no longer count them a friend.`;
}

/** A passed invitation whose checks no longer hold. */
export function inviteLapsedText(candidate: string, why: string): string {
  return `Your village said yes to inviting ${quotedSignText(candidate)}, but the invitation lapses: ${why}. You may propose it again later.`;
}

export function inviteUntoldText(candidate: string): string {
  return `${quotedSignText(candidate)} could not be told of the invitation: it lapses. You may propose it again later.`;
}

// The answers to a proposal or a claim under a vote (spec S4 D4, D5).

/** A proposal that opened a vote. */
export const MEMBERS_VOTING_TEXT = "the members are voting";
/** A claim with no member in the game to ask: no vote opens. */
export const NOBODY_TO_ASK_TEXT = "no other member is in the game to ask: try later.";
/** A claim sent again while its vote is open. */
export const CLAIM_STILL_OPEN_TEXT = "the members have not all answered yet: do something else.";
/** A claim whose words reached no member: the vote ends with nobody asked. */
export const CLAIM_UNASKED_TEXT = "no member could be asked: try later.";

/** A second attempt that clashes with an open vote; `host` is the one whose village it was asked of. */
export function voteClashText(why: VoteClash, host: string): string {
  switch (why) {
    case "asker": return "a vote you asked for is already open: wait for it.";
    case "host": return `${quotedSignText(host)}'s village is voting on another newcomer: try again later.`;
    case "candidate": return `${quotedSignText(host)} cannot answer that now: try again in a few minutes.`;
    case "door": return DOOR_CLAIMED_TEXT;
  }
}

/** The claim step's answer once it has asked `asked` members. */
export function claimAskedText(asked: number): string {
  return `asked the ${asked} member${asked === 1 ? "" : "s"}: no answer yet. Go on with something else.`;
}

/** The work fact of a passed claim, told once. */
export function claimPassedFact(door: Position): string {
  return `the members said yes: claim_house for the house at ${doorWords(door)}.`;
}

/** The work fact of a refused claim, told once. */
export function claimLostFact(door: Position, counts: VoteCounts): string {
  return `the members said no (${counts.yes} yes, ${counts.no} no) to your claim of the house at ${doorWords(door)}.`;
}
