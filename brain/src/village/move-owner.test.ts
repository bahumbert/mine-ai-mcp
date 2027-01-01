// A `build` for the partner, sent on the bot's own goal while the move is pending, is told what the house is, once (plan 2026-12-23-collab-s1-move-in Task 9p).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import type { WorkInput } from "../mind.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { runStep } from "../skills.ts";
import { detailOf, fresh } from "../skills/unfinished-note-fixtures.test.ts";
import { PLOT_CONTACT, plotBox, sharedSide } from "../../../src/world/plots.ts";
import { houseForPartner, houseForPartnerNotice, stepFault } from "./move-owner.ts";
import { HOST, homePlotsOf, mover, PARTNER } from "./move-fixtures.test.ts";

const signal = new AbortController().signal;

/** The bot's own goal, with the partner's move pending and a room line to name (`room` null: nowhere to name yet). */
function input(extra: Partial<WorkInput> = {}): WorkInput {
  return {
    persona: testPersona(),
    objective: { text: "build a house", requester: null, purpose: null },
    snapshot: new FakeRuntime().snapshot,
    places: [],
    areas: [],
    steps: [],
    paused: [],
    villageMove: { partner: "Ayla", room: "room for your house" },
    ...extra,
  };
}

/** Run 8's step: `own` with `for`, refused by the schema. */
const RUN8 = { skill: "build", template: "rustic-small", own: true, for: "Ayla", beside: "Ayla's home", side: "north" };
/** Run 8 without `own`: a house for the partner, beside their home. */
const RUN8_FOR = { skill: "build", template: "rustic-small", for: "Ayla", beside: "Ayla's home", side: "north" };
/** Run 11's step: a house for the partner with no place, its materials as recorded. */
const RUN11 = {
  skill: "build",
  template: "rustic-small",
  for: "Ayla",
  materials: { foundation: "cobblestone", floor: "oak_planks", wall: "oak_planks", pillar: "oak_planks", trim: "oak_planks", roof: "oak_stairs", window: "air", door: "oak_door", accent: "air", railing: "air" },
};

const FACT = `"Ayla" has a house already: the house you agreed to move into is your own ("own":true, no "for")`;
const SECOND = 'this house would be for "Ayla", who has a house already. The house you agreed to move into is your own and does not stand yet: {"skill":"build","template":"rustic-small","beside":"Ayla\'s home","side":"north","own":true} builds it beside their land. For a house for "Ayla", send your step without "beside" and "side"';
const FIRST = 'this house would be for "Ayla", who has a house already. The house you agreed to move into is your own and does not stand yet: {"skill":"build","template":"rustic-small","materials":{"foundation":"cobblestone","floor":"oak_planks","wall":"oak_planks","pillar":"oak_planks","trim":"oak_planks","roof":"oak_stairs","window":"air","door":"oak_door","accent":"air","railing":"air"},"own":true} builds it beside their land. Sent again as it is, it is a house for "Ayla"';

/** The JSON text of a value as it reads inside a request (quotes escaped), for a substring check. */
const inRequest = (text: string) => JSON.stringify(text).slice(1, -1);

test("houseForPartner: the partner's name for a build for them on the bot's own goal, and null for each guard's case", () => {
  const rows: readonly [string, string | null, string | null][] = [
    ["own goal, the partner's house: the name", houseForPartner(input(), RUN8), "Ayla"],
    ["explicit structure house: the name", houseForPartner(input(), { ...RUN8, structure: "house" }), "Ayla"],
    ["asked by the partner (the goal's requester)", houseForPartner(input({ objective: { text: "build a house", requester: "Ayla", purpose: null } }), RUN8), null],
    ["a wall for the partner (structure)", houseForPartner(input(), { ...RUN8, structure: "wall" }), null],
    ["a house `as` something else (as)", houseForPartner(input(), { ...RUN8, as: "free" }), null],
    ["a house for another player (name of for)", houseForPartner(input(), { ...RUN8, for: "Tom" }), null],
    ["no pending move (villageMove)", houseForPartner(input({ villageMove: undefined }), RUN8), null],
    ["the partner's house begun here (partnerBegun)", houseForPartner(input({ villageMove: { partner: "Ayla", room: null, partnerBegun: true } }), RUN8), null],
    ["a null `for` (type of for)", houseForPartner(input(), { ...RUN8, for: null }), null],
    ["a null step", houseForPartner(input(), null), null],
    ["an undefined step", houseForPartner(input(), undefined), null],
    ["a wait with for (skill)", houseForPartner(input(), { ...RUN8, skill: "wait" }), null],
  ];
  for (const [label, actual, expected] of rows) assert.equal(actual, expected, label);
});

test("a refused own house for the partner is answered with the fact after the schema's words; another step is answered with its words alone", () => {
  const error = stepSchema.safeParse(RUN8).error!;
  const text = stepFault(input(), RUN8, error, new Map());
  assert.ok(text.startsWith("step: "), text);
  assert.ok(text.endsWith(`. ${FACT}`), text);
  const pen = { ...RUN8, structure: "pen" };
  const plain = stepFault(input(), pen, stepSchema.safeParse(pen).error!, new Map());
  assert.equal(plain.includes("has a house already"), false, plain);
});

test("a refused step without own gets no house fact, and a step that is no build is no house for the partner even with own", () => {
  const error = stepSchema.safeParse(RUN8).error!;
  assert.equal(stepFault(input(), RUN8_FOR, error, new Map()).includes("has a house already"), false);
  const wait = { skill: "wait", seconds: 10, for: PARTNER, own: true };
  assert.equal(houseForPartner(input(), wait), null);
  assert.equal(stepFault(input(), wait, error, new Map()).includes("has a house already"), false);
});

test("a build for the partner with no own, sent with beside and side, is told to send it without them, once in the words of the notice", () => {
  const notice = houseForPartnerNotice(stepSchema.parse(RUN8_FOR) as never, input());
  assert.equal(notice?.reason, "house-for-partner");
  assert.equal(notice?.key, "house-for-partner");
  assert.equal(notice?.message, SECOND);
});

test("a build for the partner with no place given is told the house is its own, sent again as it is", () => {
  const notice = houseForPartnerNotice(stepSchema.parse(RUN11) as never, input());
  assert.equal(notice?.message, FIRST);
});

test("no notice with nowhere to build yet (room null), or with the goal's claimed house (a door in claimHouse)", () => {
  assert.equal(houseForPartnerNotice(stepSchema.parse(RUN11) as never, input({ villageMove: { partner: "Ayla", room: null } })), null);
  assert.equal(houseForPartnerNotice(stepSchema.parse(RUN11) as never, input({ claimHouse: [{ x: 0, y: 64, z: 0 }] })), null);
});

test("a build for the partner with its room line named is sent back once, then the step sent again stands", async () => {
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Ayla's house.", step: RUN8 }, { thought: "Ayla's house.", step: RUN8_FOR }, { thought: "Ayla's house.", step: RUN8_FOR });
  const result = await mind.next(input(), signal);
  assert.equal(result.kind, "step");
  assert.deepEqual(result.kind === "step" ? result.step : null, stepSchema.parse(RUN8_FOR));
  assert.ok(JSON.stringify(action.requests[1]).includes(inRequest(FACT)), "the refused own house is answered with the fact");
  assert.ok(JSON.stringify(action.requests[2]).includes(inRequest(SECOND)), "the house for the partner is told once");
  assert.equal(action.requests.length, 3);
});

test("a build for the partner with no place given: the first send is told, the same step sent again is the gift and stands", async () => {
  const { action, mind } = scriptedMind();
  action.reply({ thought: "Gift.", step: RUN11 }, { thought: "Gift.", step: RUN11 });
  const result = await mind.next(input(), signal);
  assert.equal(result.kind, "step");
  assert.ok(JSON.stringify(action.requests[1]).includes(inRequest(FIRST)), "told once with the first ending");
  assert.equal(action.requests.length, 2);
});

/** The step the notice's json names, read back as a step: the step sent as the notice says (the json is the last `{...}` before " builds it"). */
function namedBy(notice: { readonly message: string } | null) {
  const json = /: (\{.*\}) builds it/.exec(notice?.message ?? "")?.[1];
  assert.ok(json !== undefined, notice?.message ?? "no notice");
  return stepSchema.parse(JSON.parse(json));
}

test("the step the notice names builds the bot's own home beside the partner's land; the same step for the partner, sent again without beside and side, is a gift and the bot gets no home", async () => {
  const world = mover();
  const notice = houseForPartnerNotice(stepSchema.parse(RUN8_FOR) as never, input());
  const result = await runStep(namedBy(notice), fresh(world.context));
  assert.equal(result.status, "done", detailOf(result));
  const [home] = homePlotsOf(world, "Dirk");
  assert.ok(home !== undefined && sharedSide(home, plotBox("home", HOST)) >= PLOT_CONTACT, `beside the partner's land: ${JSON.stringify(home?.min)}`);
  assert.deepEqual(world.move.done, []);
  const gifted = mover();
  const gift = await runStep(stepSchema.parse({ skill: "build", template: "rustic-small", for: PARTNER }), fresh(gifted.context));
  assert.equal(gift.status, "done", detailOf(gift));
  assert.deepEqual(gifted.homes, []);
});
