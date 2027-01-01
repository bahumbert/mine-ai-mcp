// The village part of a deliberate opening (move-in plan Task 5f): the partner a move can be proposed to, with the facts its call is shown.
import assert from "node:assert/strict";
import test from "node:test";
import { openingFacts } from "./opening.ts";
import { AYLA_DOOR, DIRK_DOOR, friends, plotRow, proposed, villager, World } from "./village-fixtures.test.ts";

const TOM_DOOR = { x: 200, y: 64, z: 0 };
const PENDING = { partner: "Dirk", role: "host" as const, door: null, at: "2026-12-24T12:00:00.000Z" };

/** Hana, host of a village with two members (Finn, Mo), and Ayla, who counts Hana her best friend and has no village. */
function hanaWithMembers() {
  const world = new World(["Hana", "Finn", "Mo", "Ayla"]);
  const door = (index: number) => ({ x: 121 + 21 * index, y: 64, z: 0 });
  const hana = villager(world, "Hana", { door: DIRK_DOOR, rates: { Ayla: 70 } });
  const finn = villager(world, "Finn", { door: door(0) });
  const mo = villager(world, "Mo", { door: door(1) });
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Hana: 70 } });
  hana.memory.areas.push(plotRow(900, "home", door(0), "Finn", { village: true }), plotRow(901, "home", door(1), "Mo", { village: true }));
  for (const bot of [hana, finn, mo, ayla]) bot.controller.saw(bot.snapshot());
  return { hana, finn, ayla };
}

test("the opening's partner is the first name a move can be proposed to, and its facts say no proposal is open yet", () => {
  const { ayla } = friends();
  const shown = openingFacts(["Dirk"], ayla.snapshot(), ayla.controller.talk);
  assert.equal(shown?.partner, "Dirk");
  assert.ok(shown?.facts.includes("No proposal between you is open"), "the facts offer the proposal");
});

test("a name no move can be proposed to is passed over: Tom alone gives none, and Tom before Dirk gives Dirk", () => {
  const world = new World(["Ayla", "Dirk", "Tom"]);
  const ayla = villager(world, "Ayla", { door: AYLA_DOOR, rates: { Dirk: 70 } });
  villager(world, "Dirk", { door: DIRK_DOOR, rates: { Ayla: 70 } });
  villager(world, "Tom", { door: TOM_DOOR });
  assert.equal(openingFacts(["Tom"], ayla.snapshot(), ayla.controller.talk), undefined, "Tom alone");
  assert.equal(openingFacts(["Tom", "Dirk"], ayla.snapshot(), ayla.controller.talk)?.partner, "Dirk", "Tom before Dirk");
});

test("a pending move with the partner leaves no proposal to make", () => {
  const { ayla } = friends();
  ayla.controller.load({ pending: PENDING, refusedBy: null });
  assert.equal(openingFacts(["Dirk"], ayla.snapshot(), ayla.controller.talk), undefined);
});

test("an offer open between the two, either way, leaves no proposal to make", () => {
  const { world, ayla, dirk } = friends();
  proposed(world, ayla, dirk);
  assert.equal(openingFacts(["Dirk"], ayla.snapshot(), ayla.controller.talk), undefined, "Ayla made the offer");
  assert.equal(openingFacts(["Ayla"], dirk.snapshot(), dirk.controller.talk), undefined, "Dirk is offered it");
});

test("a member of the host's village is no partner for a proposal", () => {
  const { hana, finn } = hanaWithMembers();
  assert.equal(openingFacts(["Finn"], finn.snapshot(), finn.controller.talk), undefined, "Finn is a member of Hana's village");
  assert.equal(openingFacts(["Finn"], hana.snapshot(), hana.controller.talk), undefined, "Hana sees its member Finn");
});

test("a village of three members shows the chat call's facts, the vote line included, to the opening", () => {
  const { ayla } = hanaWithMembers();
  const shown = openingFacts(["Hana"], ayla.snapshot(), ayla.controller.talk);
  assert.equal(shown?.partner, "Hana");
  assert.equal(shown?.facts, ayla.controller.talk.chatInput("Hana", ayla.snapshot())?.facts, "the facts the chat call of Hana is shown");
  assert.ok(shown?.facts.includes("vote"), "the members' vote is in the facts");
});

test("the proposal line the opening is shown is the chat call's, so the two agree", () => {
  const { ayla } = friends();
  const shown = openingFacts(["Dirk"], ayla.snapshot(), ayla.controller.talk);
  assert.equal(shown?.facts, ayla.controller.talk.chatInput("Dirk", ayla.snapshot())?.facts);
});
