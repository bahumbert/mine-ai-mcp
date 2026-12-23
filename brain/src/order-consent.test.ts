import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "./actions.ts";
import type { Objective } from "./mind.ts";
import { consentRefusal, describeTrust, isTrusted, LetGoTally, letGo, NOT_TRUSTED, trustedNames, type ConsentInput } from "./order-consent.ts";
import { personaSchema, type Persona } from "./persona.ts";
import type { ProtectedArea } from "./runtime-regions.ts";
import { ENGINE_SETTINGS } from "./engine-settings.ts";
import { takeShare } from "./relations/score.ts";

const MINUTE = 60_000;

function persona(authority: readonly string[], safety: Record<string, unknown> = {}): Persona {
  // A file no longer sets `trusted` (gone: its names are the authority): the test writes it, and the untrusted values, over the parsed persona.
  const parsed = personaSchema.parse({
    id: "ayla", username: "Ayla", displayName: "Ayla", stance: "companion", description: "d", voice: "v", authority,
  });
  const { trusted, untrustedWindowMinutes } = safety as { trusted?: string[]; untrustedWindowMinutes?: number };
  return {
    ...parsed,
    settings: {
      ...parsed.settings,
      safety: {
        ...parsed.settings.safety,
        ...(trusted === undefined ? {} : { trusted }),
        ...(untrustedWindowMinutes === undefined ? {} : { untrustedWindowMinutes }),
      },
    },
  };
}

const order = (requester: string | null): Objective => ({ text: "do it", requester, purpose: null });
const give = (count: number, item = "oak_log"): Step => ({ skill: "give_item", player: "Mia", item, count });
const stacks = (...pairs: readonly (readonly [string, number])[]) => pairs.map(([name, count]) => ({ name, count }));
const area = (regionId: number, owner: string, label: string): ProtectedArea => ({ regionId, owner, label, min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } });
/** The refusal's lead for a player the character rates `score`: the score's whole number, as the prompt shows it. */
const untrusted = (name: string, score: number, rest: string): string => `${NOT_TRUSTED} you do not trust ${name} enough for that (you rate them ${score}): ${rest}`;

/** The guard's input for Mia asking Ayla (authority Server) with 40 oak_log carried, rated 0 (a stranger at the first impression); each case overrides what it tests. */
function input(overrides: Partial<ConsentInput>): ConsentInput {
  return {
    persona: persona(["Server", "*"]), otherAgents: [], objective: order("Mia"), step: give(1), score: 0,
    inventory: stacks(["oak_log", 40]), gained: () => 0, areas: [], tally: new LetGoTally(), now: 0, ...overrides,
  };
}

test("trusted names are the names of the authority, then the other names of the trusted list", () => {
  assert.deepEqual(trustedNames(persona(["Server", "Tom", "*"])), ["Server", "Tom"], "a listed bot is trusted too");
  assert.deepEqual(trustedNames(persona(["Server"], { trusted: ["Tom"] })), ["Server", "Tom"], "the trusted list adds to the authority");
  assert.deepEqual(trustedNames(persona(["Server"], { trusted: ["server"] })), ["Server"], "a name listed twice counts once, without case");
  assert.deepEqual(trustedNames(persona(["Server"], { trusted: [] })), ["Server"], "an empty list adds nothing: the console stays");
  assert.deepEqual(trustedNames(persona(["*"])), ["Server"], "the old * is dropped; the console is always listed");
});

test("isTrusted ignores case, * in the trusted list trusts anyone, and every listed name is trusted", () => {
  assert.equal(isTrusted(persona(["Server", "*"]), "server"), true);
  assert.equal(isTrusted(persona(["Server"], { trusted: ["*"] }), "anyone"), true);
  const listed = persona(["Server", "Tom"]);
  assert.equal(isTrusted(listed, "tom"), true, "a listed bot is trusted");
  assert.equal(isTrusted(listed, "Mia"), false);
});

test("an own goal, a trade hand-off and a trusted speaker are never checked, whatever the score", () => {
  const dropAll: Step = { skill: "drop_item", items: [{ item: "oak_log" }] };
  assert.equal(consentRefusal(input({ objective: order(null), step: dropAll, score: -100 })), null, "own goal is never checked");
  const handoff: Objective = { ...order(null), handoff: { kind: "give", tradeId: "t1", partner: "Mia", items: [{ item: "oak_log", count: 64 }] } };
  assert.equal(consentRefusal(input({ objective: handoff, step: give(64), score: -100 })), null, "hand-off give is never checked");
  assert.equal(consentRefusal(input({ objective: order("server"), step: dropAll, score: -100 })), null, "trusted server at -100");
});

// Plan 2026-12-23-relation-score-range Review Focus 5: a friend whose score fades below 60 between two orders is refused
// the second release, with the number. The check is pure, so each order is one call: 60 allows, 59 refuses.
test("an area of another is released only from 60 on or on a trusted word; an own area at any score; an unknown id is left to the skill", () => {
  const areas = [area(4, "Kev", "the patch")];
  const release: Step = { skill: "release_area", area: 4 };
  assert.equal(consentRefusal(input({ score: 59, step: release, areas })), untrusted("Mia", 59, "only Kev or someone you trust may have you release area #4 'the patch'"));
  assert.equal(consentRefusal(input({ score: 60, step: release, areas })), null, "a friend at 60");
  assert.equal(consentRefusal(input({ score: -100, objective: order("kev"), step: release, areas })), null, "its owner at -100");
  assert.equal(consentRefusal(input({ score: -100, step: { skill: "release_area", area: 9 }, areas })), null);
  const own = consentRefusal(input({ score: -100, step: release, areas: [area(4, "Ayla", "my field")] }));
  assert.match(own ?? "", /only you or someone you trust may have you release area #4 'my field'/u);
});

test("the house is given up for its owner at any score, and by anyone else from 60 on", () => {
  const abandon: Step = { skill: "abandon_house" };
  assert.equal(consentRefusal(input({ step: abandon, score: 59 })), untrusted("Mia", 59, "you give up your house only for your own goal or on the word of someone you trust (Server)"));
  assert.equal(consentRefusal(input({ step: abandon, score: 60 })), null, "a friend at 60");
  assert.equal(consentRefusal(input({ step: abandon, houseOwner: "Mia", score: -100 })), null, "the player it is built for, at -100");
});

// Plan 2026-11-29-destructive-orders-rest T1b, owner Q1 yes: the player a house is built for may have it given up.
test("the player a house is built for may have it given up; anyone else below 60 may not, her own house included", () => {
  const abandon: Step = { skill: "abandon_house" };
  assert.equal(consentRefusal(input({ step: abandon, houseOwner: "Mia", objective: order("mia") })), null, "the house's owner, in another case");
  assert.equal(consentRefusal(input({ step: abandon, houseOwner: "Mia", objective: order("Tom") })), untrusted("Tom", 0, "you give up the house you build for Mia only on Mia's word or on the word of someone you trust (Server)"));
  assert.equal(consentRefusal(input({ step: abandon, houseOwner: "ayla", objective: order("Tom") })), untrusted("Tom", 0, "you give up your house only for your own goal or on the word of someone you trust (Server)"), "her own house, its owner in another case");
  assert.equal(consentRefusal(input({ step: abandon, objective: order("Mia") }))?.startsWith(`${NOT_TRUSTED} `), true, "an older record names no owner");
  assert.equal(consentRefusal(input({ step: abandon, houseOwner: "Ayla", objective: order("Server") })), null, "a trusted speaker");
});

// Plan 2026-11-29-build-engine-stages-order-registry-a3 T19: a wall's give-up refusal names a wall, not a house.
test("giving up a wall on an untrusted word is refused in the wall's words", () => {
  const abandon: Step = { skill: "abandon_house" };
  assert.equal(consentRefusal(input({ step: abandon, houseStructure: "wall", houseOwner: "Mia", objective: order("Tom") })), untrusted("Tom", 0, "you give up the wall you build for Mia only on Mia's word or on the word of someone you trust (Server)"));
  assert.equal(consentRefusal(input({ step: abandon, houseStructure: "wall", objective: order("Mia") })), untrusted("Mia", 0, "you give up your wall only for your own goal or on the word of someone you trust (Server)"), "an older wall record names nobody");
});

test("a give is allowed up to the share of each item kind, one more is refused", () => {
  assert.equal(consentRefusal(input({ step: give(10) })), null);
  const refused = consentRefusal(input({ step: give(11) }));
  assert.equal(refused, untrusted("Mia", 0, "on their word you may give or drop at most 10 more oak_log for now (ask Server, or give fewer)"));
  const rare = stacks(["dirt", 64], ["diamond_pickaxe", 1]);
  assert.match(consentRefusal(input({ inventory: rare, step: give(1, "diamond_pickaxe") })) ?? "", /no more diamond_pickaxe/u, "one pickaxe is not a quarter of 65 items");
  assert.equal(consentRefusal(input({ inventory: rare, step: give(16, "dirt") })), null);
  assert.match(consentRefusal(input({ inventory: rare, step: give(17, "dirt") })) ?? "", /at most 16 more dirt/u);
});

// The score counts as its whole number, as the prompt shows it: a drifted 59.4 is 59 and 59.5 is 60, for the share and the friend band.
test("a fractional score counts as its whole number: 59.4 is 59, 59.5 is 60", () => {
  assert.equal(consentRefusal(input({ score: 59.4, step: give(39) })), null, "59.4 rounds to 59: 39 of 40 allowed");
  assert.match(consentRefusal(input({ score: 59.4, step: give(40) })) ?? "", /you rate them 59\)/u);
  assert.equal(consentRefusal(input({ score: 59.5, step: give(40) })), null, "59.5 rounds to 60: all allowed");
  const release: Step = { skill: "release_area", area: 4 };
  const areas = [area(4, "Kev", "the patch")];
  assert.match(consentRefusal(input({ score: 59.4, step: release, areas })) ?? "", /you rate them 59\)/u, "not a friend at 59.4");
  assert.equal(consentRefusal(input({ score: 59.5, step: release, areas })), null, "a friend at 59.5");
});

test("the share follows the score: none at -20 and below, a quarter at 0, half at 20, all from 60 on", () => {
  const table: readonly (readonly [number, number])[] = [[-100, 0], [-60, 0], [-20, 0], [0, 10], [20, 20], [59, 39], [60, 40], [100, 40]];
  for (const [score, allowed] of table) {
    assert.equal(consentRefusal(input({ score, step: give(allowed) })), null, `${allowed} at ${score}`);
    assert.notEqual(consentRefusal(input({ score, step: give(allowed + 1) })), null, `${allowed + 1} at ${score}`);
  }
});

test("a drop without a count asks for all carried, and one kind over the share refuses the whole drop", () => {
  const all = consentRefusal(input({ inventory: stacks(["oak_log", 30]), step: { skill: "drop_item", item: "oak_log" } }));
  assert.match(all ?? "", /at most 7 more oak_log .*or drop fewer\)$/u);
  const inventory = stacks(["oak_log", 40], ["dirt", 8]);
  const twoKinds: Step = { skill: "drop_item", items: [{ item: "oak_log", count: 10 }, { item: "dirt", count: 3 }] };
  assert.match(consentRefusal(input({ inventory, step: twoKinds })) ?? "", /at most 2 more dirt/u);
  assert.equal(consentRefusal(input({ inventory, step: { skill: "drop_item", items: [{ item: "oak_log", count: 10 }, { item: "dirt", count: 2 }] } })), null);
});

test("what the requester was given counts for the window, and stops counting one ms after it", () => {
  const tally = new LetGoTally();
  tally.record("mia", "oak_log", 10, 0);
  const inventory = stacks(["oak_log", 30], ["dirt", 40]);
  const at = (now: number, step: Step) => consentRefusal(input({ inventory, tally, now, step }));
  assert.match(at(30 * MINUTE, give(1)) ?? "", /no more oak_log/u, "floor(0.25 x (30 + 10)) - 10 = 0 at the window's end");
  assert.equal(at(30 * MINUTE, give(10, "dirt")), null, "another kind unaffected");
  assert.equal(at(30 * MINUTE + 1, give(7)), null, "the 10 given left the window: floor(0.25 x 30) = 7");
  assert.match(at(30 * MINUTE + 1, give(8)) ?? "", /at most 7 more oak_log/u);
});

test("the tally keys requester and item without case and keeps a window's entries only", () => {
  const tally = new LetGoTally();
  tally.record("Mia", "oak_log", 4, 0);
  tally.record("mia", "OAK_LOG", 3, MINUTE);
  assert.equal(tally.inWindow("MIA", "oak_log", MINUTE, 30 * MINUTE), 7);
  assert.equal(tally.inWindow("tom", "oak_log", MINUTE, 30 * MINUTE), 0);
});

test("a score that rose after a give allows the rest of the share: 10 given at 0, then 20 allows 10 more", () => {
  const tally = new LetGoTally();
  tally.record("mia", "oak_log", 10, 0);
  const inventory = stacks(["oak_log", 30]);
  assert.equal(consentRefusal(input({ inventory, tally, now: MINUTE, score: 20, step: give(10) })), null, "floor(0.5 x (30 + 10)) - 10 = 10");
  assert.notEqual(consentRefusal(input({ inventory, tally, now: MINUTE, score: 20, step: give(11) })), null);
  assert.notEqual(consentRefusal(input({ inventory, tally, now: MINUTE, score: 0, step: give(1) })), null, "a quarter of 40 is spent");
});

test("items the order's own work fetched may all go to it, plus the share of the rest", () => {
  const inventory = stacks(["oak_log", 25]);
  const gained = (item: string) => (item === "oak_log" ? 20 : 0);
  assert.equal(consentRefusal(input({ inventory, gained, step: give(21) })), null, "20 + floor(0.25 x 5)");
  assert.match(consentRefusal(input({ inventory, gained, step: give(22) })) ?? "", /at most 21 more oak_log/u);
});

test("a score of -20 refuses any give, and names the console as the one to ask", () => {
  assert.match(consentRefusal(input({ score: -20, step: give(1) })) ?? "", /no more oak_log for now \(ask Server\)$/u, "the console is a name to ask; nothing to give fewer of");
});

test("an ask above what is carried names what is carried, and no trusted name to ask", () => {
  assert.equal(consentRefusal(input({ inventory: [], step: give(1) })), untrusted("Mia", 0, "on their word you may give or drop no more oak_log (you carry none) for now (tell them no)"));
  assert.equal(consentRefusal(input({ score: 60, step: give(41) })), untrusted("Mia", 60, "on their word you may give or drop at most 40 more oak_log (you carry 40) for now (give fewer)"));
  const inventory = stacks(["oak_log", 40], ["dirt", 2]);
  const both: Step = { skill: "drop_item", items: [{ item: "oak_log", count: 11 }, { item: "dirt", count: 3 }] };
  assert.match(consentRefusal(input({ inventory, step: both })) ?? "", /at most 10 more oak_log and no more dirt \(you carry 2\) for now \(ask Server, or drop fewer\)$/u, "a kind within what is carried still names whom to ask");
});

test("a share whose product is not exact in floating point still floors to the whole number", () => {
  // Score 36 is a share of 56 / 80 = 0.7; 0.7 x 90 is 62.999999999999993 in floating point, and must give 63.
  const inventory = stacks(["oak_log", 90]);
  assert.equal(consentRefusal(input({ inventory, score: 36, step: give(63) })), null);
  assert.match(consentRefusal(input({ inventory, score: 36, step: give(64) })) ?? "", /at most 63 more oak_log/u);
});

test("the tally keeps an entry a day old and forgets an older one at the next record", () => {
  const tally = new LetGoTally();
  tally.record("mia", "oak_log", 4, 0);
  tally.record("mia", "oak_log", 3, 1_440 * MINUTE);
  assert.equal(tally.inWindow("mia", "oak_log", 1_440 * MINUTE, 1_440 * MINUTE), 7, "exactly a day old: kept");
  tally.record("mia", "oak_log", 1, 1_440 * MINUTE + 1);
  assert.equal(tally.inWindow("mia", "oak_log", 1_440 * MINUTE + 1, Number.POSITIVE_INFINITY), 4, "older than a day: forgotten");
});

test("a requester who is another bot of this world is told so, and a listed bot is trusted", () => {
  const unlisted = persona(["Server"]);
  const refused = consentRefusal(input({ persona: unlisted, otherAgents: ["Tom"], objective: order("Tom"), step: give(11) }));
  assert.match(refused ?? "", /^\[NOT_TRUSTED\] Tom is another bot of this world and you do not trust it enough \(you rate it 0\): /u);
  const listed = persona(["Server", "Tom"]);
  assert.equal(consentRefusal(input({ persona: listed, otherAgents: ["Tom"], objective: order("Tom"), step: give(11) })), null, "authority [Server, Tom]: Tom's give runs");
});

test("steps that let nothing go are never refused", () => {
  const steps = [{ skill: "go_to", x: 1, y: 2, z: 3 }, { skill: "collect_block", block: "oak_log", count: 32 }, { skill: "protect_area", player: "Steve", label: "the patch" }].map((raw) => stepSchema.parse(raw));
  for (const step of steps) assert.equal(consentRefusal(input({ step, score: -100 })), null, step.skill);
});

test("letGo counts what a give or drop took out, less what the order's work had fetched", () => {
  const none = () => 0;
  assert.deepEqual(letGo(give(5), stacks(["oak_log", 10]), stacks(["oak_log", 5]), none), [{ item: "oak_log", count: 5 }]);
  assert.deepEqual(letGo(give(20), stacks(["oak_log", 25]), stacks(["oak_log", 5]), (item) => (item === "oak_log" ? 20 : 0)), []);
  assert.deepEqual(letGo({ skill: "go_to", x: 1, y: 2, z: 3 }, stacks(["oak_log", 10]), stacks(["oak_log", 5]), none), []);
  const drop: Step = { skill: "drop_item", items: [{ item: "oak_log" }, { item: "dirt", count: 2 }] };
  assert.deepEqual(letGo(drop, stacks(["oak_log", 6], ["dirt", 9]), stacks(["dirt", 7]), none), [{ item: "oak_log", count: 6 }, { item: "dirt", count: 2 }]);
});

test("describeTrust words whom the character trusts, and the shares at the points it names, from the bands", () => {
  const bands = ENGINE_SETTINGS.relations.score.bands;
  assert.equal(takeShare(-20, bands), 0, "none at -20 or below");
  assert.equal(takeShare(0, bands), 0.25, "a quarter at 0");
  assert.equal(takeShare(20, bands), 0.5, "half at 20");
  assert.equal(takeShare(60, bands), 1, "anything at 60 or above");
  const two = describeTrust(persona(["Server"], { trusted: ["Server", "Tom"] }));
  assert.equal(two, "You trust Server and Tom with what you have. With anyone else it goes by how you rate them: you give or drop none of an item at -20 or below, up to a quarter at 0, up to half at 20, more the higher it is, and anything at 60 or above; only at 60 or above may they have you release a protected area that is not theirs or give up a house not built for them.");
  assert.match(describeTrust(persona(["Server"], { trusted: [] })), /^You trust Server with what you have\. With anyone else it goes by how you rate them: /u, "the authority's names are trusted with an empty list");
  assert.equal(describeTrust(persona(["Server"], { trusted: ["*"] })), "");
  // A parse always adds Server to authority, so the no-names persona is built by hand: authority and the trusted list empty.
  assert.match(describeTrust({ ...persona([], { trusted: [] }), authority: [] }), /^With anyone it goes by how you rate them: you give or drop none of an item at -20 or below, /u, "no names: the line starts at its anyone clause");
});

// T1b review item 1: owner Q1 lets the player a house is built for have it given up; the line must not forbid it.
test("the trust line forbids giving up only a house not built for the speaker, as the guard does", () => {
  const line = describeTrust(persona(["Server", "*"]));
  assert.match(line, /only at 60 or above may they have you release a protected area that is not theirs or give up a house not built for them\.$/u);
  assert.equal(consentRefusal(input({ step: { skill: "abandon_house" }, houseOwner: "Mia" })), null, "Mia's own house, as the line says");
});
