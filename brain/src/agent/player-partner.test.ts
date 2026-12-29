// A socialising objective goes to the player the bot could invite to its land, when in view, though they said nothing lately.
import assert from "node:assert/strict";
import test from "node:test";
import { newRelation } from "../relations/record.ts";
import { memoryNote } from "../memory.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { VillageBoard } from "../village/board.ts";
import { homeAt } from "../village/village-fixtures.test.ts";
import { clockUntil, journaledAgent, noChanceTalkSettings, onClock, others, talkOptions, type Scope } from "./agent-fixtures.test.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";

const DOOR = { x: 0, y: 64, z: 0 };

/** Ayla with a signed home, running; Vex stands near, Steve farther off and silent. Its first goal is to talk with Steve. */
async function host(clock: FakeClock, scope: Scope, steve: { readonly score: number; readonly inView?: boolean }) {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [
    { username: "Vex", position: { x: 2, y: 64, z: 0 } },
    { username: "Steve", position: steve.inView === false ? null : { x: 6, y: 64, z: 0 } },
  ] };
  runtime.seedLand({ home: DOOR, owner: "Ayla" });
  runtime.notes.push(memoryNote({ kind: "home", home: homeAt(DOOR) }), memoryNote({ kind: "relation", relation: newRelation("Steve", Date.now(), steve.score) }));
  const logs: string[] = [];
  const bot = journaledAgent(scope, runtime, { goal: "Make a good life here.", settings: noChanceTalkSettings() }, {
    ...talkOptions({ otherAgents: others("Vex") }), villageBoard: board, log: (line) => logs.push(line),
  });
  bot.planner.reply({ objective: "go and talk with Steve about living beside me", for: "socialising" }, { objective: "rest a while" });
  bot.chat.reply({ open: false, to: [], topic: "", length: "short", say: "" });
  await clockUntil(clock, () => bot.chat.requests.length > 0);
  const opening = bot.chat.requests[0]?.[1]?.content ?? "";
  return { ...bot, logs, opening };
}

test("a silent friend player named by the objective is talked to though a bot stands nearer", onClock(async (clock, scope) => {
  const { opening, logs } = await host(clock, scope, { score: 70 });
  assert.match(opening, /Steve/u, logs.join("\n"));
  assert.doesNotMatch(opening, /Vex/u, "the opening is to Steve alone");
}));

for (const [name, steve] of [["a player who is no friend", { score: 0 }], ["a friend player out of view", { score: 70, inView: false }]] as const) {
  test(`${name}, silent, is not added: the bot in view is talked to`, onClock(async (clock, scope) => {
    const { opening, logs } = await host(clock, scope, steve);
    assert.match(opening, /Vex/u, logs.join("\n"));
  }));
}

test("the friend band used here is the persona's", () => {
  assert.ok(testPersona().settings.relations.score.bands.friend <= 70);
});
