// Tests of the village controller's offer (collaboration S1, spec D3-D4): what each side is shown, the answers, the
// refusal, the goal facts and the answer-only rule.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { GameFacts } from "../agent/game-facts.ts";
import { memoryNote, recall } from "../memory.ts";
import type { ChatDecision } from "../mind.ts";
import type { Preferences } from "../persona.ts";
import type { Position, ProtectedArea } from "../runtime-client.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { answerOnly } from "./controller.ts";
import { createHelpHost } from "./errand.ts";
import type { NeedDraft, NeedEnd } from "./need.ts";
import { agreed, AYLA_DOOR, DIM, DIRK_DOOR, friends, homeAt, journaled, MINUTE, plotRow, proposed, talk, villager, World, type Villager } from "./village-fixtures.test.ts";

test("chatInput offers the village to the best friend only: not the second friend, not a player outside the board", () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70, Tom: 65 } });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR });
  villager(world, "Tom");
  dirk.controller.told(["Ayla"]); // the line being answered was told with Dirk's card
  const offered = ayla.controller.chatInput("Dirk", ayla.snapshot());
  assert.equal(offered?.offered, false);
  assert.match(offered!.facts, /^Living together with Dirk: their land: home, 0 farms, 0 pens, \d+ blocks away\. Yours: home, 0 farms, 0 pens\./u);
  assert.equal(ayla.controller.chatInput("Tom", ayla.snapshot()), undefined);
  assert.equal(ayla.controller.chatInput("Steve", ayla.snapshot()), undefined);
});

test("the facts line says it can be proposed only while no proposal is open: not to the proposer, the one asked, or a pair that agreed", async () => {
  const { world, ayla, dirk } = friends();
  dirk.controller.told(["Ayla"]);
  const open = `Members share farms; each keeps its own house. No proposal between you is open: your line can propose it, with "village" "propose".`;
  const before = ayla.controller.chatInput("Dirk", ayla.snapshot())!.facts;
  assert.ok(before.endsWith(open), before);
  proposed(world, ayla, dirk);
  for (const seen of [ayla.controller.chatInput("Dirk", ayla.snapshot()), dirk.controller.chatInput("Ayla", dirk.snapshot())]) {
    assert.match(seen!.facts, /^Living together with /u);
    assert.doesNotMatch(seen!.facts, /can propose it/u);
  }
  await dirk.controller.answer(talk({ action: "accept" }), "Ayla", dirk.controller.chatInput("Ayla", dirk.snapshot())?.seenOfferId, dirk.snapshot());
  assert.doesNotMatch(ayla.controller.chatInput("Dirk", ayla.snapshot())!.facts, /can propose it/u);
});

test("the facts line stays true for the bot that refused: it claims no open proposal, not that none was ever made", async () => {
  const { world, ayla, dirk } = friends();
  const { seen } = proposed(world, ayla, dirk);
  await dirk.controller.answer(talk({ action: "refuse" }, "No."), "Ayla", seen?.seenOfferId, dirk.snapshot());
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  const facts = dirk.controller.chatInput("Ayla", dirk.snapshot())!.facts;
  assert.ok(facts.endsWith(`No proposal between you is open: your line can propose it, with "village" "propose".`), facts);
});

test("two friends at the same shown score are a tie, broken by the nearer home, not by the drift of their records", () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70.2, Tom: 69.8 } });
  const dirk = villager(world, "Dirk", { door: { x: 200, y: 64, z: 0 } });
  const tom = villager(world, "Tom", { door: DIRK_DOOR });
  dirk.controller.told(["Ayla"]);
  tom.controller.told(["Ayla"]);
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { offered: { partner: "Tom" } });
});

test("a proposal posts the offer with the proposer's facts and the partner sees it open, with the mover, the id and the feeling hint", () => {
  const { world, ayla, dirk } = friends();
  const { said, offer, seen } = proposed(world, ayla, dirk);
  assert.deepEqual(said, { say: "Let us do that.", whisper: true });
  assert.equal(offer?.mover, "partner");
  assert.deepEqual(offer?.proposerFacts, { signedHome: true, members: 0, pending: false, member: false, partnerIsBest: true, plots: 0, home: "real" });
  assert.equal(seen?.offered, true);
  assert.equal(seen?.proposer, "Ayla");
  assert.equal(seen?.mover, "me");
  assert.equal(seen?.seenOfferId, offer?.id);
  assert.equal(seen?.hint, "You feel like accepting: you count Ayla a friend.");
  assert.deepEqual(journaled(ayla), ["proposed"]);
  assert.equal(dirk.controller.proposedToMe("Ayla"), true);
  assert.equal(ayla.controller.proposedToMe("Dirk"), false);
});

for (const [rating, hint] of [[59.6, "You feel like accepting: you count Ayla a friend."], [-19.6, "You do not feel like accepting: you dislike Ayla."]] as const) {
  test(`the hint at ${rating} is read on the rounded score`, () => {
    const rates: Record<string, number> = { Ayla: 70 };
    const { world, ayla, dirk } = friends({ dirk: { door: DIRK_DOOR, rates } });
    proposed(world, ayla, dirk, "me");
    rates.Ayla = rating;
    assert.equal(dirk.controller.chatInput("Ayla", dirk.snapshot())?.hint, hint);
  });
}

test("a proposal that names no mover moves the side with less, stated by the facts line", () => {
  const { world, ayla, dirk } = friends({ ayla: { plots: [{ kind: "farm", centre: { x: 0, y: 64, z: 17 } }] } });
  const facts = ayla.controller.chatInput("Dirk", ayla.snapshot())!.facts;
  assert.match(facts, /By default the one with less moves: Dirk\./u);
  ayla.controller.speaking(talk({ action: "propose" }), "Dirk", undefined, ayla.snapshot());
  assert.equal(world.board.offerBetween("Ayla", "Dirk")?.mover, "partner");
  assert.equal(dirk.controller.chatInput("Ayla", dirk.snapshot())?.mover, "me");
});

test("a held return posts no offer and leaves an open offer as it is", () => {
  const { world, ayla, dirk } = friends();
  assert.deepEqual(ayla.controller.speaking(talk({ action: "propose" }, ""), "Dirk", undefined, ayla.snapshot()), { say: "", whisper: false });
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  proposed(world, ayla, dirk);
  assert.deepEqual(ayla.controller.speaking(talk({ action: "cancel" }, "  "), "Dirk", undefined, ayla.snapshot()), { say: "  ", whisper: false });
  assert.notEqual(world.board.offerBetween("Ayla", "Dirk"), null);
});

test("a second proposal is answered: the second proposer is told to answer the first", () => {
  const { world, ayla, dirk } = friends();
  proposed(world, ayla, dirk);
  const said = dirk.controller.speaking(talk({ action: "propose" }), "Ayla", undefined, dirk.snapshot());
  assert.deepEqual(said, { say: "Let us do that.", whisper: true });
  assert.deepEqual(dirk.told, ["Ayla already proposed living together: answer with \"village\" \"accept\" or \"refuse\"."]);
  assert.equal(world.board.offerBetween("Ayla", "Dirk")?.proposer, "Ayla");
});

test("a partner that counts another closer is never asked: the line is not sent, the proposer is told and keeps it as a refusal", () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70 } });
  villager(world, "Dirk", { door: DIRK_DOOR, rates: { Ayla: 65, Tom: 80 } });
  villager(world, "Tom");
  const said = ayla.controller.speaking(talk({ action: "propose", mover: "them" }), "Dirk", undefined, ayla.snapshot());
  assert.equal(said.say, "");
  assert.deepEqual(ayla.told, ["Dirk does not count you as its closest friend, so it cannot move beside you."]);
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  assert.equal(ayla.note().refusedBy?.partner, "Dirk");
  assert.equal(ayla.controller.chatInput("Dirk", ayla.snapshot()), undefined, "not offered again lately");
  world.wall += 61 * MINUTE;
  assert.notEqual(ayla.controller.chatInput("Dirk", ayla.snapshot()), undefined, "forgotten after offersForgetMinutes");
});

// The offer is Ayla's: `them` moves Dirk, who accepts it; `me` moves Ayla, whose rows are written at its next status.
for (const mover of ["them", "me"] as const) {
  test(`an accepted offer ("${mover}" moves) is pending on both sides: the mover writes the host's home and the host nothing from the card's home`, async () => {
    const temporary = (door: Position) => ({ home: homeAt(door, { wall: "dirt" }) });
    const { world, ayla, dirk } = friends({ ayla: temporary(AYLA_DOOR), dirk: temporary(DIRK_DOOR) });
    await agreed(world, ayla, dirk, mover);
    const [moving, host, door] = mover === "them" ? [dirk, ayla, AYLA_DOOR] : [ayla, dirk, DIRK_DOOR];
    assert.deepEqual([moving.note().pending?.role, moving.note().pending?.partner, moving.note().pending?.door], ["mover", host.name, door]);
    assert.deepEqual([host.note().pending?.role, host.note().pending?.partner], ["host", moving.name]);
    if (mover === "me") await moving.controller.atStatus(moving.snapshot());
    assert.deepEqual(moving.villageRows().map((area) => [area.owner, area.plot?.kind]), [[host.name, "home"]], "a temporary home is written for the move");
    await host.controller.atStatus(host.snapshot());
    assert.deepEqual(host.villageRows(), [], "the host writes no home from a card");
    assert.deepEqual(journaled(dirk), ["accepted"]);
    assert.deepEqual(journaled(ayla), ["proposed", "accepted"]);
    assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
    assert.equal(moving.notes.at(-1)?.kind, "village");
  });
}

test("an accept of another offer than the one shown is not applied, nor said", async () => {
  const { world, ayla, dirk } = friends();
  proposed(world, ayla, dirk);
  assert.equal((await dirk.controller.answer(talk({ action: "accept" }), "Ayla", "an-older-offer", dirk.snapshot())).say, "");
  assert.equal(dirk.note().pending, null);
  assert.equal(ayla.note().pending, null);
  assert.notEqual(world.board.offerBetween("Ayla", "Dirk"), null);
});

test("an accept the facts refuse leaves no note and is not said: the host has no signed home", async () => {
  const { world, ayla, dirk } = friends({ ayla: { home: undefined, door: undefined } });
  dirk.controller.told(["Ayla"]); // Ayla has no home: it knows of Dirk's from the card Dirk told with a line
  proposed(world, ayla, dirk);
  const seen = dirk.controller.chatInput("Ayla", dirk.snapshot());
  assert.equal((await dirk.controller.answer(talk({ action: "accept" }), "Ayla", seen?.seenOfferId, dirk.snapshot())).say, "");
  assert.equal(dirk.note().pending, null);
  assert.equal(ayla.note().pending, null);
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  assert.match(dirk.told.at(-1)!, /^I did not agree to live together with Ayla: the host has no signed home/u);
  assert.deepEqual(journaled(dirk), ["refused"]);
});

test("a refusal: the proposer keeps it and is not offered that partner for offersForgetMinutes", async () => {
  const { world, ayla, dirk } = friends();
  const { seen } = proposed(world, ayla, dirk);
  await dirk.controller.answer(talk({ action: "refuse" }), "Ayla", seen?.seenOfferId, dirk.snapshot());
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  assert.equal(ayla.note().refusedBy?.partner, "Dirk");
  assert.deepEqual([ayla.controller.pendingMove(), dirk.controller.pendingMove()], [null, null]);
  assert.deepEqual(journaled(dirk), ["refused"]);
  assert.deepEqual(journaled(ayla), ["proposed", "refused"]);
  world.wall += 59 * MINUTE;
  assert.equal(ayla.controller.chatInput("Dirk", ayla.snapshot()), undefined);
  world.wall += 2 * MINUTE;
  assert.notEqual(ayla.controller.chatInput("Dirk", ayla.snapshot()), undefined);
});

test("an offer that nobody answers lapses after startMinutes, and both journal it", () => {
  const { world, ayla, dirk } = friends();
  proposed(world, ayla, dirk);
  world.time += 3 * MINUTE + 1;
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  assert.deepEqual(journaled(ayla), ["proposed", "lapsed"]);
  assert.deepEqual(journaled(dirk), ["lapsed"]);
});

test("the proposer checks its own facts again when its offer is accepted: a member of a village by then lapses it", async () => {
  const { world, ayla, dirk } = friends();
  proposed(world, ayla, dirk, "me");
  ayla.memory.areas.push(plotRow(900, "home", { x: 21, y: 64, z: 0 }, "Tom", { village: true }));
  const seen = dirk.controller.chatInput("Ayla", dirk.snapshot());
  assert.equal((await dirk.controller.answer(talk({ action: "accept" }), "Ayla", seen?.seenOfferId, dirk.snapshot())).say, "", "a yes that lapses is not said");
  assert.equal(ayla.note().pending, null);
  assert.equal(dirk.note().pending, null, "the accepter's note is cleared");
  assert.deepEqual(journaled(ayla), ["proposed", "lapsed"]);
});

/** Ayla's own card to the accepter is not what decides: its facts are checked again when the offer is accepted. */
for (const [change, lapses, apply] of [
  ["two village homes", true, (ayla: Villager) => ayla.memory.areas.push(plotRow(920, "home", { x: 21, y: 64, z: 0 }, "Tom", { village: true }), plotRow(921, "home", { x: -21, y: 64, z: 0 }, "Eve", { village: true }))],
  ["one village home", false, (ayla: Villager) => ayla.memory.areas.push(plotRow(920, "home", { x: 21, y: 64, z: 0 }, "Tom", { village: true }))],
  ["no home any more", true, (ayla: Villager) => { ayla.memory.home = null; }],
  ["another pending move", true, (ayla: Villager) => ayla.controller.load({ pending: { partner: "Tom", role: "host", door: null, at: "2026-12-24T12:00:00.000Z" }, refusedBy: null })],
] as const) {
  test(`the host's own offer, accepted with ${change} by then, ${lapses ? "lapses" : "is agreed"}`, async () => {
    const { world, ayla, dirk } = friends();
    proposed(world, ayla, dirk, "them");
    apply(ayla);
    const seen = dirk.controller.chatInput("Ayla", dirk.snapshot());
    await dirk.controller.answer(talk({ action: "accept" }), "Ayla", seen?.seenOfferId, dirk.snapshot());
    assert.equal(dirk.note().pending !== null, !lapses);
    assert.equal(journaled(ayla).at(-1), lapses ? "lapsed" : "accepted");
  });
}

// A village of three or more votes on a newcomer (collaboration S4): a member is offered a move whatever its size.
test("a friend whose card lists 4 member houses is offered a move", () => {
  const { world, ayla } = friends();
  const list = Array.from({ length: 4 }, (_, index) => ({ owner: `Member${index}`, door: { x: 121 + 21 * index, y: 64, z: 0 } }));
  world.board.tell("Dirk", "Ayla", { owner: "Dirk", dimension: DIM, door: DIRK_DOOR, temporary: false, houses: list, plots: [] });
  assert.notEqual(ayla.controller.chatInput("Dirk", ayla.snapshot()), undefined);
});

test("an open offer's facts name the same mover as the offer, from the proposer's side", () => {
  const { world, ayla, dirk } = friends();
  dirk.controller.told(["Ayla"]);
  ayla.controller.speaking(talk({ action: "propose" }), "Dirk", undefined, ayla.snapshot());
  ayla.controller.told(["Dirk"]);
  assert.equal(world.board.offerBetween("Ayla", "Dirk")?.mover, "proposer");
  const seen = dirk.controller.chatInput("Ayla", dirk.snapshot());
  assert.equal(seen?.mover, "them");
  assert.match(seen!.facts, /By default the one with less moves: Ayla\./u);
});

test("a proposer with no home is as far as it stands, and no distance is told when it is not known", () => {
  const { world, ayla, dirk } = friends({ ayla: { home: undefined, door: undefined } });
  dirk.controller.told(["Ayla"]);
  proposed(world, ayla, dirk, "me");
  assert.match(dirk.controller.chatInput("Ayla", dirk.snapshot())!.facts, /0 pens, 97 blocks away\. Yours:/u);
  assert.match(dirk.controller.chatInput("Ayla", { ...dirk.snapshot(), players: [] })!.facts, /their land: no home, 0 farms, 0 pens\. Yours:/u);
});

test("the goal facts: offered to the best friend, pending for each role, hidden while the partner is offline", async () => {
  const { world, ayla, dirk } = friends();
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { offered: { partner: "Dirk" } });
  const { seen } = proposed(world, ayla, dirk);
  assert.equal(ayla.controller.opportunityFacts(ayla.snapshot()), undefined, "an offer already made to the friend is no longer hinted");
  await dirk.controller.answer(talk({ action: "accept" }), "Ayla", seen?.seenOfferId, dirk.snapshot());
  assert.deepEqual(dirk.controller.opportunityFacts(dirk.snapshot()), { pending: { partner: "Ayla", role: "mover" } });
  assert.deepEqual(ayla.controller.opportunityFacts(ayla.snapshot()), { pending: { partner: "Dirk", role: "host" } });
  assert.equal(dirk.controller.opportunityFacts({ ...dirk.snapshot(), players: [] }), undefined);
});

test("the facts while a move is pending say what was agreed and how to end it", async () => {
  const { world, ayla, dirk } = friends();
  await agreed(world, ayla, dirk);
  assert.equal(dirk.controller.chatInput("Ayla", dirk.snapshot())?.facts, "You and Ayla agreed to live together: you move beside their land. \"village\" \"cancel\" ends it.");
  assert.equal(ayla.controller.chatInput("Dirk", ayla.snapshot())?.facts, "You and Dirk agreed to live together: they move beside your land. \"village\" \"cancel\" ends it.");
});

test("the answer to an open offer is an answer: its act or later route, request and trade are dropped, its words kept", () => {
  const village = { facts: "", offered: true, seenOfferId: "Ayla-Dirk-1" };
  const give: ChatDecision = { say: "Deal.", route: "act", request: "give Ayla 5 bread", trade: { action: "accept", give: [], get: [], first: "me" }, village: { action: "accept" } };
  const lines: string[] = [];
  const answer = answerOnly(give, village, (line) => lines.push(line));
  assert.deepEqual([answer.say, answer.route, answer.request, answer.trade, answer.village], ["Deal.", "talk", "", undefined, { action: "accept" }]);
  assert.equal(lines.length, 1);
  assert.equal(answerOnly({ ...give, route: "later" }, village, () => {}).route, "talk");
  assert.equal(answerOnly({ ...give, route: "ignore", trade: undefined }, village, () => {}).route, "ignore");
  assert.equal(answerOnly({ ...give, route: "stop" }, village, () => {}).request, "");
  assert.deepEqual(answerOnly(give, { ...village, offered: false }, () => {}), give, "no offer shown: an ordinary line");
  assert.deepEqual(answerOnly({ ...give, village: { action: "propose" } }, village, () => {}).route, "act");
});

const TASTES: Preferences = { loves: ["woodcutting"], likes: ["farming"], dislikes: ["mining"], hates: ["hunting"] };
const TOM_DOOR: Position = { x: 200, y: 64, z: 0 };
type Name = "Ayla" | "Dirk" | "Tom";
const DOORS: Record<Name, Position> = { Ayla: AYLA_DOOR, Dirk: DIRK_DOOR, Tom: TOM_DOOR };
const LISTS: Record<Name, Preferences> = {
  Ayla: TASTES, Dirk: { loves: ["farming"], likes: [], dislikes: [], hates: [] }, Tom: { loves: [], likes: ["mining"], dislikes: ["woodcutting"], hates: [] },
};

test("the card a bot tells carries its persona's four lists, a persona with none tells a card with no tastes, and a bot alone in its brain is given no village fact for its goals", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, tastes: TASTES });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR });
  villager(world, "Tom", { door: TOM_DOOR });
  ayla.controller.told(["Dirk"]);
  dirk.controller.told(["Ayla"]);
  assert.deepEqual(world.board.cardOf("Dirk", "Ayla")?.tastes, TASTES);
  assert.equal(world.board.cardOf("Tom", "Ayla"), null, "a bot not told gets no card");
  const bare = world.board.cardOf("Ayla", "Dirk");
  assert.notEqual(bare, null);
  assert.equal("tastes" in bare!, false, "Dirk's persona has no lists, so its card has no tastes key");
  const lone = villager(new World(["Ayla"]), "Ayla", { door: AYLA_DOOR, tastes: TASTES });
  await lone.controller.startRun(lone.snapshot());
  assert.equal(lone.controller.opportunityFacts(lone.snapshot()), undefined, "no village fact in its goal prompt");
});

for (const order of [["Ayla", "Dirk", "Tom"], ["Tom", "Dirk", "Ayla"]] as const) {
  test(`three bots started one after another (${order.join(", ")}): no card before a start, then each knows the other two's tastes, told once each`, async () => {
    const world = new World(["Ayla", "Dirk", "Tom"]);
    const tells: string[] = [];
    const tell = world.board.tell.bind(world.board);
    world.board.tell = (from, to, card) => { tells.push(`${from} to ${to}`); tell(from, to, card); };
    for (const name of order) {
      const bot = villager(world, name, { door: DOORS[name], tastes: LISTS[name] });
      assert.equal(world.board.cardOf(order[0], name), null, `${name} told nothing before its start`);
      await bot.controller.startRun(bot.snapshot());
    }
    for (const reader of order) for (const owner of order) {
      if (reader === owner) continue;
      assert.deepEqual(world.board.cardOf(reader, owner)?.tastes, LISTS[owner], `${reader} knows ${owner}'s tastes`);
    }
    assert.deepEqual(tells.toSorted(), ["Ayla to Dirk", "Ayla to Tom", "Dirk to Ayla", "Dirk to Tom", "Tom to Ayla", "Tom to Dirk"]);
  });
}

test("a bot that joins the board is told the card of a bot that has started, not of one still starting", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, tastes: TASTES });
  await ayla.controller.startRun(ayla.snapshot());
  const tom = villager(world, "Tom", { door: TOM_DOOR, tastes: LISTS.Tom });
  const starting = tom.controller.startRun(tom.snapshot()); // still writing what it was told
  villager(world, "Dirk", { door: DIRK_DOOR });
  assert.deepEqual(world.board.cardOf("Dirk", "Ayla")?.tastes, TASTES);
  assert.equal(world.board.cardOf("Dirk", "Tom"), null, "Tom tells its card when its own start is over");
  await starting;
  assert.deepEqual(world.board.cardOf("Dirk", "Tom")?.tastes, LISTS.Tom);
});

test("a bot that leaves the board and joins again is told the cards again, as they are now", async () => {
  const { world, ayla, dirk } = friends();
  await ayla.controller.startRun(ayla.snapshot());
  await dirk.controller.startRun(dirk.snapshot());
  world.board.leave("Dirk");
  const farm = { x: 0, y: 64, z: 17 };
  ayla.memory.areas.push(plotRow(100, "farm", farm, "Ayla"));
  villager(world, "Dirk", { door: DIRK_DOOR });
  assert.deepEqual(world.board.cardOf("Dirk", "Ayla")?.plots, [{ kind: "farm", centre: farm, owner: "Ayla" }]);
});

// A warehouse the builder built (its note, as the bot that built it keeps it) is written on the host's land, kept there in the
// host's note and passed on in the host's card: the host is not the builder (collaboration S3 Task 3).
test("three bots, the host not the builder: the builder's warehouse is written on the host's land, kept in its note, and told on in its card", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const warehouse = { x: 0, y: 64, z: 17 };
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR, rates: { Ayla: 70 } });
  dirk.memory.villagePlaces = { builder: "Dirk", door: warehouse, ...plotBox("warehouse", warehouse), facing: "south", ready: true, template: "store", stock: [{ item: "oak_planks", count: 3 }], source: "built" };
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70 } });
  // Dirk is a member of the host's land: its house stands there, beside the warehouse, so the warehouse touches a village row.
  const house = plotRow(70, "home", { x: 17, y: 64, z: 17 }, "Dirk", { village: true });
  ayla.runtime.areas.push(house);
  ayla.memory.areas.push(house);
  const tom = villager(world, "Tom", { door: TOM_DOOR });
  await dirk.controller.startRun(dirk.snapshot());
  await ayla.controller.startRun(ayla.snapshot());
  await tom.controller.startRun(tom.snapshot());
  const rows = ayla.memory.areas.filter((area) => area.village === true && area.plot?.kind === "warehouse");
  assert.equal(rows.length, 1, "the host writes one warehouse row on its land");
  assert.equal(rows[0]?.owner, "Dirk", "the row is the builder's");
  assert.equal(ayla.memory.villagePlaces?.builder, "Dirk", "the host keeps the builder's warehouse in its note");
  assert.equal(ayla.memory.villagePlaces?.source, "told", "a warehouse the builder told itself is kept as told, not relayed");
  assert.equal(ayla.memory.villagePlaces?.template, "store", "the host keeps the template of the builder's note");
  assert.deepEqual(ayla.memory.villagePlaces?.stock, [{ item: "oak_planks", count: 3 }], "the host keeps the stock of the builder's note");
  const passed = world.board.cardOf("Tom", "Ayla")?.warehouse;
  assert.ok(passed !== undefined && "builder" in passed && passed.builder === "Dirk", "the host's card passes the warehouse on to Tom");
  assert.ok(passed !== undefined && "template" in passed && passed.template === "store", "the template is passed on too");
  assert.deepEqual(passed !== undefined && "stock" in passed ? passed.stock : null, [{ item: "oak_planks", count: 3 }], "and the stock");
});

test("a warehouse told again at the next start makes no store request", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const warehouse = { x: 0, y: 64, z: 17 };
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR, rates: { Ayla: 70 } });
  dirk.memory.villagePlaces = { builder: "Dirk", door: warehouse, ...plotBox("warehouse", warehouse), facing: "south", ready: true, source: "built" };
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70 } });
  const house = plotRow(70, "home", { x: 17, y: 64, z: 17 }, "Dirk", { village: true });
  ayla.runtime.areas.push(house);
  ayla.memory.areas.push(house);
  const requests = () => ayla.runtime.submitted.filter((entry) => entry.tool === "protect_region" || entry.tool === "unprotect_region").length;
  await dirk.controller.startRun(dirk.snapshot());
  await ayla.controller.startRun(ayla.snapshot());
  assert.equal(ayla.memory.areas.filter((area) => area.plot?.kind === "warehouse").length, 1, "the warehouse is written at the first start");
  const before = requests();
  await ayla.controller.startRun(ayla.snapshot());
  assert.equal(requests(), before, "told again, the same warehouse is neither released nor written again");
  assert.equal(ayla.memory.areas.filter((area) => area.plot?.kind === "warehouse").length, 1);
});

test("a house's door under a warehouse of its own owner is no house: the card tells the home's door", async () => {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70 } });
  // Dirk's village home (21, 0) and its warehouse (17, 17). Its claims name the warehouse's door first, then the home's.
  const home = plotRow(70, "home", { x: 21, y: 64, z: 0 }, "Dirk", { village: true });
  const warehouse = plotRow(71, "warehouse", { x: 17, y: 64, z: 17 }, "Dirk", { village: true });
  ayla.runtime.areas.push(home, warehouse);
  ayla.memory.areas.push(home, warehouse);
  const claim = (door: Position) => ({ owner: "Dirk", kind: "structure" as const, pending: false, dimension: DIM, min: { x: door.x - 1, y: 64, z: door.z - 1 }, max: { x: door.x + 1, y: 67, z: door.z + 1 }, sign: { x: door.x - 1, y: 65, z: door.z }, lines: [], door });
  ayla.memory.claims.push(claim({ x: 17, y: 64, z: 17 }), claim({ x: 21, y: 64, z: 0 }));
  await ayla.controller.startRun(ayla.snapshot());
  assert.deepEqual(world.board.cardOf("Dirk", "Ayla")?.houses, [{ owner: "Dirk", door: { x: 21, y: 64, z: 0 } }], "the warehouse's door is no house of Dirk's");
});

test("a village warehouse row of the bot's dimension with no card is noted from its centre: its door, its owner as builder, relayed", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const tom = villager(world, "Tom", { door: TOM_DOOR });
  const centre = { x: 0, y: 64, z: 17 };
  const elsewhere = { x: 500, y: 64, z: 17 };
  tom.memory.areas.push({ ...plotRow(59, "warehouse", elsewhere, "Ayla", { village: true }), dimension: "the_nether" });
  tom.memory.areas.push({ regionId: 60, label: "Dirk's warehouse", owner: "Dirk", ...plotBox("warehouse", centre), plot: { kind: "warehouse", centre }, landId: 60, village: true });
  await tom.controller.startRun(tom.snapshot());
  assert.deepEqual(tom.memory.villagePlaces?.door, centre, "the note takes the door from the row's centre");
  assert.equal(tom.memory.villagePlaces?.builder, "Dirk");
  assert.equal(tom.memory.villagePlaces?.source, "relayed");
});

test("three bots on one land: each member's house is told the card once, when it first stands there", async () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const bots = (["Ayla", "Dirk", "Tom"] as const).map((name) => villager(world, name, { door: DOORS[name], tastes: LISTS[name] }));
  for (const bot of bots) await bot.controller.atStatus(bot.snapshot()); // the baseline: no member yet, nothing told
  let region = 300;
  for (const bot of bots) for (const other of bots) {
    if (other === bot) continue;
    bot.memory.areas.push(plotRow(region++, "home", DOORS[other.name as Name], other.name, { village: true }));
  }
  for (const bot of bots) await bot.controller.atStatus(bot.snapshot());
  const pairs = bots.flatMap((reader) => bots.filter((owner) => owner !== reader).map((owner) => ({ reader, owner })));
  for (const { reader, owner } of pairs) assert.deepEqual(world.board.cardOf(reader.name, owner.name)?.tastes, LISTS[owner.name as Name], `${reader.name} knows ${owner.name}'s tastes`);
  const first = pairs.map(({ reader, owner }) => world.board.cardOf(reader.name, owner.name));
  for (const bot of bots) await bot.controller.atStatus(bot.snapshot());
  pairs.forEach(({ reader, owner }, index) => assert.equal(world.board.cardOf(reader.name, owner.name), first[index], `${reader.name}'s card of ${owner.name} is not told again`));
});

/** A need of `poster` for 4 spruce logs, asked of `to`, with the bounds of the relation settings' defaults. */
const needOf = (poster: string, to: readonly string[]): NeedDraft => ({
  id: "need-1", poster, items: [{ item: "spruce_log", count: 4 }], activity: "woodcutting", to, bounds: { answerMs: 2 * MINUTE, startMs: 10 * MINUTE, quietMs: 15 * MINUTE },
});

test("a need's posted, taken and over lines reach the poster's journal, not the taker's; its end is told to both by id, and null before it ends or for a need that did not end", () => {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR });
  world.board.postNeed(needOf("Ayla", ["Dirk"]));
  world.board.whispered("need-1", ["Dirk"]);
  world.board.takeNeed("need-1", "Dirk");
  assert.equal(ayla.controller.endedWhy("need-1"), null, "not ended yet");
  world.board.endNeed("need-1", "cancelled");
  assert.deepEqual(ayla.needs.map((event) => event.event), ["need", "need_taken", "need_over"]);
  assert.deepEqual(dirk.needs, [], "the taker's journal has no need line");
  assert.equal(ayla.controller.endedWhy("need-1"), "cancelled");
  assert.equal(dirk.controller.endedWhy("need-1"), "cancelled");
  assert.equal(ayla.controller.endedWhy("need-2"), null);
});

test("a poster that leaves gets its need_over once and is told no end, and the taker is told lapsed and keeps the reason", () => {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR });
  world.board.postNeed(needOf("Ayla", ["Dirk"]));
  world.board.whispered("need-1", ["Dirk"]);
  world.board.takeNeed("need-1", "Dirk");
  world.board.leave("Ayla");
  assert.deepEqual(ayla.needs.filter((event) => event.event === "need_over").map((event) => event.why), ["lapsed"]);
  assert.equal(ayla.controller.endedWhy("need-1"), null, "the leaver is not told its need ended");
  assert.equal(dirk.controller.endedWhy("need-1"), "lapsed");
});

/** Ayla, a member of Dirk's village who was told Dirk's card: Dirk loves cutting wood. */
function coveringPair(rates: Record<string, number> = {}) {
  const world = new World(["Ayla", "Dirk"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates });
  const dirk = villager(world, "Dirk", { door: DIRK_DOOR, tastes: TASTES });
  ayla.memory.areas.push(plotRow(300, "home", DIRK_DOOR, "Dirk", { village: true }));
  dirk.controller.told(["Ayla"]);
  return { world, ayla, dirk };
}

/** Ayla's need of 4 spruce logs as Dirk took it. */
function takenByDirk(world: World, id = "need-1"): void {
  world.board.postNeed({ ...needOf("Ayla", ["Dirk"]), id });
  world.board.whispered(id, ["Dirk"]);
  world.board.takeNeed(id, "Dirk");
}

const helpNotes = (bot: Villager) => bot.notes.filter((note) => note.kind === "help");
const coveredBy = (bot: Villager) => [...bot.controller.coveredWork(bot.snapshot())];

test("a full delivery notes the taker for the work, once per change, and the note holds after a restart (spec S2b D6)", () => {
  const { world, ayla, dirk } = coveringPair();
  takenByDirk(world);
  world.board.givenNeed("need-1", "taker", "spruce_log", 2);
  assert.deepEqual([helpNotes(ayla), coveredBy(ayla)], [[], []], "a part is not covered");
  world.board.givenNeed("need-1", "taker", "spruce_log", 4);
  assert.deepEqual(helpNotes(ayla), [{ kind: "help", covered: { woodcutting: "Dirk" } }]);
  assert.deepEqual(coveredBy(ayla), ["woodcutting"]);
  takenByDirk(world, "need-2");
  world.board.givenNeed("need-2", "poster", "spruce_log", 4);
  assert.equal(helpNotes(ayla).length, 1, "the same taker again changes nothing");
  assert.deepEqual(helpNotes(dirk), [], "the taker notes nothing");

  const after = coveringPair();
  after.ayla.controller.load(null, recall([memoryNote(helpNotes(ayla)[0]!).context], { places: 8, lately: 5, farms: 4, times: 3 }));
  assert.deepEqual(coveredBy(after.ayla), ["woodcutting"]);
  after.ayla.controller.load(null);
  assert.deepEqual(coveredBy(after.ayla), [], "a start with no note covers nothing");
});

test("a full delivery by another member replaces the taker the note named", () => {
  const { world, ayla } = coveringPair();
  ayla.controller.saveHelp({ kind: "help", covered: { woodcutting: "Tom" } });
  takenByDirk(world);
  world.board.givenNeed("need-1", "taker", "spruce_log", 4);
  assert.deepEqual(helpNotes(ayla).at(-1), { kind: "help", covered: { woodcutting: "Dirk" } });
});

/** Ayla's need as Dirk took it, then ended for `why`. */
const takenThenEnded = (why: NeedEnd) => (world: World) => { takenByDirk(world); world.board.endNeed("need-1", why); };

for (const [name, end, kept] of [
  ["lapsed with nothing given", takenThenEnded("lapsed"), false],
  ["declined", takenThenEnded("declined"), false],
  ["given up", takenThenEnded("failed"), false],
  ["cancelled", takenThenEnded("cancelled"), false],
  ["lapsed after a part", (world: World) => { takenByDirk(world); world.board.givenNeed("need-1", "taker", "spruce_log", 1); world.board.endNeed("need-1", "lapsed"); }, true],
  // Failed with no whisper sent: nobody was asked.
  ["failed before any whisper", (world: World) => { world.board.postNeed(needOf("Ayla", ["Dirk"])); world.board.whispered("need-1", []); }, true],
] as const) {
  test(`a need of the covered work that ends ${name} ${kept ? "keeps" : "removes"} the note's entry, the other work's stays`, () => {
    const { world, ayla } = coveringPair();
    ayla.controller.saveHelp({ kind: "help", covered: { woodcutting: "Dirk", mining: "Dirk" } });
    end(world);
    assert.notEqual(ayla.controller.endedWhy("need-1"), null, "the need ended");
    const covered = kept ? { woodcutting: "Dirk", mining: "Dirk" } : { mining: "Dirk" };
    assert.deepEqual(helpNotes(ayla).at(-1), { kind: "help", covered });
    assert.equal(helpNotes(ayla).length, kept ? 1 : 2, "saved only when it changes");
  });
}

test("covered work is drawn again while its taker is out of the game or disliked, and left out again when back", () => {
  const rates: Record<string, number> = {};
  const { ayla } = coveringPair(rates);
  ayla.controller.saveHelp({ kind: "help", covered: { woodcutting: "Dirk" } });
  assert.deepEqual([...ayla.controller.coveredWork({ ...ayla.snapshot(), players: [] })], []);
  rates.Dirk = -30;
  assert.deepEqual(coveredBy(ayla), []);
  rates.Dirk = 0;
  assert.deepEqual(coveredBy(ayla), ["woodcutting"]);
});

test("the haul note is saved and comes back after a restart; none: null", () => {
  const { ayla } = coveringPair();
  assert.equal(ayla.controller.haulNote(), null);
  const haul = { kind: "haul" as const, oldDoor: AYLA_DOOR, carried: [{ item: "bread", count: 3 }], released: { doors: [], centres: [] } };
  ayla.controller.saveHaul(haul);
  assert.deepEqual([ayla.notes.at(-1), ayla.controller.haulNote()], [haul, haul]);
  ayla.controller.load(null, { help: null, haul });
  assert.deepEqual(ayla.controller.haulNote(), haul);
  ayla.controller.load(null);
  assert.equal(ayla.controller.haulNote(), null);
});

test("position gives the bot's last status position with its dimension, and null before any status", () => {
  const world = new World(["Ayla"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR });
  assert.equal(ayla.controller.position(), null);
  ayla.controller.saw({ ...ayla.snapshot(), position: { x: 5, y: 70, z: -2 }, dimension: "minecraft:the_nether" });
  assert.deepEqual(ayla.controller.position(), { x: 5, y: 70, z: -2, dimension: "minecraft:the_nether" });
});

test("the help host of an agent reads the members, bands and told tastes as they are now, with its bounds; none without a board or relations", () => {
  const world = new World(["Ayla", "Dirk"]);
  const persona = testPersona();
  const memory = { areas: [] as ProtectedArea[] };
  const runtime = new FakeRuntime();
  const facts = new GameFacts(runtime, () => undefined);
  const relations = { rating: (name: string) => (name === "Dirk" ? -30 : 0) };
  const options = { persona, villageBoard: world.board };
  assert.equal(createHelpHost({ persona }, memory, relations, facts), undefined, "no board");
  assert.equal(createHelpHost(options, memory, null, facts), undefined, "relations off");
  const host = createHelpHost(options, memory, relations, facts)!;
  assert.deepEqual([host.self, host.board === world.board, host.facts === facts], [persona.username, true, true]);
  assert.deepEqual(host.members(), []);
  runtime.seedLand({ home: DIRK_DOOR, owner: "Dirk" });
  memory.areas = runtime.areas.map((area) => ({ ...area, village: true }));
  assert.deepEqual(host.members(), ["Dirk"], "a member written after the host was made");
  assert.deepEqual([host.bandOf("Dirk"), host.bandOf("Tom")], ["dislike", "neutral"]);
  assert.equal(host.tastesOf("Dirk"), undefined, "none told");
  const tastes: Preferences = { loves: ["woodcutting"], likes: [], dislikes: [], hates: [] };
  world.board.tell("Dirk", persona.username, { owner: "Dirk", dimension: DIM, door: DIRK_DOOR, temporary: false, houses: [], plots: [], tastes });
  assert.deepEqual(host.tastesOf("Dirk"), tastes);
  const { score, payBackMinutes, helpQuietMinutes } = persona.settings.relations;
  assert.deepEqual(host.bounds, { answerMs: score.requestAnswerMinutes * MINUTE, startMs: payBackMinutes * MINUTE, quietMs: helpQuietMinutes * MINUTE });
});

test("while a host's village votes on a newcomer, its accept or refuse is not said; once the vote is over its words are", () => {
  const world = new World(["Hana", "Finn", "Ayla"]);
  const hana = villager(world, "Hana", { door: DIRK_DOOR });
  hana.memory.areas.push(plotRow(900, "home", { x: 121, y: 64, z: 0 }, "Finn", { village: true }), plotRow(901, "home", { x: 142, y: 64, z: 0 }, "Pat", { village: true }));
  villager(world, "Finn");
  villager(world, "Ayla", { door: AYLA_DOOR, rates: { Hana: 70 } });
  const opened = world.board.votes.openVote({ kind: "join", asker: "Ayla", candidate: "Ayla", host: "Hana", door: null }, world.time);
  assert.ok("vote" in opened);
  const says = (action: "accept" | "refuse") => hana.controller.speaking(talk({ action }, "No, sorry."), "Ayla", undefined, hana.snapshot());
  for (const action of ["accept", "refuse"] as const) assert.deepEqual(says(action), { say: "", whisper: false }, action);
  world.board.votes.cancelVote(opened.vote.id);
  assert.deepEqual(says("refuse"), { say: "No, sorry.", whisper: false });
});

// A yes the code refuses (plan 2026-12-23-collab-s1-move-in Task 5d): the chat call is given the code's reason, and the line
// of an accept that leaves no move is not said.
const NO_SIGN = "the host has no signed home: it needs a sign first";
const problem = (bot: Villager, speaker: string, aboutElse = false) => bot.controller.chatInput(speaker, bot.snapshot())?.acceptProblem?.(aboutElse);
const yes = () => talk({ action: "accept" }, "Yes, let us.");
const answerShown = (bot: Villager, speaker: string, decision: ChatDecision, seenOfferId: string | undefined) => bot.controller.answer(decision, speaker, seenOfferId, bot.snapshot());

/** Ayla and Dirk, friends; Dirk proposes to Ayla and moves, so Ayla answers. */
function dirkProposes() {
  const made = friends();
  made.dirk.controller.speaking(talk({ action: "propose", mover: "me" }), "Ayla", undefined, made.dirk.snapshot());
  made.dirk.controller.told(["Ayla"]);
  return made;
}

/** The host Ayla holds an older agreement with Dirk, which a restart kept, while Dirk's new offer is open to it. */
function olderNote() {
  const made = dirkProposes();
  made.ayla.controller.load({ pending: { partner: "Dirk", role: "host", door: null, at: "2026-12-24T12:00:00.000Z" }, refusedBy: null });
  return made;
}

test("the check of a shown offer gives the reason its accept would be refused, and null for a sound one", () => {
  const { world, ayla, dirk } = friends({ ayla: { home: undefined, door: undefined } });
  dirk.controller.told(["Ayla"]);
  proposed(world, ayla, dirk);
  assert.equal(problem(dirk, "Ayla"), NO_SIGN);
  assert.equal(problem(dirkProposes().ayla, "Dirk"), null);
});

test("a pending move with the speaker does not hide the refusal of the shown offer", () => {
  assert.equal(problem(olderNote().ayla, "Dirk"), "you are waiting on another move: answer or end it first");
});

test("an offer that ended since the check was read is told as no longer open", () => {
  const { world, ayla, dirk } = friends();
  const { offer } = proposed(world, ayla, dirk);
  const check = dirk.controller.chatInput("Ayla", dirk.snapshot())!.acceptProblem!;
  world.board.end(offer!.id, "Ayla", "cancelled");
  assert.equal(check(false), "Ayla's proposal is no longer open");
});

test("with no offer shown, a yes has none to accept unless the line is about something else", () => {
  const { dirk } = friends();
  dirk.controller.saw(dirk.snapshot());
  assert.equal(problem(dirk, "Ayla"), "Ayla has no proposal to live together open to you");
  assert.equal(problem(dirk, "Ayla", true), null);
});

test("no problem with the bot's own open offer, or once the two have agreed", async () => {
  const own = friends();
  proposed(own.world, own.ayla, own.dirk);
  assert.equal(problem(own.ayla, "Dirk"), null);
  const done = friends();
  await agreed(done.world, done.ayla, done.dirk);
  assert.deepEqual([problem(done.ayla, "Dirk"), problem(done.dirk, "Ayla")], [null, null]);
});

test("an offer gone because the move is agreed is no problem, and a yes of it is said", async () => {
  const { world, ayla, dirk } = friends();
  const { seen } = proposed(world, ayla, dirk);
  const check = dirk.controller.chatInput("Ayla", dirk.snapshot())!.acceptProblem!;
  await answerShown(dirk, "Ayla", yes(), seen?.seenOfferId);
  assert.equal(check(false), null);
  assert.equal((await answerShown(dirk, "Ayla", yes(), seen?.seenOfferId)).say, "Yes, let us.");
});

test("an offer gone while the speaker's house is already on the land is no problem", () => {
  const { world, ayla, dirk } = friends();
  const { offer } = proposed(world, ayla, dirk);
  const check = dirk.controller.chatInput("Ayla", dirk.snapshot())!.acceptProblem!;
  dirk.memory.areas.push(plotRow(900, "home", { x: 79, y: 64, z: 0 }, "Ayla", { village: true }));
  world.board.end(offer!.id, "Ayla", "cancelled");
  assert.equal(check(false), null);
});

test("an accept refused under an older move with the speaker is not said", async () => {
  const { ayla } = olderNote();
  const seen = ayla.controller.chatInput("Dirk", ayla.snapshot());
  assert.equal((await answerShown(ayla, "Dirk", yes(), seen?.seenOfferId)).say, "");
});

test("a yes the read sent back refuses the offer with its reason, even if the facts now allow it, and the model's refusal is said", async () => {
  const { world, ayla, dirk } = friends();
  const { seen } = proposed(world, ayla, dirk);
  const decision = await answerShown(dirk, "Ayla", { ...talk({ action: "refuse" }, "I cannot yet, Ayla."), acceptRefused: NO_SIGN }, seen?.seenOfferId);
  assert.equal(decision.say, "I cannot yet, Ayla.");
  assert.equal(world.board.offerBetween("Ayla", "Dirk"), null);
  assert.match(dirk.told.at(-1)!, /^I did not agree to live together with Ayla: the host has no signed home/u);
  assert.deepEqual(dirk.events.map((event) => [event.event, event.detail]), [["refused", NO_SIGN]]);
  assert.deepEqual([dirk.note().pending, ayla.note().pending], [null, null]);
});

// Guards. Mutants each must catch: every accept unsaid; the no-offer-shown accept unsaid; a refuse unsaid too.
for (const mover of ["me", "them"] as const) {
  test(`an accept that goes through is said as written ("${mover}" moves)`, async () => {
    const { world, ayla, dirk } = friends();
    const { seen } = proposed(world, ayla, dirk, mover);
    assert.equal((await answerShown(dirk, "Ayla", yes(), seen?.seenOfferId)).say, "Yes, let us.");
    assert.notEqual(dirk.note().pending, null);
  });
}

test("with no offer shown the accept line is returned as it is, with no offer and with the bot's own open", async () => {
  const none = friends();
  assert.equal((await answerShown(none.dirk, "Ayla", yes(), undefined)).say, "Yes, let us.");
  const own = friends();
  proposed(own.world, own.ayla, own.dirk);
  assert.equal((await answerShown(own.ayla, "Dirk", yes(), undefined)).say, "Yes, let us.");
});

test("a refuse is said, applied or stale", async () => {
  const { world, ayla, dirk } = friends();
  const { seen } = proposed(world, ayla, dirk);
  const no = talk({ action: "refuse" }, "No, thank you.");
  assert.equal((await answerShown(dirk, "Ayla", no, "an-older-offer")).say, "No, thank you.");
  assert.equal((await answerShown(dirk, "Ayla", no, seen?.seenOfferId)).say, "No, thank you.");
});
