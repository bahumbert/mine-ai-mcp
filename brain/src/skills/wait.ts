// The wait step: stand still for the seconds asked for, or until a named player has moved, or has answered the chest ask
// waited on, whichever comes first.
import { quotedName } from "#src/actions/chest-access/contract.ts";
import type { Step } from "../actions.ts";
import { elapsedSince, monotonicNow } from "../monotonic-clock.ts";
import type { AskNews } from "../relations/chest-lines.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { cellOf } from "../shelter/resume.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { sleepMs } from "../wall-timers.ts";
import { distanceBetween, findPlayer, isSelf, unseenPlayer } from "./positions.ts";

/** Pause between two looks at where the player stands. */
const WAIT_POLL_MS = 1_000;
/** A player this far from where they stood has moved, in any direction. */
const MOVED_BLOCKS = 1;

/** What one look saw: the words that end the wait, or those to say where its seconds run out. */
type Look = { readonly ended: string } | { readonly still: string };

/** A wait for a player's move from `start`: ended by a block's move, or by their going out of sight or of the game. */
function moveLook(snapshot: BotSnapshot, username: string, start: Position): Look {
  const player = findPlayer(snapshot, username);
  if (player === undefined) return { ended: `${username} went offline` };
  if (player.position === null) return { ended: `${username} moved out of your sight` };
  const distance = distanceBetween(start, player.position);
  if (distance < MOVED_BLOCKS) return { still: `${username} did not move (at ${cellOf(player.position)})` };
  return { ended: `${username} moved ${distance.toFixed(1)} blocks (now at ${cellOf(player.position)})` };
}

/** A wait for the answer to an ask (`news`): ended by the answer, or by the owner's leaving the game. */
async function answerLook(snapshot: BotSnapshot, username: string, news: () => Promise<AskNews>): Promise<Look> {
  const { answered, words, silent } = await news();
  if (answered) return { ended: words };
  // A player's ask stays on the board when they leave: they can no longer be waited for.
  if (findPlayer(snapshot, username) === undefined) return { ended: `${quotedName(username)} left the game${silent ? " and has not answered yet" : `; ${words}`}` };
  return { still: words };
}

/**
 * The answer to a result that says a player must move first (live 2026-12-05: with no such step the model walked to them
 * until the loop rule ended the order), and the wait for an owner asked for items (live 2026-12-28: a wait that ended at
 * the owner's first step came back before their yes). It sends no action, so the body stays free; an abort ends it at once.
 */
export async function waitFor(context: SkillContext, step: Extract<Step, { skill: "wait" }>): Promise<SkillResult> {
  if (step.for === undefined) return await standStill(context, step.seconds);
  // The status lists only the others: without this the result would call the character itself offline.
  if (isSelf(step.for, context.self)) return { status: "failed", detail: `${step.for} is you: wait is for another player to move; to move yourself, send go_to` };
  const snapshot = await context.runtime.status();
  const player = findPlayer(snapshot, step.for);
  // An ask is a whisper: its answer is waited for wherever the owner is or walks.
  const news = player && context.awaitedAsk?.(player.username);
  if (player && news) return await lookUntil(context, step.seconds, (now) => answerLook(now, player.username, news));
  if (!player?.position) return { status: "failed", detail: `cannot see ${step.for}: ${unseenPlayer(snapshot, step.for, context.requester)}` };
  const { username, position } = player;
  return await lookUntil(context, step.seconds, (now) => moveLook(now, username, position));
}

/** Looks each second until `look` sees the wait's end or its `seconds` are over, or it is stopped. */
async function lookUntil({ runtime, signal }: SkillContext, seconds: number, look: (snapshot: BotSnapshot) => Look | Promise<Look>): Promise<SkillResult> {
  const began = monotonicNow();
  const deadline = began + seconds * 1_000;
  for (;;) {
    await sleepMs(Math.min(WAIT_POLL_MS, deadline - monotonicNow()), signal);
    const seen = await look(await runtime.status());
    if (signal.aborted) return { status: "stopped" };
    if ("ended" in seen) return waited(`waited ${Math.round(elapsedSince(began) / 1_000)} s: ${seen.ended}`);
    if (monotonicNow() >= deadline) return waited(`waited ${seconds} s: ${seen.still}`);
  }
}

/** A wait with no player: it stands still for its seconds and reads no status; a stop ends it at once. */
async function standStill(context: SkillContext, seconds: number): Promise<SkillResult> {
  const { signal } = context;
  await sleepMs(seconds * 1_000, signal).catch(() => undefined);
  if (signal.aborted) return { status: "stopped" };
  return waited(`waited ${seconds} s`);
}

/** A wait that ran its course: another one is a normal next move. */
function waited(detail: string): SkillResult {
  return { status: "done", detail, sendAgain: true };
}
