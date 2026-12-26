/**
 * A dig whose finish arrives while the server holds the cell as air is never answered: a block that lands there afterwards
 * stays, and the native dig ends only when its server-tick budget does. A falling column does this to a dig whose block was
 * read before the look turned (plan 2026-12-24-r64-body T2: 80 ticks with the head covered). A block that lands between the
 * start and the finish is not measured here.
 */
import assert from "node:assert/strict";
import type { ContractCheck } from "../checks.ts";
import { afterServerTicks, answerArrivesWhileMoving, serverQuiet } from "../server-answer.ts";

const TARGET = [1, -60, 0] as const;

export const digStartedOnAir: ContractCheck = {
  name: "dig-started-on-air",
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  fixture: { cells: { [TARGET.join(",")]: "gravel" }, carried: {}, position: [0.5, -60, 0.5] },
  async run(subject) {
    const { bot } = subject;
    const target = subject.world(TARGET);
    const stale = bot.blockAt(target)!;
    const digTicks = Math.ceil(bot.digTime(stale) / 50);
    await subject.setBlock(target, "air");
    let finishSent = false;
    const write = bot._client.write;
    bot._client.write = (name: string, data: unknown) => {
      if (name === "block_dig" && (data as { status: number }).status === 2) finishSent = true;
      return write.call(bot._client, name, data as never);
    };
    let failure: unknown;
    let ended = false;
    const digging = bot.dig(stale, true).then(
      () => { ended = true; },
      (error: unknown) => { failure = error; ended = true; },
    );
    try {
      await answerArrivesWhileMoving(subject, () => finishSent || ended, () => bot.time.age, "the finish of the dig on air");
      await serverQuiet(subject, "after the finish of the dig on air");
      assert.equal(ended, false, `the dig on an air cell ended before the block landed: ${String(failure ?? "completed")}`);
      await subject.setBlock(target, "gravel");
      await afterServerTicks(subject, digTicks * 2, "the landed block under the unanswered dig");
      assert.equal(await subject.blockIs(target, "gravel"), true, "the server broke the block that landed under a dig started on air");
      await answerArrivesWhileMoving(subject, () => ended, () => bot.time.age, "the end of the unanswered dig");
      await digging;
      assert.match(String(failure), /DIG_NOT_CONFIRMED/);
    } finally {
      bot._client.write = write;
      bot.stopDigging();
    }
  },
};
