// Preloaded into the real runtime-process.ts by runtime-process-store.test.ts: the bot is the shared fake, and the
// parent's message stops its store, by two thread deaths or by a query that never ends under a call limit moved on.
import mineflayer from "mineflayer";
import type { Worker } from "node:worker_threads";
import { createFakeBot, createFakeClock } from "../test-support/fake-bot/index.js";
import { SqlBotData, type SqlBotDataOpenOptions } from "../bot-data/sql-bot-data.js";
import { sleepMs } from "../utils/wall-timers.js";

const workers: Worker[] = [];
let killing = false;
let store: SqlBotData | undefined;
/** The store's call limit runs on a clock that only the parent's message moves. */
const callLimitClock = createFakeClock({ mode: "manual" });

const open = SqlBotData.open;
SqlBotData.open = async (options: SqlBotDataOpenOptions) =>
  (store = await open.call(SqlBotData, {
    ...options,
    callLimitClock,
    onWorker: (worker: Worker) => {
      workers.push(worker);
      // Bun gives a thread ended before it runs exit code 0, a running one 1, and the case asserts 1.
      if (killing) worker.once("online", () => void worker.terminate());
    },
  }));

let fakeBot: ReturnType<typeof createFakeBot>["bot"] | undefined;

mineflayer.createBot = () => {
  const { bot } = createFakeBot({ loadedColumns: [] });
  fakeBot = bot;
  queueMicrotask(() => {
    // A join the server kicks before its login (the case's `FIXTURE_JOIN_KICK`, the raw kick reason as JSON).
    const joinKick = process.env.FIXTURE_JOIN_KICK;
    if (joinKick !== undefined) {
      bot.emit("kicked", JSON.parse(joinKick), false);
      return;
    }
    bot._client.emit("login", { worldState: { hashedSeed: 1n } });
    bot.emit("spawn");
  });
  return bot;
};

/** A call the thread never returns from, then the limit moved past it. */
async function silence(): Promise<void> {
  void store!.query("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c").catch(() => {});
  // real wait: no state shows that the thread entered the query; it takes the message within milliseconds
  await sleepMs(200);
  await callLimitClock.advance(61_000, 1_000);
}

process.on("message", (message: { kind?: string; how?: "deaths" | "silence"; kick?: string | object }) => {
  if (message.kind === "ping") {
    // The case's proof that the process is still up after its report: it answers, so it has not exited.
    process.send?.({ kind: "pong" });
    return;
  }
  if (message.kind === "lose-connection") {
    // The server's end of the connection, as minecraft-protocol reports it: a kick first when the case gives one (its
    // reason is the raw text component, a JSON string or an NBT compound), then the bot's `end` with the socket's reason.
    // mineflayer types the kick reason as a string; the server's NBT compound reaches it as the object (a cast: the test's own value).
    if (message.kick !== undefined) fakeBot!.emit("kicked", message.kick as string, true);
    fakeBot!.emit("end", "socketClosed");
    return;
  }
  if (message.kind !== "stop-store") return;
  if (message.how === "silence") {
    void silence();
    return;
  }
  killing = true;
  void workers.at(-1)!.terminate();
});
