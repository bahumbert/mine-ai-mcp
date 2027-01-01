// The offer of a chest to a bot that lacks an item (plan 2026-12-23-collab-s2a-chests Task 12, spec D6): when it is made, whose
// house it names, what it says of an ask that ended, and that the goal call reads the claims from the database.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { OwnedBox } from "#src/world/chest-owner.js";
import type { SqlBotData } from "../../../src/bot-data/sql-bot-data.js";
import { temporaryBotData } from "../../../src/test-support/bot-data.js";
import { others } from "../agent/agent-fixtures.test.ts";
import { AgentMemory } from "../agent/agent-memory.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { chestOfferFor, prepareGoalInput } from "../agent/goal-input.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { type Box, claimOn, runtimeOver } from "../chest-claims-testing.ts";
import { personaSkills, type Persona } from "../persona.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { plotRow } from "../village/village-fixtures.test.ts";
import { ChestAsks } from "./chest-asks.ts";
import { ChestBoard } from "./chest-board.ts";

const NOW = 1_000_000;
const MINUTE_MS = 60_000;
/** What is lacked, by item name: the needs list's names and the house shortfall's (no count is known for a need). */
const BREAD = ["bread"];
const THREE_BREAD = [{ item: "bread", count: 3 }];
const CLAIMED = "2026-12-23T10:00:00.000Z";

/** A claim of `owner` whose room is `x` blocks from the bot at the origin; `own` marks the bot's own. */
function claim(owner: string, x: number, own = false): OwnedBox {
  const box: Box = { min: { x: x - 1, y: 63, z: -1 }, max: { x: x + 1, y: 66, z: 1 } };
  return { owner, kind: "structure", own, claimedAt: CLAIMED, min: box.min, max: box.max, door: { x, y: 64, z: 0 } };
}

/** Theo's side of a chest board where Ayla and Bo are local bots of this brain (Cy is not). */
function setup(overrides: { isOnline?: () => boolean; grantMinutes?: number } = {}) {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of ["Ayla", "Bo", "Theo"]) board.join(name);
  const runtime = new FakeRuntime();
  const time = { at: NOW };
  const chests = new ChestAsks({
    self: "Theo", board, runtime, grantMinutes: overrides.grantMinutes ?? 10, now: () => time.at, isOnline: overrides.isOnline ?? (() => true), score: async () => {}, log: () => {},
  });
  const snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 } };
  return { board, runtime, time, chests, snapshot };
}

test("no offer when nothing is lacked, or when no house is known", () => {
  const h = setup();
  assert.equal(h.chests.offer([claim("Ayla", 5)], h.snapshot, []), undefined, "nothing lacked");
  assert.equal(h.chests.offer([], h.snapshot, BREAD), undefined, "no house known");
  assert.equal(h.chests.offer([claim("Theo", 1, true)], h.snapshot, BREAD), undefined, "only the bot's own house");
});

test("no offer while an ask of mine waits, and none while a loan is open", () => {
  const h = setup();
  h.board.post({ owner: "Ayla", asker: "Theo", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
  assert.equal(h.chests.offer([claim("Bo", 5)], h.snapshot, BREAD), undefined, "an ask waiting");
  h.board.answer("Ayla", "Theo", { lend: "yes", places: [] }, h.time.at);
  assert.equal(h.chests.offer([claim("Bo", 5)], h.snapshot, BREAD), undefined, "a loan open");
  h.time.at += 10 * MINUTE_MS;
  assert.deepEqual(h.chests.offer([claim("Bo", 5)], h.snapshot, BREAD)?.owner, "Bo", "the loan's grant is over: the offer is back");
});

test("no offer to an owner that is offline, or for a house whose claim is of no bot of this brain", () => {
  assert.equal(setup({ isOnline: () => false }).chests.offer([claim("Ayla", 5)], setup().snapshot, BREAD), undefined, "owner offline");
  const h = setup();
  assert.equal(h.chests.offer([claim("Cy", 5)], h.snapshot, BREAD), undefined, "Cy claims a house but is not a bot of this brain");
});

test("a player in the game who claims a house is offered as an owner to ask; a bot of the brain's list that is not on its board is not (spec D10)", () => {
  const runtime = new FakeRuntime();
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Theo");
  const offered = (isAgent: (name: string) => boolean, online = true) => new ChestAsks({
    self: "Theo", board, runtime, grantMinutes: 10, now: () => NOW, isOnline: () => online, isAgent, score: async () => {}, log: () => {},
  }).offer([claim("Cy", 5)], { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 } }, BREAD);
  assert.deepEqual(offered(() => false), { owner: "Cy", lacked: BREAD });
  assert.equal(offered(() => true), undefined, "Cy is a bot the brain knows: not one this brain's bot can ask");
  assert.equal(offered(() => false, false), undefined, "a player who is not in the game");
});

/** The line that says who can be asked (plan 2026-12-29-ask-on-order Task 1), `names` as it quotes and joins them. */
const askable = (names: string) => `you can ask ${names} for items from their chest by whisper, at any distance (no walk there); after their yes, get_items takes them from that chest`;

test("who can be asked: at most three owners, the nearest claim first, each once, never the bot's own box", () => {
  const h = setup();
  for (const name of ["Cid", "Dana", "Eve"]) h.board.join(name);
  const claims = [claim("Dana", 30), claim("Theo", 1, true), claim("Bo", 5), claim("Ayla", 50), claim("Eve", 40), claim("Ayla", 9), claim("Cid", 60)];
  assert.equal(h.chests.askableLine(claims, h.snapshot), askable(`"Bo", "Ayla" or "Dana"`), "Ayla by its house at 9, not the one at 50; Eve is the fourth");
  assert.equal(h.chests.askableLine([claim("Bo", 9), claim("Ayla", 5)], h.snapshot), askable(`"Ayla" or "Bo"`));
  assert.equal(h.chests.askableLine([claim("Bo", 5)], h.snapshot), askable(`"Bo"`));
  assert.equal(h.chests.askableLine([claim("Theo", 1, true)], h.snapshot), undefined, "only the bot's own");
  assert.equal(h.chests.askableLine([], h.snapshot), undefined, "no house known");
});

test("who can be asked is who ask_chest accepts: in the game, a bot of the board or a player", () => {
  const runtime = new FakeRuntime();
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Theo");
  const line = (isAgent?: (name: string) => boolean, online = true) => new ChestAsks({
    self: "Theo", board, runtime, grantMinutes: 10, now: () => NOW, isOnline: () => online, ...(isAgent !== undefined && { isAgent }), score: async () => {}, log: () => {},
  }).askableLine([claim("Cy", 5)], { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 } });
  assert.equal(line(() => false), askable(`"Cy"`), "a player");
  assert.equal(line(() => false, false), undefined, "not in the game");
  assert.equal(line(() => true), undefined, "a bot the brain lists that is not on its board");
  assert.equal(line(), undefined, "no list of the brain's bots: only bots of the board");
});

test("who can be asked leaves out an owner whose ask of mine still waits, and no other; it is back once the ask ran out", () => {
  const h = setup();
  const claims = [claim("Ayla", 9), claim("Bo", 5)];
  h.board.post({ owner: "Bo", asker: "Theo", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
  assert.equal(h.chests.askableLine(claims, h.snapshot), askable(`"Ayla"`));
  assert.equal(h.chests.askableLine([claim("Bo", 5)], h.snapshot), undefined, "nobody else: no line");
  h.time.at += 2 * MINUTE_MS;
  assert.equal(h.chests.askableLine(claims, h.snapshot), askable(`"Bo" or "Ayla"`), "unanswered: Bo can be asked again");
});

test("who can be asked leaves out an owner that lends me nothing, a stranger's no, for as long as the offer says so; any other no and a loan leave it in", () => {
  const rows = [
    { answer: { lend: "no" as const, why: "stranger" as const }, named: false },
    { answer: { lend: "no" as const, why: "limit" as const }, named: true },
    { answer: { lend: "no" as const }, named: true },
    { answer: { lend: "yes" as const, places: [] }, named: true },
  ];
  for (const { answer, named } of rows) {
    const h = setup();
    h.board.post({ owner: "Bo", asker: "Theo", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
    h.board.answer("Bo", "Theo", answer, h.time.at);
    assert.equal(h.chests.askableLine([claim("Bo", 5)], h.snapshot), named ? askable(`"Bo"`) : undefined, JSON.stringify(answer));
    h.time.at += 10 * MINUTE_MS;
    assert.equal(h.chests.askableLine([claim("Bo", 5)], h.snapshot), askable(`"Bo"`), "after the grant's minutes");
  }
});

test("as asker, a bot of the board I asked is shown no \"lent\": it answers on the board", async () => {
  const h = setup();
  h.board.post({ owner: "Bo", asker: "Theo", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
  assert.deepEqual(await h.chests.shown("Bo", h.snapshot), {}, "my ask waits");
  h.board.answer("Bo", "Theo", { lend: "yes", places: [] }, h.time.at);
  assert.deepEqual(await h.chests.shown("Bo", h.snapshot), {}, "their loan is open");
});

test("one offer names the owner of the nearest house that is not the bot's own, with what is lacked", () => {
  const h = setup();
  // Bo's house is neither the first nor the last askable claim: a choice of the first or of the last askable one fails here.
  const offer = h.chests.offer([claim("Ayla", 50), claim("Theo", 1, true), claim("Bo", 5), claim("Ayla", 9)], h.snapshot, BREAD);
  assert.deepEqual(offer, { owner: "Bo", lacked: BREAD }, "Bo's house at 5 blocks, Ayla's at 9 and 50, the bot's own at 1 is not offered");
});

test("an ask of mine that ended is told in the offer with its minutes: refused 4 min ago, or no answer 3 min ago; a refusal 10 min old is not", () => {
  // Each row: the owner's answer (none: nobody answered in time), the minutes since the ask, and what the offer says.
  const rows = [
    { answer: "no" as const, minutes: 4, ended: { minutesAgo: 4, state: "refused" as const } },
    { answer: undefined, minutes: 3, ended: { minutesAgo: 3, state: "no answer" as const } },
  ];
  for (const row of rows) {
    const h = setup();
    h.board.post({ owner: "Bo", asker: "Theo", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
    h.chests.heard(h.board.ask("Bo", "Theo")); // Bo read it: its silence is "no answer"
    if (row.answer !== undefined) h.board.answer("Bo", "Theo", { lend: row.answer }, h.time.at);
    h.time.at += row.minutes * MINUTE_MS;
    assert.deepEqual(h.chests.offer([claim("Bo", 5)], h.snapshot, BREAD), { owner: "Bo", lacked: BREAD, ended: row.ended });
  }
  const h = setup();
  h.board.post({ owner: "Bo", asker: "Theo", items: THREE_BREAD, say: "Bread?", postedAt: h.time.at, dimension: "overworld" });
  h.board.answer("Bo", "Theo", { lend: "no" }, h.time.at);
  h.time.at += 10 * MINUTE_MS;
  assert.deepEqual(h.chests.offer([claim("Bo", 5)], h.snapshot, BREAD), { owner: "Bo", lacked: BREAD }, "10 min is the grant's end: not said");
});

/** A row of `observed_claims`: `owner`'s room `x` blocks from the bot at the origin, its door at `x` 64 0. */
const claimRow = (owner: string, x: number) => [owner, "structure", x - 1, 63, -1, x + 1, 66, 1, x, 64, 0, CLAIMED];

test("the warehouse's sign is in its builder's name but is no member's house: the offer names the house behind it", async () => {
  const h = setup();
  h.runtime.queryBotData = async (sql) => (sql.includes("FROM observed_claims") ? [claimRow("Ayla", 5), claimRow("Bo", 20)] : []);
  const memory = { areas: [plotRow(60, "warehouse", { x: 5, y: 64, z: 0 }, "Ayla", { village: true })] };
  const offer = await chestOfferFor({ chests: h.chests, runtime: h.runtime, self: "Theo", memory }, h.snapshot, BREAD);
  assert.deepEqual(offer, { owner: "Bo", lacked: BREAD });
});

test("with the chests relation off there is no offer to make", async () => {
  const runtime = new FakeRuntime();
  assert.equal(await chestOfferFor({ chests: null, runtime, self: "Theo", memory: { areas: [] } }, runtime.snapshot, BREAD), undefined);
});

test("a house whose sign Theo placed for Ayla gives Theo the offer, read from the database at the first goal call", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  // Ayla's house, its door two blocks from the bot; Theo placed its sign for her, so the claim is Ayla's (own is false for Theo).
  claimOn(data, "Ayla", { min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 } }, { x: 2, y: 64, z: 0 });
  // The sign's placer is Theo (`observed_signs.placed_by_bot_id`): the owner line still decides `own` (spec 2026-12-23 D6), so the offer stands.
  data.transaction((database) =>
    database.prepare("INSERT INTO observed_signs (sign_key, dimension, block_x, block_y, block_z, block_name, front_json, back_json, placed_by_bot_id, observed_at) VALUES ('overworld|2|64|0', 'overworld', 2, 64, 0, 'oak_sign', '[\"Ayla\",\"\",\"\",\"\"]', '[\"\",\"\",\"\",\"\"]', 'Theo', 'now')").run(),
  );
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Ayla");
  board.join("Theo");
  const chests = new ChestAsks({ self: "Theo", board, runtime: runtimeOver(data), grantMinutes: 10, now: () => NOW, isOnline: () => true, score: async () => {}, log: () => {} });
  const offer = await chestOfferFor({ chests, runtime: runtimeOver(data), self: "Theo", memory: { areas: [] } }, new FakeRuntime().snapshot, BREAD);
  assert.deepEqual(offer, { owner: "Ayla", lacked: BREAD });
});

/** One goal call of a bot that lacks bread (or `lacking`), its chest board and claims read from `data` (no claim read before the call). */
function goalCall(data: SqlBotData, persona: Persona, chests: ChestAsks | null, lacking: readonly string[] = BREAD) {
  const runtime = runtimeOver(data);
  const log = () => {};
  const options = { runtime, persona, mind: scriptedMind().mind, otherAgents: others(), log };
  const memory = new AgentMemory(options, new Body(runtime, log, INSTANT_TYPING));
  const source = { memory, facts: new GameFacts(runtime, log), runtime, style: undefined, log, self: persona.username, chests, lacking: () => lacking };
  return prepareGoalInput(source, new FakeRuntime().snapshot, persona, () => 0.5);
}

// What the code does now, no spec decides it: the offer is made of the needs list and of what a standing house lacks, and with no home standing the house gives nothing.
test("a bot with no home beside another's house gets no chest offer while its needs list is empty, and with bread on the list the offer names bread alone, no part of a house (the join of main's house materials and the collaboration track's chest offer)", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  claimOn(data, "Ayla", { min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 } }, { x: 2, y: 64, z: 0 });
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Ayla");
  board.join("Theo");
  const chests = new ChestAsks({ self: "Theo", board, runtime: runtimeOver(data), grantMinutes: 10, now: () => NOW, isOnline: () => true, score: async () => {}, log: () => {} });
  const theo = testPersona({ id: "Theo", username: "Theo", displayName: "Theo" });
  const lacked = async (lacking?: readonly string[]) => (await goalCall(data, theo, chests, lacking)).opportunities.flatMap((hint) => (hint.text.startsWith("you lack") ? [hint.text.slice(0, hint.text.indexOf(":"))] : []));
  assert.deepEqual(await lacked([]), []);
  assert.deepEqual(await lacked(), ["you lack bread"]);
});

test("the goal call carries the offer of a house read from the database; a persona without ask_chest or get_items, or no chest relation, gets none",async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  claimOn(data, "Ayla", { min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 } }, { x: 2, y: 64, z: 0 });
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Ayla");
  board.join("Theo");
  const chests = new ChestAsks({ self: "Theo", board, runtime: runtimeOver(data), grantMinutes: 10, now: () => NOW, isOnline: () => true, score: async () => {}, log: () => {} });
  const lines = (hints: readonly { readonly text: string }[]) => hints.map((hint) => hint.text).filter((text) => text.startsWith("you lack"));
  // The bot is Theo (the board's self): Ayla's house is the one near, so it is not Theo's own.
  const theo = { id: "Theo", username: "Theo", displayName: "Theo" };
  const offered = await goalCall(data, testPersona(theo), chests);
  const [offer, ...more] = lines(offered.opportunities);
  assert.ok(offer?.startsWith(`you lack bread: "Ayla" has a house near: you can ask them for items`) && more.length === 0, String(offer));
  const cannotAsk = testPersona({ ...theo, skills: personaSkills(testPersona()).filter((skill) => skill !== "ask_chest") });
  const withoutAsk = await goalCall(data, cannotAsk, chests);
  const withoutRelation = await goalCall(data, testPersona(theo), null);
  assert.deepEqual(lines(withoutAsk.opportunities), [], "no ask_chest in the persona's skills: no offer");
  assert.deepEqual(withoutAsk.opportunities, withoutRelation.opportunities, "the same goal hints as with the chest relation off");
  const cannotTake = testPersona({ ...theo, skills: personaSkills(testPersona()).filter((skill) => skill !== "get_items") });
  assert.deepEqual(lines((await goalCall(data, cannotTake, chests)).opportunities), [], "no get_items: the offer would name a tool the bot cannot use");
});
