/**
 * The action-bar line the server sends while players lie in beds, `sleep.players_sleeping` (the translation key; its two
 * arguments are the sleepers and the number needed). Two checks: an awake bot hears it while another player lies down, and a
 * bot alone in a bed hears no such line. Each check's assertions are what the real server showed at 20 and 10 tps (6 runs each
 * for the count line; the lone bot's 20 and 10 tps runs heard no count line). The fake sends the count line from `seatOtherPlayer`.
 */
import assert from "node:assert/strict";
import type { ContractCheck } from "../checks.ts";
import { afterServerTicks, answerArrives } from "../server-answer.ts";
import { BED_FIXTURE, BED_FOOT, textOf, trySleep } from "./bed-scene.ts";
import type { ContractSubject } from "../subject.ts";

/** The translation key of the sleep count line (`sleep.players_sleeping`). */
const SLEEP_LINE = "sleep.players_sleeping";
/** The ticks after the sleep within which the line is awaited alone; the answer's own 40 ticks. */
const ALONE_TICKS = 40;
/** Where the second player stands to use the bed: the feet, one block west of the bed's foot and off its axis. */
// Inside Mineflayer's click box of the bed (x -1..4, z -3..2 around the head at (2,-60,0), `bed.js` clickRange), off the bed cells.
const SLEEPER_STANDS = [1.5, -60, -1.5] as const;

/** An action-bar line as the client heard it: its key, its arguments and its text. */
interface HeardLine {
  readonly translate?: string;
  readonly with?: unknown[];
  readonly text: string;
}

/** Records every action-bar line the bot hears until `stop` (the listener is removed by the caller). */
function hearActionBar(subject: ContractSubject): { readonly lines: HeardLine[]; readonly stop: () => void } {
  const lines: HeardLine[] = [];
  const onActionBar = (message: { translate?: string; with?: unknown[]; toString(): string }) => {
    lines.push({ translate: message.translate, with: message.with, text: message.toString() });
  };
  subject.bot.on("actionBar", onActionBar);
  return { lines, stop: () => subject.bot.off("actionBar", onActionBar) };
}

/** Lies in the bed as another player, the awake bot hearing the line. */
export const sleepStatusLine: ContractCheck = {
  name: "sleep-status-line",
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  exclusive: "it sets the time to night and seats a second player in the bed, which every lane of a shared server would see",
  fixture: { ...BED_FIXTURE, timeOfDay: 14_000, daylightCycle: true },
  async run(subject) {
    const heard = hearActionBar(subject);
    const sleeper = await subject.joinPlayer("Sleeper");
    try {
      // a joined player is a spectator: the server ignores its bed use until it is in survival (measured: "could not reach the bed ... (spectator)")
      await sleeper.setGameMode("survival");
      await sleeper.moveTo(subject.world(SLEEPER_STANDS));
      await sleeper.sleepInBed(subject.world(BED_FOOT));
      await answerArrives(
        subject,
        () => heard.lines.some((line) => line.translate === SLEEP_LINE),
        "the awake bot heard no sleep count line while another player lay down",
      );
      const sleepLines = heard.lines.filter((line) => line.translate === SLEEP_LINE);
      assert.equal(sleepLines.length > 0, true, "the line's translation key");
      // one sleeper of the two needed; the server's arguments may be numbers, so they are compared as text
      assert.deepEqual(sleepLines[0]?.with?.map(String), ["1", "2"], "the two arguments: sleepers, then needed");
      assert.equal(sleepLines[0]?.text, "1/2 players sleeping", "the text the client shows");
      return `heard ${textOf(sleepLines)}`;
    } finally {
      heard.stop();
      await sleeper.leave();
    }
  },
};

/** A bot alone in a night bed: what the line says then, or that the server sends none. */
export const sleepStatusLineAlone: ContractCheck = {
  name: "sleep-status-line-alone",
  withoutRuntime: true,
  exclusive: "it sets the time to night and sleeps the bot in the bed, which every lane of a shared server would see",
  fakeTickRates: [20, 10],
  fixture: { ...BED_FIXTURE, timeOfDay: 14_000, daylightCycle: true },
  async run(subject) {
    const heard = hearActionBar(subject);
    try {
      const slept = await trySleep(subject);
      assert.equal(slept.slept, true, `the bot alone could not sleep: ${slept.error ?? "no error"}`);
      await afterServerTicks(subject, ALONE_TICKS, "the server's answer to the bot alone in its bed");
      // Measured (20 and 10 tps): no count line; the other action-bar lines it heard are listed, unidentified until the next measurement names them.
      assert.deepEqual(
        heard.lines.filter((line) => line.translate === SLEEP_LINE),
        [],
        "a lone bot hears no sleep count line",
      );
      return `heard ${textOf(heard.lines)}`;
    } finally {
      heard.stop();
    }
  },
};
