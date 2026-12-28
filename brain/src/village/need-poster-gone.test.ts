// A need whose asker is not in the game any more (spec collab-s2b-needs D4): ended once its helper has not listed it for
// as long as a helper may be gone, and what each side reads of it.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { stepSchema } from "../actions.ts";
import { newWork } from "../agent/work.ts";
import type { Body } from "../body.ts";
import { AgentRelations } from "../relations/agent-relations.ts";
import { scriptedMind, testPersona } from "../testing.ts";
import { errandOver } from "./errand.ts";
import { AYLA_DOOR, DIRK_DOOR, MINUTE, plotRow, villager, World } from "./village-fixtures.test.ts";

const CHEST = { x: 2, y: 64, z: 2, dimension: "minecraft:overworld" } as const;
const items = [{ item: "spruce_log", count: 4 }];

/** Ayla's need of 4 spruce_log, taken by Dirk who holds them; each one's status lists the other as in the game. */
function dirkHoldsForAyla() {
  const clock = createFakeClock({ mode: "manual", startMs: 1_000_000 });
  const world = new World(["Ayla", "Dirk"], clock);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR });
  ayla.memory.areas.push(plotRow(300, "home", DIRK_DOOR, "Dirk", { village: true })); // a partner of Ayla
  ayla.controller.saw(ayla.snapshot());
  dirk.controller.saw(dirk.snapshot());
  world.board.postNeed({ id: "need-1", poster: "Ayla", items, activity: "woodcutting", to: ["Dirk"], bounds: { answerMs: 2 * MINUTE, startMs: 10 * MINUTE, quietMs: 15 * MINUTE } });
  world.board.whispered("need-1", ["Dirk"]);
  world.board.takeNeed("need-1", "Dirk");
  world.board.progressNeed("need-1", 4, true);
  /** Dirk's next status, with Ayla listed or not, and the board's read of it. */
  const listsAyla = (listed: boolean) => {
    dirk.controller.saw(listed ? dirk.snapshot() : { ...dirk.snapshot(), players: [] });
    world.board.lapse();
  };
  const after = async (ms: number) => { await clock.advance(ms); world.board.lapse(); };
  const open = () => world.board.needOf("need-1");
  /** How Dirk's errand ends at its next turn. */
  const errandEnd = () => {
    const ends: [string, string][] = [];
    const work = newWork({ text: "fetch for Ayla", requester: null, purpose: "woodcutting", needErrand: { needId: "need-1", poster: "Ayla", items } });
    errandOver(dirk.controller, undefined, work, (outcome, detail) => ends.push([outcome, detail]));
    return ends;
  };
  return { world, ayla, dirk, listsAyla, after, open, errandEnd };
}

test("an asker its helper has not listed for more than two minutes ends the need, and each side reads why", async () => {
  const { ayla, listsAyla, after, open, errandEnd } = dirkHoldsForAyla();
  listsAyla(false);
  await after(2 * MINUTE);
  assert.notEqual(open(), null, "two minutes: it may still be reconnecting");
  await after(1);
  assert.equal(open(), null);
  assert.equal(ayla.told.at(-1), `You were out of the game for more than 2 min, so "Dirk" no longer fetches for you: 4 spruce_log still missing. Get them yourself.`);
  assert.deepEqual(errandEnd(), [["failed", `the ask of "Ayla" is over: they were out of the game for more than 2 min; anything you still carry for it is yours`]]);
});

test("an asker listed again within two minutes keeps the need, and a later absence is counted from its own start", async () => {
  const { listsAyla, after, open } = dirkHoldsForAyla();
  listsAyla(false);
  await after(MINUTE);
  listsAyla(true);
  await after(10 * MINUTE);
  listsAyla(false);
  await after(2 * MINUTE);
  assert.notEqual(open(), null);
  await after(1);
  assert.equal(open(), null);
});

// The helper's step may run for many minutes: its relations poll is what keeps reading who is in the game.
test("the helper's poll reads who is in the game while the need is its to fetch, so one absent status ends nothing", async () => {
  const { world, dirk, listsAyla, after, open } = dirkHoldsForAyla();
  let statusRead!: () => void;
  const read = new Promise<void>((resolve) => { statusRead = resolve; });
  const relations = new AgentRelations({
    persona: testPersona({ username: "Dirk" }), mind: scriptedMind().mind, runtime: dirk.runtime, body: {} as Body, villageBoard: world.board,
    seen: (snapshot) => { dirk.controller.saw(snapshot); statusRead(); },
    takeHandoff: () => {}, isAgent: () => true, lacks: () => [], shortOfObjective: () => [], journal: () => {}, log: () => {}, hearingRange: 32, localized: false, isOnline: () => true, waitingFrom: () => false,
  });
  const poll = () => relations.look(new Set(), new Set(), new AbortController().signal);
  listsAyla(false); // one status of the helper without the asker, as during a reconnect
  await after(MINUTE);
  assert.equal(poll(), "ticked");
  await read;
  await after(2 * MINUTE);
  assert.notEqual(open(), null);
  world.board.endNeed("need-1", "cancelled");
  assert.equal(relations.trades.busy(), false, "nothing to fetch: the poll rests");
});

test("what lies at the feet of an asker who left is still awaited, until it has despawned", async () => {
  const { world, listsAyla, after, open } = dirkHoldsForAyla();
  world.board.leftNeed(open()!, "spruce_log", 4, { count: 4, at: CHEST });
  listsAyla(false);
  await after(3 * MINUTE);
  assert.notEqual(open(), null);
  await after(2 * MINUTE + 1); // no world age was read: 5 minutes
  assert.equal(open(), null);
});

test("an asker who left with a part in its chest is told what came and where, pays for it, and may ask for the rest again", async () => {
  const { world, ayla, listsAyla, after, open } = dirkHoldsForAyla();
  world.board.storedNeed(open()!, CHEST, "spruce_log", 2);
  listsAyla(false);
  await after(2 * MINUTE + 1);
  assert.equal(open(), null);
  const form = `{"skill":"ask_help","items":[{"item":"spruce_log","count":2}],"say":"<your words>"}`;
  assert.equal(ayla.told.at(-1), `You were out of the game for more than 2 min, so "Dirk" no longer fetches for you: 2 spruce_log came (2 spruce_log of it put in your chest at 2 64 2), 2 spruce_log still missing. Get them yourself, or ask again with ${form}.`);
  assert.equal(stepSchema.safeParse(JSON.parse(form)).success, true);
  assert.deepEqual(ayla.paid, [["Dirk", ["spruce_log"]]]);
  assert.equal(world.board.endedLately("Ayla", "woodcutting", MINUTE), false);
});

test("an asker who left with all of it maybe in its chest is told of no missing item and of the uncounted deposit", async () => {
  const { world, ayla, listsAyla, after, open } = dirkHoldsForAyla();
  world.board.unsureNeed(open()!, CHEST, "spruce_log", 4);
  listsAyla(false);
  await after(2 * MINUTE + 1);
  assert.deepEqual(ayla.told.slice(-2), [
    `You were out of the game for more than 2 min, so "Dirk" no longer fetches for you.`,
    `"Dirk" may have put 4 spruce_log in your chest at 2 64 2: that deposit was not counted, so nobody has seen whether they are there.`,
  ]);
});
