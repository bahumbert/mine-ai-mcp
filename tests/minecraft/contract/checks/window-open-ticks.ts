/**
 * The server ticks from a use of a block in reach to the window it opens, for a chest, a furnace and a crafting table (20 opens each,
 * at server tick rate 20 and at 10), and a chest with a solid block above it opens no window within 100 server ticks (both rates).
 * The ticks are read from the server's own counter: the reading taken before the use, and the one taken when the window is heard,
 * less the round trip of a reading (`roundTripTicks`). The check resolves with the min, max and count of each kind for the facts file.
 */
import assert from "node:assert/strict";
import type { ContractCheck } from "../checks.ts";
import { ANSWER_WALL_MS } from "../server-answer.ts";
import { settleWithin } from "../subject.ts";
import { type Mark, markNow, restTicksSince, roundTripTicks, tickOf } from "./server-tick-marks.ts";

/** The opens measured for each kind. */
const OPENS = 20;
/** The blocked chest: no window within this many server ticks. */
const BLOCKED_TICKS = 100;

/** The bot stands at x -1.5, in reach of every cell below (2 to 2.8 blocks away). */
const POSITION = [-1.5, -60, 0.5] as const;
const CELL = {
  chest: [0, -60, 0],
  furnace: [0, -60, 2],
  crafting_table: [0, -60, -2],
} as const;
const BLOCKED_CHEST = [-4, -60, 0] as const;
const BLOCKED_ROOF = [-4, -59, 0] as const;

type Kind = keyof typeof CELL;
const KINDS: readonly Kind[] = ["chest", "furnace", "crafting_table"];

function windowOpenTicks(tickRate: 20 | 10): ContractCheck {
  return {
    name: `window-open-ticks-${tickRate}`,
    // Bare bot: our runtime manages the windows and would act on them.
    withoutRuntime: true,
    fixture: {
      cells: { "0,-60,0": "chest", "0,-60,2": "furnace", "0,-60,-2": "crafting_table", "-4,-60,0": "chest", "-4,-59,0": "stone" },
      carried: {},
      position: [...POSITION],
      tickRate,
    },
    // A rate of 10 is a setting of the whole server (`tick rate 10`), so the check runs alone on its server.
    ...(tickRate === 10 ? { exclusive: "`tick rate 10` changes the speed of the whole server, which another lane's ticks would see" } : {}),
    async run(subject) {
      const { bot } = subject;
      const rounds = await roundTripTicks(subject);
      const measured: Record<Kind, number[]> = { chest: [], furnace: [], crafting_table: [] };

      for (const kind of KINDS) {
        const cell = subject.world(CELL[kind]);
        const uses: Record<Kind, () => Promise<{ close(): void }>> = {
          chest: () => bot.openContainer(bot.blockAt(cell)!),
          furnace: () => bot.openFurnace(bot.blockAt(cell)!),
          crafting_table: async () => {
            const window = await bot.openBlock(bot.blockAt(cell)!);
            return { close: () => bot.closeWindow(window) };
          },
        };
        for (let open = 0; open < OPENS; open += 1) {
          const seen: { heard?: Mark } = {};
          const onWindow = () => void (seen.heard ??= markNow(subject));
          bot.on("windowOpen", onWindow);
          const before = markNow(subject);
          const opened = await settleWithin(subject, uses[kind](), ANSWER_WALL_MS).finally(() => bot.off("windowOpen", onWindow));
          assert.ok(opened?.value !== undefined && seen.heard !== undefined, `${kind} open ${open}: no window: ${opened?.error?.message ?? "never"}`);
          // The furnace's `close` (its window's `close`) removes its progress listener; a bare `bot.closeWindow` leaves it on.
          opened?.value?.close();
          measured[kind].push((await tickOf(subject, seen.heard)) - (await tickOf(subject, before)) - rounds);
        }
      }

      const since = markNow(subject);
      const seenBlocked = { windows: 0 };
      const onBlocked = () => void (seenBlocked.windows += 1);
      bot.on("windowOpen", onBlocked);
      let outcome = "pending";
      bot.openContainer(bot.blockAt(subject.world(BLOCKED_CHEST))!).then(
        () => void (outcome = "opened"),
        (error: Error) => void (outcome = error.message),
      );
      try {
        await restTicksSince(subject, since, BLOCKED_TICKS, `the chest under the solid block ${BLOCKED_ROOF.join(",")}`);
      } finally {
        bot.off("windowOpen", onBlocked);
      }
      assert.equal(seenBlocked.windows, 0, `a chest with a solid block above it opened a window within ${BLOCKED_TICKS} server ticks`);
      assert.equal(outcome, "pending", "the call of the blocked chest waits for a window the server does not send");

      const summary = KINDS.map((kind) => {
        const ticks = measured[kind];
        assert.ok(ticks.length >= OPENS, `${kind}: ${ticks.length} opens measured, ${OPENS} asked`);
        return `${kind} min ${Math.min(...ticks)} max ${Math.max(...ticks)} n ${ticks.length} (raw ${ticks.join(",")})`;
      });
      return `window-open ticks at ${tickRate} tps (round trip ${rounds}): ${summary.join("; ")}; the chest under a solid block: no window within ${BLOCKED_TICKS} server ticks`;
    },
  };
}

export const windowOpenTicks20 = windowOpenTicks(20);
export const windowOpenTicks10 = windowOpenTicks(10);
