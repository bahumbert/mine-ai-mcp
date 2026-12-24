// The boards and peers the village vote tests are built from: vote-board.test.ts and board.test.ts.
import assert from "node:assert/strict";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { VillageBoard, type VillagePeer } from "./board.ts";
import type { OpenVote, Vote, VoteSpec } from "./vote.ts";

/** A board for votes on a manual clock: a vote waits `startMinutes` (3), a refusal or a passed claim is kept an hour. */
export function voteBoard() {
  const clock = createFakeClock({ mode: "manual", startMs: 1_000_000 });
  const b = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, now: () => clock.now(), log: () => {} });
  return { b, clock };
}

/** A bot's peer for votes: `land` is what its land holds (read when it owns a vote); `calls` lists what it was told. */
export function votePeer(land: readonly string[] = [], onClosed: (vote: Vote) => void = () => {}) {
  const calls: string[] = [];
  const fake: VillagePeer = {
    members: () => [...land],
    voteAnswered: (_vote, by, yes) => { calls.push(`answered ${by} ${yes ? "yes" : "no"}`); },
    voteLogged: (vote) => { calls.push(`logged ${vote.result}`); },
    voteClosed: (vote) => { calls.push(`closed ${vote.result}`); onClosed(vote); },
  };
  return { fake, calls };
}

/** The vote a call opened; a call that opened none fails the test with what it returned. */
export function voteOf(opened: OpenVote): Vote {
  if (!("vote" in opened)) assert.fail(`no vote opened: ${JSON.stringify(opened)}`);
  return opened.vote;
}

export const joinAyla: VoteSpec = { kind: "join", asker: "Ayla", candidate: "Ayla", host: "Hana", door: null };

/** Hana's land holds Hana, Finn, Mo, Ayla (who asks to join it, `joinAyla`) and Sam (a player on no board); Ivo is one more bot. */
export function joinBoard(onHostClosed?: (vote: Vote) => void) {
  const { b, clock } = voteBoard();
  const hana = votePeer(["Hana", "Finn", "Mo", "Ayla", "Sam"], onHostClosed);
  const finn = votePeer();
  const mo = votePeer();
  const ayla = votePeer();
  const ivo = votePeer();
  b.join("Hana", hana.fake);
  b.join("Finn", finn.fake);
  b.join("Mo", mo.fake);
  b.join("Ayla", ayla.fake);
  b.join("Ivo", ivo.fake);
  return { b, clock, hana, finn, mo, ayla, ivo };
}
