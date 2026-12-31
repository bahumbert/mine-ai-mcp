// The hungry question's rule (plan 2026-12-16-l6-food-first Task 4): when a bot hungry with no food is asked, and when the question ends.
import assert from "node:assert/strict";
import test from "node:test";
import { personaSchema } from "../persona.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { stackOf } from "../testing-foods.ts";
import { HUNGER_ASK_STEP, HUNGRY_AT_DEFAULT, hungerCause, hungerObjective, hungryAtOf, type HungerState } from "./hunger-watch.ts";
import { SituationWatch, type SituationHost, type SituationInfo, type SituationKind } from "./situations.ts";

const base = new FakeRuntime().snapshot;

/** A day snapshot of a bot at this hunger carrying these stacks; `families` of each stack as the game reports them (`stackOf`). */
function hungry(food: number, inventory: BotSnapshot["inventory"] = [], extra: Partial<BotSnapshot> = {}): BotSnapshot {
  return { ...base, food, health: 20, lastDeath: null, inventory, clock: { phase: "day", timeOfDay: 6_000, minutesUntilChange: null, sleeping: false }, ...extra };
}

/** A test persona written as its file: the parsed `wordTraits` are derived from the file's words, so the file schema never takes them. */
function personaFile(settings?: Record<string, unknown>): Record<string, unknown> {
  const { wordTraits, ...file } = testPersona();
  return settings === undefined ? file : { ...file, settings };
}

/** Only I/O is replaced: the real watch reads snapshots and records what the host is asked. `queue` makes a raise open its question, as the real host does. */
function fixture(hungryAt?: number) {
  const raised: { info: SituationInfo; snapshot: BotSnapshot }[] = [];
  const ended: { kind: SituationKind; detail: string; keepRunning: boolean | undefined }[] = [];
  const state = { busy: [] as SituationKind[], answer: null as ReturnType<SituationHost["answeringNight"]>, sleepRunning: false, gettingFood: false, covered: false };
  const persona = hungryAt === undefined ? testPersona() : personaSchema.parse(personaFile({ hungryAt }));
  const host: SituationHost = {
    persona, random: () => 0, status: async () => hungry(20),
    underCover: async () => state.covered, busy: () => state.busy, answeringNight: () => state.answer, lowHealthOpen: () => false,
    sleepRunning: () => state.sleepRunning, gettingFood: () => state.gettingFood, deciding: () => state.busy,
    raise: (info, snapshot) => { raised.push({ info, snapshot }); state.busy = [...state.busy, info.kind]; },
    end: (kind, detail, _snapshot, keepRunning) => { ended.push({ kind, detail, keepRunning }); state.busy = state.busy.filter((entry) => entry !== kind); },
  };
  const watch = new SituationWatch(host);
  /** The question was answered and its choice has finished: it leaves the host, the mark stays. */
  const answered = () => { watch.hungerAnswered(); state.busy = state.busy.filter((kind) => kind !== "hungry"); };
  /** The question ended with no answer (a stop, the work changed): it leaves the host, the mark must go. */
  const lost = () => { state.busy = state.busy.filter((kind) => kind !== "hungry"); };
  return { watch, raised, ended, state, answered, lost };
}

const count = (f: ReturnType<typeof fixture>) => f.raised.filter(({ info }) => info.kind === "hungry").length;

test("the hungry bar: 7 is no question, 6 with nothing carried is one (default 6)", async () => {
  assert.equal(HUNGRY_AT_DEFAULT, 6);
  const f = fixture();
  await f.watch.observe(hungry(7));
  assert.equal(count(f), 0);
  await f.watch.observe(hungry(6));
  assert.equal(count(f), 1);
  assert.equal(f.raised[0]!.info.kind, "hungry");
  assert.equal(f.raised[0]!.info.food, 6);
});

test("food carried is no hunger: an apple, raw beef; only rotten flesh is no food", async () => {
  const apple = fixture();
  await apple.watch.observe(hungry(6, [stackOf("apple", 1)]));
  assert.equal(count(apple), 0);
  const raw = fixture();
  await raw.watch.observe(hungry(6, [stackOf("beef", 1)]));
  assert.equal(count(raw), 0);
  const rotten = fixture();
  await rotten.watch.observe(hungry(6, [stackOf("rotten_flesh", 4), stackOf("oak_log", 8)]));
  assert.equal(count(rotten), 1);
});

test("asked once, then again each 3 points lower: 6 once, 5 and 4 no, 3 yes, 0 yes", async () => {
  assert.equal(HUNGER_ASK_STEP, 3);
  const f = fixture();
  await f.watch.observe(hungry(6));
  assert.equal(count(f), 1);
  f.answered();
  for (const food of [6, 5, 4]) { await f.watch.observe(hungry(food)); assert.equal(count(f), 1, `at ${food}`); }
  await f.watch.observe(hungry(3));
  assert.equal(count(f), 2);
  f.answered();
  for (const food of [2, 1]) { await f.watch.observe(hungry(food)); assert.equal(count(f), 2, `at ${food}`); }
  await f.watch.observe(hungry(0));
  assert.equal(count(f), 3);
});

test("a bot fed above the bar is asked again at the next fall; so is a bot that carried food in between", async () => {
  const fed = fixture();
  await fed.watch.observe(hungry(6));
  fed.answered();
  await fed.watch.observe(hungry(8));
  await fed.watch.observe(hungry(6));
  assert.equal(count(fed), 2, "8 then 6 again");
  const carried = fixture();
  await carried.watch.observe(hungry(6));
  carried.answered();
  await carried.watch.observe(hungry(5, [stackOf("bread", 2)]));
  await carried.watch.observe(hungry(5));
  assert.equal(count(carried), 2, "food carried and eaten up: a new fall");
});

test("a death resets the mark: the respawned bot at the same hunger is asked again", async () => {
  const f = fixture();
  await f.watch.observe(hungry(6));
  f.answered();
  await f.watch.observe(hungry(6));
  assert.equal(count(f), 1);
  const death = { dimension: "overworld", position: { x: 0, y: 64, z: 0 }, observedAt: "death-1", minutesAgo: 1, cause: "Starved", worldTicksAgo: null, carried: null };
  await f.watch.observe(hungry(20, [], { lastDeath: null }));
  await f.watch.observe(hungry(6, [], { lastDeath: death }));
  f.state.busy = f.state.busy.filter((kind) => kind !== "respawn");
  await f.watch.observe(hungry(6, [], { lastDeath: death }));
  assert.equal(count(f), 2);
});

test("hungryAt 0 asks only at food 0; hungryAt 12 asks at 12, and its schema bounds are 0 and 12", async () => {
  const zero = fixture(0);
  await zero.watch.observe(hungry(1));
  assert.equal(count(zero), 0);
  await zero.watch.observe(hungry(0));
  assert.equal(count(zero), 1);
  const twelve = fixture(12);
  await twelve.watch.observe(hungry(13));
  assert.equal(count(twelve), 0);
  await twelve.watch.observe(hungry(12));
  assert.equal(count(twelve), 1);
  const schema = (hungryAt: number) => personaSchema.safeParse(personaFile({ hungryAt })).success;
  assert.deepEqual([schema(-1), schema(0), schema(12), schema(13), schema(6.5)], [false, true, true, false, false]);
  assert.equal(hungryAtOf(testPersona()), 6, "a persona that sets none");
  assert.equal(hungryAtOf(personaSchema.parse(personaFile({ hungryAt: 9 }))), 9);
});

test("a question that was stopped or whose work changed is asked again at the next observation; a carry-on is not", async () => {
  const lostOne = fixture();
  await lostOne.watch.observe(hungry(6));
  lostOne.lost();
  await lostOne.watch.observe(hungry(6));
  assert.equal(count(lostOne), 2, "no answer: asked again");
  const carriedOn = fixture();
  await carriedOn.watch.observe(hungry(6));
  carriedOn.answered();
  await carriedOn.watch.observe(hungry(6));
  assert.equal(count(carriedOn), 1, "answered carry on: not again until 3 points lower");
  const lowerLost = fixture();
  await lowerLost.watch.observe(hungry(6));
  lowerLost.answered();
  await lowerLost.watch.observe(hungry(3));
  lowerLost.lost();
  await lowerLost.watch.observe(hungry(3));
  assert.equal(count(lowerLost), 3, "a lost second question gives back the mark of the first, so 3 asks again");
  await lowerLost.watch.observe(hungry(3));
  assert.equal(count(lowerLost), 3, "and a question open now is not raised twice");
});

test("no question without health, and none from a status that cannot tell what is carried", async () => {
  const dead = fixture();
  await dead.watch.observe(hungry(2, [], { health: 0 }));
  assert.equal(count(dead), 0);
  const older = fixture();
  await older.watch.observe(hungry(2, [{ name: "oak_log", count: 4, durability: null }]));
  assert.equal(count(older), 0, "a stack with no families: never");
  const empty = fixture();
  await empty.watch.observe(hungry(2, []));
  assert.equal(count(empty), 1, "an empty inventory has nothing to be told apart");
});

test("a due question waits while another one is asked, a night is answered, a sleep runs, the bot sleeps or a step already gets food, and stays due", async () => {
  const waits: [string, (f: ReturnType<typeof fixture>) => void, (f: ReturnType<typeof fixture>) => void][] = [
    ["another situation is open", (f) => { f.state.busy = ["respawn"]; }, (f) => { f.state.busy = []; }],
    ["the night is answered", (f) => { f.state.answer = "night"; }, (f) => { f.state.answer = null; }],
  ];
  for (const [name, hold, release] of waits) {
    const f = fixture();
    hold(f);
    await f.watch.observe(hungry(4));
    assert.equal(count(f), 0, name);
    release(f);
    await f.watch.observe(hungry(4));
    assert.equal(count(f), 1, `${name}: raised once it clears`);
  }
  const asleep = fixture();
  await asleep.watch.observe(hungry(4, [], { clock: { phase: "day", timeOfDay: 6_000, minutesUntilChange: null, sleeping: true } }));
  assert.equal(count(asleep), 0, "asleep");
  await asleep.watch.observe(hungry(4));
  assert.equal(count(asleep), 1, "awake");
});

test("a night due and not yet asked goes first; the hungry question follows once the night was raised", async () => {
  const f = fixture();
  await f.watch.observe(hungry(20, [], { clock: { phase: "day", timeOfDay: 11_000, minutesUntilChange: null, sleeping: false } }));
  const night = hungry(4, [], { clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: null, sleeping: false } });
  await f.watch.observe(night);
  assert.deepEqual(f.raised.map(({ info }) => info.kind), ["night"], "the night in the same snapshot first");
  f.state.busy = [];
  await f.watch.observe(night);
  assert.deepEqual(f.raised.map(({ info }) => info.kind), ["night", "hungry"], "the night was raised: the hungry question follows");
});

test("an open question ends, its running step uncut, when food is carried again or hunger is above the bar; and ends cut at a death", async () => {
  const carried = fixture();
  await carried.watch.observe(hungry(4));
  await carried.watch.observe(hungry(4, [stackOf("cooked_beef", 2)]));
  assert.deepEqual(carried.ended.map(({ kind, detail }) => [kind, detail]), [["hungry", "food carried again"]], "the step it chose being left running is asserted at the host");
  const fed = fixture();
  await fed.watch.observe(hungry(4));
  await fed.watch.observe(hungry(9));
  assert.deepEqual(fed.ended, [{ kind: "hungry", detail: "no longer hungry", keepRunning: true }]);
  const still = fixture();
  await still.watch.observe(hungry(4));
  await still.watch.observe(hungry(2));
  assert.deepEqual(still.ended, [], "still hungry: the question stays open and is not raised twice");
  assert.equal(count(still), 1);
  const died = fixture();
  await died.watch.observe(hungry(4));
  const death = { dimension: "overworld", position: { x: 0, y: 64, z: 0 }, observedAt: "death-1", minutesAgo: 1, cause: "Starved", worldTicksAgo: null, carried: null };
  await died.watch.observe(hungry(20, [], { lastDeath: null }));
  died.ended.length = 0;
  died.state.busy = ["hungry"];
  await died.watch.observe(hungry(20, [], { lastDeath: death }));
  assert.deepEqual(died.ended.filter(({ kind }) => kind === "hungry"), [{ kind: "hungry", detail: "died", keepRunning: undefined }]);
});

test("the cause and the objective say the hunger and that no food is carried, and leave the decision to the model", () => {
  const state: HungerState = { food: 4 };
  assert.equal(hungerCause(state), "You are hungry (4/20) and carry no food");
  assert.equal(hungerObjective(state), "you are hungry (4/20) with no food: decide what to do now");
});
