import assert from "node:assert/strict";
import test from "node:test";
import type { KnownFarm, KnownPen, PenCensus } from "./memory.ts";
import { describeOpportunities, findOpportunities, MAX_OPPORTUNITIES, opportunityLine, villageMoveHint, type OpportunityFacts } from "./opportunities.ts";
import type { BotSnapshot } from "./runtime-client.ts";
import { caringHints, caringNeeds, chooseShown, type WeightedNeed } from "./caring.ts";
import type { CaringKind } from "./caring-finders.ts";
import { RECORDED_CALLS } from "./fixtures/caring-home-light-live.test.ts";
import { PEN_SIZES } from "./building/pen.ts";
import { DRAWABLE_ACTIVITIES } from "./activity-draw.ts";
import { goalSystemPrompt } from "./llm-mind.ts";
import { goalWorst } from "./prompt-fixtures.ts";

const NOW = Date.parse("2026-10-03T12:00:00Z");
const minutesAgo = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const snapshot = (overrides: Partial<BotSnapshot> = {}): BotSnapshot => ({
  position: { x: 0, y: 64, z: 0 }, dimension: "minecraft:overworld", health: 20, food: 20, inventory: [], foods: [], mobs: [], players: [], policy: null, ...overrides,
});

const farm = (overrides: Partial<KnownFarm> = {}): KnownFarm => ({
  crop: "wheat_seeds", size: 9, centre: { x: 10, y: 63, z: -5 }, madeAt: minutesAgo(120), tendedAt: minutesAgo(40),
  state: { planted: 80, ripe: 0, empty: 0 }, ...overrides,
});

/** A sword, a pickaxe and an axe: no tool missing. */
const TOOLS = [{ name: "iron_sword", count: 1 }, { name: "iron_pickaxe", count: 1 }, { name: "iron_axe", count: 1 }];

/** A character with everything in order: a home, a bed, food, tools, a farm tended just now, nothing worn out. */
const settled = (overrides: Partial<OpportunityFacts> = {}): OpportunityFacts => ({
  now: NOW,
  snapshot: snapshot({
    inventory: [{ name: "bread", count: 8 }, { name: "red_bed", count: 1 }, ...TOOLS],
    foods: [{ name: "bread", count: 8, points: 5, saturation: 6 }],
  }),
  farms: [farm({ tendedAt: minutesAgo(5) })],
  unfinished: null,
  ownHome: true,
  temporaryHouse: null,
  ...overrides,
});

const texts = (facts: OpportunityFacts) => findOpportunities(facts).map((found) => `(${found.activities.join(", ")}) ${found.text}`);

test("shown caring needs precede drawn hints and suppress gear for missing tools", () => {
  const needs: WeightedNeed[] = [
    { kind: "tools", urgency: 0.5, weighted: 0.5, basic: true, shown: true, text: "need tools" },
    { kind: "weapon", urgency: 0.7, weighted: 0.7, basic: true, shown: false, text: "need weapon" },
  ];
  const facts = settled({ farms: [], snapshot: { ...settled().snapshot, gear: { tools: [{ class: "sword", item: "stone_sword" }], armour: [] } } });
  const found = findOpportunities(facts, ["farming"], needs);
  assert.equal(found[0]?.text, "need tools");
  assert.equal(found[0]?.pressing, true);
  assert.ok(found.slice(1).every((hint) => !hint.pressing));
  for (const kind of ["weapon", "ranged", "tools", "bed"] as const) {
    const need: WeightedNeed = { ...needs[0]!, kind, shown: false };
    assert.equal(findOpportunities(facts, [], [need]).some((hint) => hint.text.startsWith("your gear:")), kind === "bed");
  }
  assert.ok(findOpportunities(facts, [], []).some((hint) => hint.text.startsWith("your gear:")));
  assert.deepEqual(findOpportunities(settled({ snapshot: snapshot() })), []);
});

test("a member's told need a bot can spare for is a care offer that names the spare, is not pressing, and shows only at a bar the feeling clears", () => {
  const carrying = (count: number) => snapshot({ inventory: [{ name: "stone_sword", count, families: ["sword"] }] });
  const offer = (weight: number, inventory: BotSnapshot = carrying(2)) => caringNeeds({
    snapshot: inventory, ownHome: true, unfinished: false, ranged: null,
    memberNeeds: [{ member: "Theo", kind: "weapon", family: "sword" }],
  }, weight);
  const neutral = offer(1).filter((need) => need.kind === "member_need");
  assert.deepEqual(neutral.map((need) => need.text), ['"Theo" of your village is short of sword; you carry a spare stone_sword: give_item it to them if you want']);
  assert.equal(neutral[0]!.urgency, 0.45);
  assert.equal(neutral[0]!.shown, true);
  assert.deepEqual(caringHints(neutral).map((hint) => hint.pressing), [false]);
  const carefree = offer(0.5).filter((need) => need.kind === "member_need");
  assert.equal(carefree.length, 1);
  assert.equal(carefree[0]!.shown, false, "a carefree persona's weight keeps it under the show bar");
  assert.equal(offer(1, carrying(1)).some((need) => need.kind === "member_need"), false, "one sword is no spare");
});

/** The member_need offers of a bot carrying `inventory` (with its free `spareInventory`, when given) for one member need. */
function careOffers(need: { kind: CaringKind; family: string }, inventory: BotSnapshot["inventory"], spareInventory?: BotSnapshot["inventory"], foodReserve?: number, foods?: BotSnapshot["foods"]): string[] {
  return caringNeeds({
    snapshot: snapshot({ inventory, ...(foods && { foods }) }), ownHome: true, unfinished: false, ranged: null,
    memberNeeds: [{ member: "Theo", ...need }], ...(spareInventory && { spareInventory }), ...(foodReserve !== undefined && { foodReserve }),
  }, 1).filter((found) => found.kind === "member_need").map((found) => found.text);
}

test("a care offer names the spare, never the best item the bag keeps, and counts only what no trade owes", () => {
  const best = { name: "diamond_sword", count: 1, families: ["sword"], durability: { maximum: 1561, remaining: 1561 } };
  const worse = { name: "wooden_sword", count: 1, families: ["sword"], durability: { maximum: 59, remaining: 59 } };
  const text = '"Theo" of your village is short of sword; you carry a spare wooden_sword: give_item it to them if you want';
  assert.deepEqual(careOffers({ kind: "weapon", family: "sword" }, [best, worse]), [text], "the best sword is kept, whatever the bag's order");
  assert.deepEqual(careOffers({ kind: "weapon", family: "sword" }, [worse, best]), [text]);
  assert.deepEqual(careOffers({ kind: "weapon", family: "sword" }, [best, worse], [best]), [], "one sword is free: the other is owed to a trade");
});

test("a care offer states the family the member is short of, in the family's own word", () => {
  assert.deepEqual(careOffers({ kind: "tools", family: "pickaxe" }, [{ name: "stone_pickaxe", count: 2, families: ["pickaxe"] }]),
    ['"Theo" of your village is short of pickaxe; you carry a spare stone_pickaxe: give_item it to them if you want']);
  assert.deepEqual(careOffers({ kind: "ranged", family: "arrow" }, [{ name: "arrow", count: 3, families: ["arrow"] }]),
    ['"Theo" of your village is short of arrow; you carry a spare arrow: give_item it to them if you want']);
});

test("a family the code has no word for is still offered: the sentence takes the family itself", () => {
  assert.deepEqual(careOffers({ kind: "weapon", family: "shield" }, [{ name: "shield", count: 2, families: ["shield"] }]),
    ['"Theo" of your village is short of shield; you carry a spare shield: give_item it to them if you want']);
});

test("a member need gets one care offer: the first family this bot can spare for", () => {
  const inventory = [{ name: "stone_sword", count: 2, families: ["sword"] }, { name: "iron_axe", count: 2, families: ["axe"] }];
  assert.deepEqual(caringNeeds({
    snapshot: snapshot({ inventory }), ownHome: true, unfinished: false, ranged: null,
    memberNeeds: [{ member: "Theo", kind: "weapon", family: "sword" }, { member: "Theo", kind: "weapon", family: "axe" }],
  }, 1).filter((found) => found.kind === "member_need").map((found) => found.text),
  ['"Theo" of your village is short of sword; you carry a spare stone_sword: give_item it to them if you want']);
});

test("a food offer names a food it can give while the rest keeps the reserve, never an avoided food", () => {
  const bread = { name: "bread", count: 3, families: ["food"] };
  const breadFoods = [{ name: "bread", count: 3, points: 5, saturation: 6 }];
  const food = '"Theo" of your village is short of food; you carry a spare bread: give_item it to them if you want';
  assert.deepEqual(careOffers({ kind: "food", family: "food" }, [bread], undefined, 10, breadFoods), [food], "15 points: one bread leaves 10, the reserve");
  assert.deepEqual(careOffers({ kind: "food", family: "food" }, [bread], undefined, 11, breadFoods), [], "one bread would leave 10, under 11");
  const rotten = [{ name: "rotten_flesh", count: 4, families: ["food", "avoided_food"] }];
  assert.deepEqual(careOffers({ kind: "food", family: "food" }, rotten, undefined, 1, [{ name: "rotten_flesh", count: 4, points: 4, saturation: 0 }]), [], "an avoided food is no spare");
});

test("a non-pressing care offer comes after the pressing hints, so a full list never cuts a pressing one", () => {
  const offer = caringNeeds({
    snapshot: snapshot({ inventory: [{ name: "stone_sword", count: 2, families: ["sword"] }] }), ownHome: true, unfinished: false, ranged: null,
    memberNeeds: [{ member: "Theo", kind: "weapon", family: "sword" }],
  }, 1).filter((found) => found.kind === "member_need");
  const found = findOpportunities({ ...settled(), village: { offered: { partner: "Ayla" } } }, [], offer);
  const pressingAt = found.findIndex((hint) => hint.pressing === true);
  assert.ok(pressingAt >= 0, "the village offer is pressing");
  assert.ok(found.findIndex((hint) => hint.text.startsWith('"Theo"')) > pressingAt, "the care offer follows the pressing hint");
});

test("a village offer is a pressing socialising hint with the best friend's name", () => {
  assert.deepEqual(findOpportunities({ ...settled(), village: { offered: { partner: "Ayla" } } }), [{
    activities: ["socialising"],
    text: `"Ayla", your best friend, does not live with you yet: go and ask them about living together; one builds beside the other, farms shared, each keeps its house`,
    pressing: true,
  }]);
});

test("a player a bot could invite is a pressing socialising hint that names them its good friend", () => {
  assert.deepEqual(findOpportunities({ ...settled(), village: { invitePlayer: { partner: "Tester" } } }), [{
    activities: ["socialising"],
    text: `"Tester", your good friend, could live beside you: talk to them about building a house touching your land`,
    pressing: true,
  }]);
});

test("a move agreed as the mover is a pressing building hint; as the host it gives none", () => {
  assert.deepEqual(findOpportunities({ ...settled(), village: { pending: { partner: "Ayla", role: "mover" } } }), [{
    activities: ["building"],
    text: `move beside "Ayla" as you agreed: build your own house, to live in, next to their land. You are the one who moves and "Ayla" stays: what you agreed is not done until your house stands there`,
    pressing: true,
    agreed: true,
  }]);
  assert.deepEqual(findOpportunities({ ...settled(), village: { pending: { partner: "Ayla", role: "host" } } }), []);
});

// What the code does now, no spec decides it: the house line comes from the caring needs and the move line from the village facts, and neither reads the other.
test("a mover with no house reads two lines that each name a house to build: the small home's step where it stands, then the move's own house next to the partner's land (the join of main's small-home line and the collaboration track's villageMoveHint)", () => {
  const mover = settled({ ownHome: false, village: { pending: { partner: "Ayla", role: "mover" } } });
  const needs = caringNeeds({ snapshot: mover.snapshot, ownHome: false, unfinished: false, ranged: null, starter: { template: "small-home-europe", blocks: 26, carried: 26, at: null } }, 1);
  assert.deepEqual(findOpportunities(mover, [], needs).map((found) => found.text).filter((text) => text.includes("house")), [
    `you have no house of your own yet, and you carry the 26 full blocks a small home takes (26 usable): {"skill":"build","template":"small-home-europe","own":true} builds it, for safe nights on land of your own; you carry no bed`,
    `move beside "Ayla" as you agreed: build your own house, to live in, next to their land. You are the one who moves and "Ayla" stays: what you agreed is not done until your house stands there`,
  ]);
});

test("while the move's small home has no door the mover's hint names the door and its build step, the sign after", () => {
  const doorStep = `{"skill":"build","template":"small-home-europe","own":true,"x":0,"y":64,"z":21}`;
  assert.deepEqual(findOpportunities({ ...settled(), village: { pending: { partner: "Ayla", role: "mover", built: true, doorStep } } }).map((found) => found.text), [
    `your house beside "Ayla" has no door yet: get a door, then ${doorStep}; after that it needs its claim sign: carry a sign and walk back to it from farther off, if the sign's spot is free`,
  ]);
});

test("while the move's house stands the mover's hint says to sign it, not to build one", () => {
  assert.deepEqual(findOpportunities({ ...settled(), village: { pending: { partner: "Ayla", role: "mover", built: true } } }), [{
    activities: ["building"],
    text: `your house beside "Ayla" still needs its claim sign: carry a sign and walk back to it from farther off, if the sign's spot is free`,
    pressing: true,
    agreed: true,
  }]);
});

test("an offered warehouse is a building hint that states what can be done, not a pressing one", () => {
  assert.deepEqual(findOpportunities({ ...settled(), village: { warehouse: true } }), [{
    activities: ["building"],
    text: "your village has no shared warehouse yet: you could build one, its chests open to every member",
  }]);
  assert.deepEqual(findOpportunities({ ...settled(), village: { offered: { partner: "Ayla" }, warehouse: true } }).map((found) => [found.activities[0], found.pressing]), [["socialising", true], ["building", undefined]]);
});

const FREE_DOOR = { x: 0, y: 64, z: 21 };
type VillageFacts = NonNullable<OpportunityFacts["village"]>;
const villageFound = (village: VillageFacts, over: Partial<OpportunityFacts> = {}) => findOpportunities({ ...settled(), ...over, village });

test("building a free house is a building hint with the count standing, not a pressing one; none while its own is unfinished", () => {
  assert.deepEqual(villageFound({ buildFree: { standing: 0 } }), [{ activities: ["building"], text: "your village has no free house for a newcomer: you could build one on your land" }]);
  assert.deepEqual(villageFound({ buildFree: { standing: 1 } }).map((found) => found.text), ["your village has 1 free house for a newcomer: you could build another"]);
  assert.deepEqual(villageFound({ buildFree: { standing: 2 } }).map((found) => found.text), ["your village has 2 free houses for a newcomer: you could build another"]);
  const unfinished = { kind: "medieval house", template: "medieval-small", site: { door: FREE_DOOR, facing: "south" as const }, part: 1, prepared: true, materials: {}, as: "free" as const };
  assert.deepEqual(villageFound({ buildFree: { standing: 0 } }, { unfinished }).filter((found) => found.text.includes("free house for")), []);
  const later = { ...unfinished, as: undefined, previous: unfinished };
  assert.deepEqual(villageFound({ buildFree: { standing: 0 } }, { unfinished: later }).filter((found) => found.text.includes("free house for")), [], "kept behind a later house");
});

test("a claim is pressing for a mover, in place of moving beside; a member's is not pressing", () => {
  assert.deepEqual(villageFound({ pending: { partner: "Ayla", role: "mover" }, claim: FREE_DOOR }), [{
    activities: ["building"],
    text: `the free house with door x=0 y=64 z=21 is for your move beside "Ayla": claim_house makes it your home, nothing to build`,
    pressing: true,
    agreed: true,
  }]);
  assert.deepEqual(villageFound({ claim: FREE_DOOR }), [{
    activities: ["building"], text: "you could claim the free house with door x=0 y=64 z=21: claim_house makes it your home",
  }]);
  assert.deepEqual(villageFound({ pending: { partner: "Ayla", role: "mover", built: true }, claim: FREE_DOOR }).map((found) => found.text), [
    `your house beside "Ayla" still needs its claim sign: carry a sign and walk back to it from farther off, if the sign's spot is free`,
  ], "its own house stands already: it is signed, nothing claimed");
  assert.deepEqual(villageFound({ pending: { partner: "Ayla", role: "host" } }), []);
});

test("the three lines of a pending mover (move, claim, sign) are marked agreed, and each puts the goal tier's sentence in its instruction; a claim with no move and a sign with no move are not (plan 2026-12-23-collab-s1-move-in-ref Task 9k, commit C)", () => {
  const mover = { partner: "Ayla", role: "mover" as const };
  const lines: readonly [string, VillageFacts][] = [
    ["move", { pending: mover }],
    ["claim", { pending: mover, claim: FREE_DOOR }],
    ["sign", { pending: { ...mover, built: true } }],
  ];
  for (const [name, village] of lines) {
    const found = villageFound(village);
    assert.equal(found.length, 1, `${name}: one line`);
    assert.equal(found[0]?.agreed, true, `${name}: marked agreed`);
    const goal = goalSystemPrompt(goalWorst().persona, DRAWABLE_ACTIVITIES, true, found.some((opportunity) => opportunity.agreed === true));
    assert.ok(goal.includes("Things marked agreed are what you agreed with someone and have not done yet: you may pick one whatever you feel like now."), `${name}: the goal instruction holds the sentence`);
  }
  assert.equal(villageFound({ claim: FREE_DOOR })[0]?.agreed, undefined, "a claim with no move is not marked");
  assert.deepEqual(villageFound({ claim: FREE_DOOR }).filter((found) => found.text.includes("claim sign")), [], "an unsigned house with no move has no sign line");
});

test("an invitation names the friend and the free house, a socialising hint that is not pressing", () => {
  assert.deepEqual(villageFound({ invite: { partner: "Tom" } }), [{
    activities: ["socialising"], text: `you could invite "Tom", your friend, to live on your village's land: a free house stands there`,
  }]);
});

test("an agreed move's line reads \"agreed\" beside its kind; a line with no agreed mark reads as before (plan 2026-12-23-collab-s1-move-in Task 9k, commit B)", () => {
  assert.equal(opportunityLine({ activities: ["building"], text: "a house", agreed: true }), "- (building, agreed) a house");
  assert.equal(opportunityLine({ activities: ["building"], text: "a house" }), "- (building) a house");
});

test("a move agreed as the mover is the village hint, ahead of an open offer", () => {
  const both = { ...settled(), village: { offered: { partner: "Theo" }, pending: { partner: "Ayla", role: "mover" as const } } };
  assert.deepEqual(findOpportunities(both).map((found) => found.text), [villageMoveHint("Ayla")]);
});

test("nothing to do when everything is in order", () => {
  assert.deepEqual(findOpportunities(settled()), []);
});

test("another member's farm is told as that member's in every farm hint (move-in Task 7)", () => {
  const memberFarm = () => "Theo";
  const older = texts(settled({ farms: [farm()], farmMember: memberFarm }));
  assert.deepEqual(older, [`(farming) "Theo"'s wheat_seeds farm around 10 63 -5, 11 blocks away, was tended 40 min ago (0 ripe then)`]);
  const ripe = texts(settled({ farms: [farm({ tendedAt: minutesAgo(5), state: { planted: 70, ripe: 10, empty: 0 } })], farmMember: memberFarm }));
  assert.deepEqual(ripe, [`(farming) "Theo"'s wheat_seeds farm 11 blocks away was tended 5 min ago (10 ripe then)`]);
});

test("with no farm of its own noted, a village farm replaces the no-farm line: whose, where and how far, the nearest (plan 2026-12-23-collab-s2b-needs Task 17a)", () => {
  const far = { centre: { x: 40, y: 63, z: 0 }, member: "Ayla" };
  const near = { centre: { x: 17, y: 63, z: 0 }, member: "Theo" };
  assert.deepEqual(texts(settled({ farms: [], villageFarms: [far, near] })), [`(farming) your village has a farm: "Theo"'s, around 17 63 0, 17 blocks away`]);
  // A farm it noted is told as before, and nothing is added for the village's.
  assert.deepEqual(texts(settled({ villageFarms: [near] })), []);
  assert.match(texts(settled({ farms: [], villageFarms: [] }))[0]!, /^\(farming\) you have no farm yet/u);
});

test("a farm tended a while ago, or left with ripe crops, could be harvested; one tended just now not yet", () => {
  assert.deepEqual(texts(settled({ farms: [farm()] })), ["(farming) your wheat_seeds farm around 10 63 -5, 11 blocks away, was tended 40 min ago (0 ripe then)"]);
  assert.deepEqual(texts(settled({ farms: [farm({ tendedAt: minutesAgo(5), state: { planted: 70, ripe: 10, empty: 0 } })] })), ["(farming) your wheat_seeds farm 11 blocks away was tended 5 min ago (10 ripe then)"]);
  assert.deepEqual(texts(settled({ farms: [farm({ tendedAt: minutesAgo(5) })] })), []);
});

test("the first-ripe reminder uses unrounded sampled near time", () => {
  const known = farm({ centre: { x: 40, y: 63, z: 0 }, tendedAt: minutesAgo(30), firstRipeIn: 30, paceFresh: true, state: { planted: 8, ripe: 0, empty: 0, stage: 2, ripeAge: 7 } });
  const facts = settled({ farms: [known], nearMinutes: () => ({ near: 30, unknown: 0, since: 30 }) });
  const due = "(farming) your wheat_seeds farm 40 blocks away: first crops should be ripe by now (stage 2.0/7; tend 30 min ago)";
  for (const [variant, expected] of [
    [facts, [due]],
    [{ ...facts, nearMinutes: () => ({ near: 29.99, unknown: 0.01, since: 30 }) }, []],
    [{ ...facts, nearMinutes: () => ({ near: 30.01, unknown: 0, since: 31 }) }, [due]],
    [{ ...facts, farms: [{ ...known, tendedAt: minutesAgo(25) }], nearMinutes: () => ({ near: 10, unknown: 15, since: 25 }) }, []],
    [{ ...facts, farms: [{ ...known, firstRipeIn: 0 }], nearMinutes: () => ({ near: 0, unknown: 0, since: 0 }) }, [due]],
  ] as const) assert.deepEqual(texts(variant), expected);
});

test("stopped, old or unknown estimates fall back after 20 minutes without pace text", () => {
  const known = farm({ centre: { x: 40, y: 63, z: 0 }, tendedAt: minutesAgo(25), firstRipeIn: 30, state: { planted: 8, ripe: 0, empty: 0, stage: 2, ripeAge: 7 } });
  const facts = settled({ farms: [known], nearMinutes: () => ({ near: 30, unknown: 0, since: 30 }) });
  const fallback = "(farming) your wheat_seeds farm 40 blocks away was tended 25 min ago (0 ripe then; stage 2.0/7)";
  for (const variant of [
    { ...facts, farms: [{ ...known, paceFresh: false }] },
    { ...facts, farms: [{ ...known, firstRipeIn: undefined }] },
    { ...facts, nearMinutes: () => null },
  ]) {
    assert.deepEqual(texts(variant), [fallback]);
    assert.deepEqual(texts({ ...variant, farms: [{ ...variant.farms[0]!, tendedAt: minutesAgo(19) }] }), []);
  }
  assert.deepEqual(texts({ ...facts, farms: [{ ...known, paceFresh: false, tendedAt: minutesAgo(20) }] }), [fallback.replace("25 min", "20 min")]);
});

test("observed ripe crops keep their line without near time, even with a due estimate", () => {
  const known = farm({ centre: { x: 40, y: 63, z: 0 }, tendedAt: minutesAgo(30), firstRipeIn: 30, state: { planted: 8, ripe: 2, empty: 0, stage: 2, ripeAge: 7 } });
  const facts = settled({ farms: [known], nearMinutes: () => ({ near: 30, unknown: 0, since: 30 }) });
  const line = "(farming) your wheat_seeds farm 40 blocks away was tended 30 min ago (2 ripe then; stage 2.0/7)";
  assert.deepEqual(texts(facts), [line]);
  assert.deepEqual(texts({ ...facts, nearMinutes: () => null }), [line]);
});

test("empty farmland with no crop item carried is a farming opportunity (the seeds are for the farm)", () => {
  const found = texts(settled({ farms: [farm({ tendedAt: minutesAgo(5), state: { planted: 60, ripe: 0, empty: 20 } })] }));
  assert.deepEqual(found, ["(farming) your wheat_seeds farm around 10 63 -5, 11 blocks away, has 20 empty farmland and you carry no wheat_seeds"]);
});

test("no farm yet says what a new one takes and which of the hoe and the bucket are not carried", () => {
  const none = texts(settled({ farms: [] }));
  assert.deepEqual(none, ["(farming) you have no farm yet: a new one takes a hoe, a bucket for its water and seeds to plant (wheat_seeds come from breaking grass); you carry no hoe, no bucket; get_items fetches what is missing, then farm"]);
  const ready = settled({ farms: [] });
  // The runtime reports each stack's families: a hoe is found by them, not by its name (a datapack's item of the hoes tag).
  const inventory = [...ready.snapshot.inventory, { name: "iron_sickle", count: 1, families: ["hoe"] }, { name: "water_bucket", count: 1 }];
  assert.match(texts({ ...ready, snapshot: { ...ready.snapshot, inventory } })[0]!, /seeds to plant \(wheat_seeds come from breaking grass\); get_items/u);
  assert.deepEqual(texts(settled({ farms: [], ownHome: false })), []);
});

test("the drawn activities keep their seats: a farming lover's no-farm line is not cut behind the house lines, the pressing caring and trade lines stay first", () => {
  const needs: WeightedNeed[] = ["weapon", "tools"].map((kind) => ({ kind: kind as "weapon" | "tools", urgency: 0.7, weighted: 0.7, basic: true, shown: true, text: kind }));
  const facts = settled({
    farms: [],
    // A house of her own: without one level 6 gives no no-farm line (a first farm takes a house), and the line of a house
    // still to build, which filled the list in main's case, is replaced here by an unfinished wall's.
    ownHome: true,
    unfinished: { kind: "stone wall", structure: "wall", site: { door: { x: 30, y: 64, z: 2 }, facing: "north" }, part: 1 },
    snapshot: snapshot({ food: 10 }),
    temporaryHouse: { door: { x: 4, y: 64, z: 2 }, roles: [{ role: "wall", block: "dirt", own: "oak_planks" }], shortfall: [{ item: "oak_planks", count: 34, activity: "woodcutting" }] },
    tradeNeeds: { items: ["iron_ingot"], partners: ["Theo"], offer: [{ item: "bread", count: 3 }] },
  });
  const undrawn = findOpportunities(facts, [], needs);
  assert.equal(undrawn.length, MAX_OPPORTUNITIES);
  assert.ok(!undrawn.some((found) => found.text.startsWith("you have no farm yet")));
  const drawn = findOpportunities(facts, ["farming"], needs);
  // The pressing ones stay first (the two caring lines, the trade), then the drawn activity's.
  assert.deepEqual(drawn.slice(0, 2).map((found) => found.text), ["weapon", "tools"]);
  assert.match(drawn[2]!.text, /^trade for iron_ingot/u);
  assert.equal(drawn[2]!.pressing, true);
  assert.match(drawn[3]!.text, /^you have no farm yet/u);
});

test("caring lines come first, then the drawn activity's lines, at most six", () => {
  const needs: WeightedNeed[] = ["weapon", "tools"].map((kind) => ({ kind: kind as "weapon" | "tools", urgency: 0.7, weighted: 0.7, basic: true, shown: true, text: kind }));
  for (const farmCount of [3, 4]) {
    const facts = settled({ farms: Array.from({ length: farmCount }, (_, index) => farm({ centre: { x: index * 30, y: 63, z: 0 } })), unfinished: { kind: "small house", site: { door: { x: 4, y: 64, z: 2 }, facing: "north" }, part: 1 } });
    const found = findOpportunities(facts, ["building"], needs);
    assert.equal(found.length, 6);
    assert.deepEqual(found.slice(0, 2).map((hint) => hint.text), ["weapon", "tools"]);
    assert.ok(found[2]!.text.startsWith("your unfinished small house, door at 4 64 2"));
    assert.equal(found.filter((hint) => hint.activities.includes("farming")).length, 3);
  }
  const homeless = settled({ ownHome: false, farms: Array.from({ length: 8 }, (_, index) => farm({ centre: { x: index * 30, y: 63, z: 0 } })), snapshot: snapshot() });
  const homeNeeds = caringNeeds({ snapshot: homeless.snapshot, ownHome: false, unfinished: false, ranged: null }, 1);
  const found = findOpportunities(homeless, ["farming"], homeNeeds);
  assert.equal(found.length, 6);
  // With no weapon the weapon line leads, then the house line (spec 2026-12-24-small-homes D5).
  const lineOf = (...kinds: string[]) => homeNeeds.filter((need) => kinds.includes(need.kind)).map((need) => need.text).join("; ");
  assert.deepEqual(found.slice(0, 2).map((hint) => hint.text), [lineOf("weapon"), lineOf("home", "bed")]);
  assert.equal(found[0]?.pressing, true);
});

test("the recorded call 1 of the light need: the house line first, two other needs, the drawn farm line behind them", () => {
  // Plan 2026-12-11-l6-light-at-home-a1 Task 10 test 7: bed .75, chest .7, tool_wear .6, tool_upgrade .55, home_light .55 at weight 1.
  const named = RECORDED_CALLS[0]!.map((need) => ({ ...need, text: need.kind, basic: true }));
  const needs = chooseShown(named, 1);
  const found = findOpportunities(settled({ farms: [farm()] }), ["farming"], needs);
  assert.deepEqual(found.slice(0, 3).map((hint) => ({ text: hint.text, pressing: hint.pressing })), [
    { text: "bed; chest; home_light", pressing: true },
    { text: "tool_wear", pressing: true },
    { text: "tool_upgrade", pressing: true },
  ]);
  assert.equal(found[3]?.text.startsWith("your wheat_seeds farm"), true, "the drawn activity's line follows the caring lines");
  assert.equal(found.length, 4);
});

// T9 (plan 2026-11-29-build-engine-stages-order-registry-a1): an unfinished wall is named by its start.
test("an unfinished wall is named by its start in the opportunities, with the step that resumes it", () => {
  const wall = { kind: "stone wall", template: "stone-wall", structure: "wall" as const, site: { door: { x: 10, y: 64, z: 3 }, facing: "east" as const }, part: 1, stage: 0, stages: 2, stageName: "floor" };
  assert.deepEqual(texts(settled({ ownHome: false, unfinished: wall })), ['(building) your unfinished stone wall (stage 1 of 2, floor), start at 10 64 3: {"skill":"build","structure":"wall","template":"stone-wall","x":10,"y":64,"z":3,"facing":"east"}']);
});

test("an unfinished house comes before having no home; a home's materials are one building line, by the work that gets them", () => {
  const unfinished = { kind: "small medieval house", site: { door: { x: 4, y: 64, z: 2 }, facing: "north" as const }, part: 3 };
  assert.deepEqual(texts(settled({ ownHome: false, unfinished })), ['(building) your unfinished small medieval house, door at 4 64 2: {"skill":"build","template":"medieval-small","x":4,"y":64,"z":2}'], "an old note without a template resumes the classic house of its kind");
  const staged = { kind: "rondavel", template: "rondavel", site: { door: { x: 1, y: 64, z: 2 }, facing: "north" as const }, part: 3, stage: 1, stages: 4, stageName: "walls" };
  assert.deepEqual(texts(settled({ ownHome: false, unfinished: staged })), ['(building) your unfinished rondavel (stage 2 of 4, walls), door at 1 64 2: {"skill":"build","template":"rondavel","x":1,"y":64,"z":2}']);
});

test("the gear hint names tools only and omits empty gear", () => {
  // Owner, 2026-10-07: Vex carried 100 raw iron and a stone sword, never thinking of better gear.
  const gear = {
    tools: [{ class: "pickaxe", item: "stone_pickaxe" }, { class: "axe", item: null }, { class: "sword", item: "stone_sword" }, { class: "shovel", item: null }],
    armour: [{ class: "helmet", item: null }, { class: "chestplate", item: "leather_chestplate" }, { class: "leggings", item: null }, { class: "boots", item: null }],
  };
  assert.deepEqual(texts(settled({ snapshot: { ...settled().snapshot, gear } })), [
    "(crafting) your gear: stone_pickaxe, no axe, stone_sword (better tools are crafted from what you mine and smelt)",
  ]);
  const bare = { ...gear, tools: gear.tools.map((entry) => ({ ...entry, item: null })) };
  assert.equal(texts(settled({ snapshot: { ...settled().snapshot, gear: bare } })).length, 0);
});

test("opportunities read as one line each for the goal tier", () => {
  assert.equal(describeOpportunities([]), "none that you know of");
  assert.equal(describeOpportunities([{ activities: ["crafting"], text: "you carry no bed" }, { activities: ["farming", "hunting"], text: "x" }]), "\n- (crafting) you carry no bed\n- (farming, hunting) x");
});

test("a temporary house is a home: its temporary parts and what improving it needs are said, by work", () => {
  const temporaryHouse = {
    door: { x: 4, y: 64, z: 2 },
    roles: [{ role: "wall" as const, block: "dirt", own: "oak_planks" }, { role: "roof" as const, block: "dirt", own: "spruce_planks" }],
    shortfall: [{ item: "oak_planks", count: 34, activity: "woodcutting" as const }, { item: "spruce_stairs", count: 42, activity: "crafting" as const }],
  };
  assert.deepEqual(texts(settled({ temporaryHouse })), [
    "(building) your house at door 4 64 2 is temporary: wall dirt, roof dirt (the house's own: oak_planks, spruce_planks)",
    "(building) improving your house needs 34 more oak_planks (cutting wood); 42 more spruce_stairs (crafting)",
  ]);
  assert.deepEqual(texts(settled({ temporaryHouse: { ...temporaryHouse, roles: [] } })), []);
});

test("a temporary house's shortfall with no source seen near is said as not seen near, never as cannot be had (plan 2026-12-24-small-homes Task 6, note i)", () => {
  const temporaryHouse = {
    door: { x: 4, y: 64, z: 2 },
    roles: [{ role: "wall" as const, block: "dirt", own: "oak_planks" }],
    shortfall: [{ item: "oak_planks", count: 34, activity: "woodcutting" as const }],
    notSeen: ["oak_planks"],
  };
  assert.deepEqual(texts(settled({ temporaryHouse })), [
    "(building) your house at door 4 64 2 is temporary: wall dirt (the house's own: oak_planks)",
    "(building) improving your house needs 34 more oak_planks (cutting wood)",
    "(building) improving your house: not seen near: oak_planks; explore",
  ]);
});

const NO_PEN = "you have no pen";

const SIZE_BILL = `size ${PEN_SIZES.min} takes 22 fences and 2 fence gates`;
const NO_HOUSE_PEN = `you have no pen yet, and a pen goes only by a house of your own, which you have not finished: build a house first, then pen (${SIZE_BILL})`;
const NO_HOME_PEN = `you have no pen yet, and a pen goes only by a house of your own: set_home at your house first, then pen (${SIZE_BILL})`;
const SHORT_PEN = `you have no pen yet: ${SIZE_BILL}, and you carry 3 fences and 1 fence gate (each of one kind); get_items fetches or makes the rest, then pen build size ${PEN_SIZES.min}; a pen keeps animals by your house to breed and cull for food`;
const CARRIED_PEN = `you have no pen yet: you carry the 22 fences and 2 fence gates (each of one kind) size ${PEN_SIZES.min} takes; pen build size ${PEN_SIZES.min}; a pen keeps animals by your house to breed and cull for food`;

test("no pen says what is missing when she has no house, no home record, parts short, or parts carried, with an animal near (plan 2026-12-23 r62-fixes T4, spec D4)", () => {
  const lineOf = (facts: OpportunityFacts) => texts(facts).filter((line) => line.includes(NO_PEN));
  assert.deepEqual(lineOf(settled({ ownHome: false, pen: { made: false, animalNear: true, home: true, fences: 0, gates: 0 } })), [`(ranching) ${NO_HOUSE_PEN}`]);
  assert.deepEqual(lineOf(settled({ pen: { made: false, animalNear: true, home: false, fences: 0, gates: 0 } })), [`(ranching) ${NO_HOME_PEN}`]);
  assert.deepEqual(lineOf(settled({ pen: { made: false, animalNear: true, home: true, fences: 3, gates: 1 } })), [`(ranching) ${SHORT_PEN}`]);
  assert.deepEqual(lineOf(settled({ pen: { made: false, animalNear: true, home: true, fences: 22, gates: 2 } })), [`(ranching) ${CARRIED_PEN}`]);
  // The carried bound needs both counts: one short of either is still short (adjacent cases, test-writing T10).
  const pen = (fences: number, gates: number) => settled({ pen: { made: false, animalNear: true, home: true, fences, gates } });
  assert.deepEqual(lineOf(pen(22, 1)), [`(ranching) ${SHORT_PEN.replace("3 fences and 1 fence gate", "22 fences and 1 fence gate")}`]);
  assert.deepEqual(lineOf(pen(21, 2)), [`(ranching) ${SHORT_PEN.replace("3 fences and 1 fence gate", "21 fences and 2 fence gates")}`]);
  // A count of one takes the singular: "1 fence", "1 fence gate" (the carried counts read the same way as the bill's).
  assert.deepEqual(lineOf(pen(1, 2)), [`(ranching) ${SHORT_PEN.replace("3 fences and 1 fence gate", "1 fence and 2 fence gates")}`]);
});

test("no pen offers nothing once a pen is made, or with no animal near, or with no pen fact (plan 2026-12-23 r62-fixes T4, spec D4)", () => {
  const cases: OpportunityFacts[] = [
    settled({ pen: { made: true, animalNear: true, home: true, fences: 0, gates: 0 } }),
    settled({ pen: { made: false, animalNear: false, home: true, fences: 0, gates: 0 } }),
    settled(),
  ];
  for (const facts of cases) assert.equal(texts(facts).some((line) => line.includes(NO_PEN)), false);
});

/** A pen whose gate is 50 blocks from the settled bot (30 east, 40 south), with the census given. */
const PEN_GATE = { x: 30, y: 64, z: 40 };
const penNote = (census: KnownPen["census"], previous?: KnownPen["previous"]): KnownPen => ({
  state: "ready", box: { min: { x: 25, y: 64, z: 35 }, max: { x: 35, y: 67, z: 45 } }, gate: PEN_GATE, facing: "north", size: 5,
  dimension: "minecraft:overworld", madeAt: minutesAgo(300), homeDoor: { x: 0, y: 64, z: 2 }, census, ...(previous && { previous }),
});
const censusOf = (overrides: Partial<PenCensus> = {}): PenCensus => ({ seenAt: minutesAgo(3), changedAt: minutesAgo(3), animals: [], gateOpen: null, gateMissing: 0, gone: 0, ...overrides });
const penTexts = (penNoteFact: KnownPen | null | undefined) => texts(settled(penNoteFact === undefined ? {} : { penNotes: penNoteFact === null ? [] : [penNoteFact] })).filter((line) => line.includes("your pen"));

test("pen line with two kinds and young: adults in the count, the young in brackets, most animals first (plan 2026-12-14-animal-farm-herd e4)", () => {
  const census = censusOf({ animals: [{ name: "sheep", adults: 1, young: 0 }, { name: "cow", adults: 2, young: 1 }] });
  assert.deepEqual(penTexts(penNote(census)), ["(ranching) your pen 50 blocks away: 2 cow (1 young), 1 sheep; 3 min ago"]);
});

test("pen line with fewer, gate open and fences gone (plan 2026-12-14-animal-farm-herd e4)", () => {
  const previous = censusOf({ animals: [{ name: "cow", adults: 3, young: 0 }] });
  const census = censusOf({ animals: [{ name: "cow", adults: 2, young: 0 }], gateOpen: true, gone: 2 });
  assert.deepEqual(penTexts(penNote(census, previous)), ["(ranching) your pen 50 blocks away: 2 cow; 3 min ago; 1 fewer cow; gate open; 2 fences gone"]);
});

test("pen line with a kind of unchanged count: no fewer clause for it (plan 2026-12-14-animal-farm-herd e4)", () => {
  const previous = censusOf({ animals: [{ name: "cow", adults: 3, young: 0 }, { name: "sheep", adults: 2, young: 0 }] });
  const census = censusOf({ animals: [{ name: "cow", adults: 2, young: 0 }, { name: "sheep", adults: 2, young: 0 }] });
  assert.deepEqual(penTexts(penNote(census, previous)), ["(ranching) your pen 50 blocks away: 2 cow, 2 sheep; 3 min ago; 1 fewer cow"]);
});

test("pen line with gates missing: one or two, and no clause for none (plan 2026-12-14-animal-farm-herd e4)", () => {
  const cow = [{ name: "cow", adults: 1, young: 0 }];
  assert.deepEqual(penTexts(penNote(censusOf({ animals: cow, gateMissing: 1 }))), ["(ranching) your pen 50 blocks away: 1 cow; 3 min ago; 1 gates missing"]);
  assert.deepEqual(penTexts(penNote(censusOf({ animals: cow, gateMissing: 2 }))), ["(ranching) your pen 50 blocks away: 1 cow; 3 min ago; 2 gates missing"]);
  assert.deepEqual(penTexts(penNote(censusOf({ animals: cow, gateMissing: 0 }))), ["(ranching) your pen 50 blocks away: 1 cow; 3 min ago"]);
});

test("pen line for an empty pen and for one not seen yet (plan 2026-12-14-animal-farm-herd e4)", () => {
  assert.deepEqual(penTexts(penNote(censusOf())), ["(ranching) your pen 50 blocks away: empty, 3 min ago"]);
  assert.deepEqual(penTexts(penNote(undefined)), ["(ranching) your pen 50 blocks away: not seen yet"]);
});

test("pen line names four kinds with no more clause (plan 2026-12-14-animal-farm-herd e4)", () => {
  const animals = ["cow", "sheep", "pig", "hen"].map((name, index) => ({ name, adults: 4 - index, young: 0 }));
  assert.deepEqual(penTexts(penNote(censusOf({ animals }))), ["(ranching) your pen 50 blocks away: 4 cow, 3 sheep, 2 pig, 1 hen; 3 min ago"]);
});

test("pen line counts the kinds past four and names no more than four (plan 2026-12-14-animal-farm-herd e4)", () => {
  const animals = ["cow", "sheep", "pig", "hen", "goat"].map((name, index) => ({ name, adults: 5 - index, young: 0 }));
  assert.deepEqual(penTexts(penNote(censusOf({ animals }))), ["(ranching) your pen 50 blocks away: 5 cow, 4 sheep, 3 pig, 2 hen, 1 more kinds; 3 min ago"]);
});

test("no pen line with no pen note (plan 2026-12-14-animal-farm-herd e4)", () => {
  assert.deepEqual(penTexts(null), []);
  assert.deepEqual(penTexts(undefined), []);
});

test("pen line for a pen in another dimension names it, no distance (plan 2026-12-19-l6-review-b-fixes-b Task 14)", () => {
  const census = censusOf({ animals: [{ name: "cow", adults: 2, young: 0 }] });
  const inNether = { ...penNote(census), dimension: "minecraft:the_nether" };
  assert.deepEqual(penTexts(inNether), ["(ranching) your pen is in minecraft:the_nether: 2 cow; 3 min ago"]);
  assert.deepEqual(penTexts(penNote(census)), ["(ranching) your pen 50 blocks away: 2 cow; 3 min ago"]);
});

/** A ready pen whose gate is `blocks` east of the settled bot, with `animal` when it is for one kind, and its census: `cows`/`sheep` adults seen `minutes` ago. */
function penAt(blocks: number, census: { cows?: number; sheep?: number; pigs?: number; minutes: number; gateOpen?: boolean }, animal?: string): KnownPen {
  const animals = Object.entries({ cow: census.cows, sheep: census.sheep, pig: census.pigs }).flatMap(([name, adults]) => (adults === undefined ? [] : [{ name, adults, young: 0 }]));
  const gate = { x: blocks, y: 64, z: 0 };
  return {
    state: "ready", box: { min: { x: blocks - 2, y: 64, z: -6 }, max: { x: blocks + 2, y: 67, z: 0 } }, gate, facing: "north", size: 5,
    dimension: "minecraft:overworld", madeAt: minutesAgo(300 - blocks), homeDoor: { x: 0, y: 64, z: 2 }, ...(animal !== undefined && { animal }),
    census: censusOf({ animals, seenAt: minutesAgo(census.minutes), changedAt: minutesAgo(census.minutes), gateOpen: census.gateOpen ?? null }),
  };
}
const pensHints = (pens: readonly KnownPen[]) => texts(settled({ penNotes: pens, pen: { made: true, animalNear: true, home: true, fences: 0, gates: 0 } })).filter((line) => line.startsWith("(ranching)"));

test("one pen for one kind: the head names the kind and nothing else changes (plan 2026-12-21-several-pens Task 2, row h)", () => {
  assert.deepEqual(pensHints([penAt(12, { cows: 4, minutes: 3 }, "cow")]), ["(ranching) your cow pen 12 blocks away: 4 cow; 3 min ago"]);
});

test("two pens: one line with the kinds of both summed, then one part per pen, the nearer first (plan 2026-12-21-several-pens Task 2, row i, spec D2's 132 characters)", () => {
  const line = "your 2 pens hold 6 cow, 2 sheep: cow pen 12 blocks away: 4 cow; 3 min ago | pen 30 blocks away: 2 cow, 2 sheep; 5 min ago; gate open";
  assert.equal(line.length, 132);
  const pens = [penAt(30, { cows: 2, sheep: 2, minutes: 5, gateOpen: true }), penAt(12, { cows: 4, minutes: 3 }, "cow")];
  assert.deepEqual(pensHints(pens), [`(ranching) ${line}`], "one hint for both pens, whatever the list's order");
});

test("three pens give three parts and no tail, four give three parts and ' | 1 more pen' with the head summing all four (plan 2026-12-21-several-pens Task 2, row j)", () => {
  const pens = [10, 20, 30, 40].map((blocks) => penAt(blocks, { cows: 1, minutes: 3 }));
  const three = pensHints(pens.slice(0, 3))[0] ?? "";
  assert.equal(three.split(" | ").length, 3, three);
  assert.doesNotMatch(three, /more pen/u);
  assert.match(three, /^\(ranching\) your 3 pens hold 3 cow: /u);
  const four = pensHints(pens)[0] ?? "";
  assert.equal(four.split(" | ").length, 4, four);
  assert.match(four, /^\(ranching\) your 4 pens hold 4 cow: .* \| 1 more pen$/u);
  assert.match(four, /pen 10 blocks away.*pen 20 blocks away.*pen 30 blocks away/u, "the three nearest are shown");
  assert.doesNotMatch(four, /pen 40 blocks away/u);
});

test("five pens say '2 more pens', a part names at most 2 kinds and counts the rest, and the head of pens not all seen says no more than is known (plan 2026-12-21-several-pens Task 2, task review B1, T10)", () => {
  const five = pensHints([10, 20, 30, 40, 50].map((blocks) => penAt(blocks, { cows: 1, minutes: 3 })))[0] ?? "";
  assert.match(five, /^\(ranching\) your 5 pens hold 5 cow: .* \| 2 more pens$/u);
  const kinds = penAt(12, { cows: 3, sheep: 2, pigs: 1, minutes: 3 });
  assert.match(pensHints([kinds, penAt(30, { cows: 1, minutes: 3 })])[0] ?? "", /^\(ranching\) your 2 pens hold 4 cow, 2 sheep, 1 pig: pen 12 blocks away: 3 cow, 2 sheep, 1 more kinds; 3 min ago \| pen 30 blocks away: 1 cow; 3 min ago$/u);
  const empty = (blocks: number) => penAt(blocks, { minutes: 3 });
  const { census: _census, ...unseen } = empty(30);
  assert.match(pensHints([empty(12), empty(20)])[0] ?? "", /^\(ranching\) your 2 pens hold nothing: pen 12 blocks away: empty, 3 min ago \| pen 20 blocks away: empty, 3 min ago$/u);
  assert.match(pensHints([empty(12), unseen])[0] ?? "", /^\(ranching\) your 2 pens: pen 12 blocks away: empty, 3 min ago \| pen 30 blocks away: not seen yet$/u, "an empty pen beside one not seen yet: no 'hold nothing'");
  assert.match(pensHints([unseen, { ...unseen, gate: { x: 40, y: 64, z: 0 } }])[0] ?? "", /^\(ranching\) your 2 pens: pen 30 blocks away: not seen yet \| pen 40 blocks away: not seen yet$/u, "no pen seen: no kinds clause");
});

test("the goal hints with two pens give one ranching hint, the line, and the no-pen hint stays silent (plan 2026-12-21-several-pens Task 2, row l)", () => {
  const pens = [penAt(12, { cows: 4, minutes: 3 }, "cow"), penAt(30, { cows: 2, minutes: 5 })];
  const found = texts(settled({ penNotes: pens, pen: { made: true, animalNear: true, home: true, fences: 0, gates: 0 } }));
  assert.equal(found.filter((line) => line.startsWith("(ranching)")).length, 1);
  assert.equal(found.some((line) => line.includes(NO_PEN)), false);
});

test("a pen being built, a pen of another dimension and one not seen yet are parts of the line, the other dimension last (plan 2026-12-21-several-pens Task 2)", () => {
  const building: KnownPen = { ...penAt(20, { minutes: 3 }), state: "building" };
  const { census: _census, ...unseen } = penAt(30, { minutes: 3 });
  const nether: KnownPen = { ...penAt(5, { cows: 2, minutes: 3 }, "cow"), dimension: "minecraft:the_nether" };
  const line = pensHints([nether, unseen, building])[0] ?? "";
  assert.match(line, /^\(ranching\) your 3 pens hold 2 cow: pen 20 blocks away: being built \| pen 30 blocks away: not seen yet \| cow pen is in minecraft:the_nether: 2 cow; 3 min ago$/u, line);
});

test("trade needs come first among the pressing lines, naming the nearest partners and what is carried", () => {
  const players = [{ username: "Far", position: { x: 90, y: 64, z: 0 } }, { username: "Near", position: { x: 5, y: 64, z: 0 } }, { username: "Mid", position: { x: 30, y: 64, z: 0 } }, { username: "Farther", position: { x: 99, y: 64, z: 0 } }];
  const offer = ["a", "b", "c", "d", "e", "f"].map((n, i) => ({ item: `oak_${n}`, count: i + 1 }));
  const facts = settled({ snapshot: snapshot({ food: 2, players }), tradeNeeds: { items: ["iron_ingot", "bread"], partners: ["Far", "Near", "Mid", "Farther"], offer } });
  const found = findOpportunities(facts);
  assert.deepEqual(found[0]?.activities, ["trading"]);
  assert.equal(found[0]?.text, "trade for iron_ingot, bread you could not get: ask Near, Mid, Far what they would want for it (you have 1 oak_a, 2 oak_b, 3 oak_c, 4 oak_d, 5 oak_e)");
  // Hunger is a caring need (`findOpportunities`' third argument), no longer a pressing opportunity line: nothing else presses here.
  assert.deepEqual(found.slice(1).filter((line) => line.pressing === true), []);
});

test("a trade need with nothing to offer says nothing of what is carried; with one item it does", () => {
  const line = (offer: { item: string; count: number }[]) => findOpportunities(settled({ tradeNeeds: { items: ["oak_log"], partners: ["Theo"], offer } }))[0]?.text;
  assert.deepEqual([line([]), line([{ item: "bread", count: 1 }])], [
    "trade for oak_log you could not get: ask Theo what they would want for it",
    "trade for oak_log you could not get: ask Theo what they would want for it (you have 1 bread)",
  ]);
});

const HINT = {
  wants: [
    { item: "iron_ingot", count: 3, reason: "you could not get it" },
    { item: "oak_log", count: 20, reason: "you hate cutting wood" },
    { item: "coal", count: 2, reason: "you could not get it" },
  ],
  ask: [
    { name: "Cleo", opinion: "you like Cleo", away: 42, talkedMinutes: 3, has: "bread x3, coal", said: ["bread", "coal"] },
    { name: "Theo", opinion: "you dislike Theo", away: null, talkedMinutes: 12, has: "", said: [] },
  ],
  offer: [{ item: "bread", count: 10 }],
};
const tradeText = (tradeHint: NonNullable<OpportunityFacts["tradeHint"]>) => findOpportunities(settled({ tradeHint })).map((found) => found.text);

test("the trade hint says what is missing and why, whom to ask with each opinion and place, and what could be given", () => {
  assert.deepEqual(tradeText(HINT), ["trade for 3 iron_ingot, 2 coal (you could not get it), 20 oak_log (you hate cutting wood): ask Cleo (you like Cleo; 42 blocks away, talked 3 min ago; they said they have bread x3, coal; not known whether they have iron_ingot, oak_log), Theo (you dislike Theo; out of sight, talked 12 min ago; not known whether they have iron_ingot, oak_log, coal); you could give 10 bread"]);
  const [found] = findOpportunities(settled({ tradeHint: HINT }));
  assert.deepEqual([found?.activities, found?.pressing], [["trading"], true]);
});

test("an acquaintance that said nothing of the wanted item says so; four things said with the wanted one the oldest is not called unknown", () => {
  const wants = [{ item: "oak_log", count: 20, reason: "you hate cutting wood" }];
  const cleo = { name: "Cleo", opinion: "you like Cleo", away: 42, talkedMinutes: 3, has: "", said: [] };
  const [unknown] = tradeText({ wants, ask: [cleo], offer: [] });
  assert.match(unknown!, /talked 3 min ago; not known whether they have oak_log\)/u);
  const [known] = tradeText({ wants, ask: [{ ...cleo, has: "oak_log", said: ["oak_log"] }], offer: [] });
  assert.doesNotMatch(known!, /not known/u);
  const [four] = tradeText({ wants, ask: [{ ...cleo, has: "bread x3, coal, dirt", said: ["oak_log", "bread", "coal", "dirt"] }], offer: [] });
  assert.doesNotMatch(four!, /not known/u);
  assert.match(four!, /they said they have bread x3, coal, dirt\)/u);
});

test("the trade hint with nothing to offer says nothing of giving; with nothing wanted or nobody to ask there is none", () => {
  assert.match(tradeText({ ...HINT, offer: [] })[0]!, /out of sight, talked 12 min ago; not known whether they have iron_ingot, oak_log, coal\)$/u);
  assert.deepEqual(tradeText({ ...HINT, wants: [] }), []);
  assert.deepEqual(tradeText({ ...HINT, ask: [] }), []);
});

test("the trade hint leaves the house, weapon, armour, tool and food lines byte-equal", () => {
  const needs: WeightedNeed[] = (["weapon", "food", "armour_unworn", "tools"] as const).map((kind) => ({ kind, urgency: 1, weighted: 1, basic: true, shown: true, text: `need ${kind}` }));
  const facts = settled({ temporaryHouse: { door: { x: 0, y: 64, z: 2 }, roles: [{ role: "wall", block: "dirt", own: "oak_planks" }], shortfall: [] } });
  const without = findOpportunities(facts, ["building"], needs);
  const withHint = findOpportunities({ ...facts, tradeHint: HINT }, ["building"], needs);
  assert.deepEqual(withHint.filter((found) => !found.activities.includes("trading")), without);
  assert.equal(without.length, 5);
});

test("without trade needs the opportunities are as before", () => {
  assert.deepEqual(findOpportunities(settled()), []);
  assert.deepEqual(findOpportunities(settled({ tradeNeeds: { items: [], partners: ["Theo"], offer: [] } })), []);
  assert.deepEqual(findOpportunities(settled({ tradeNeeds: { items: ["bread"], partners: [], offer: [] } })), []);
});

test("a heard need is a pressing trading opportunity with the partner and the count, at most three shown", () => {
  const found = texts(settled({ heardNeeds: [{ partner: "Lena", item: "bread", carried: 8, saidAt: NOW - 4 * 60_000 }] }));
  assert.equal(found.length, 1);
  assert.match(found[0]!, /^\(trading\) Lena said 4 min ago they need bread; you have 8: you could offer it for something you want/u);
  const heardNeeds = ["A", "B", "C", "D"].map((partner) => ({ partner, item: "bread", carried: 2, saidAt: NOW }));
  assert.equal(findOpportunities(settled({ heardNeeds })).length, 3);
});

test("a chest offer names the house's owner and what is lacked, how the ask works, never what the chest holds, no ask_chest and no kind of work, and is not pressing: it comes after the pressing lines (plan 2026-12-23-collab-s2a-chests Tasks 12, 12c and 12d)", () => {
  const trade = { partner: "Lena", item: "bread", carried: 8, saidAt: NOW };
  const facts = settled({ heardNeeds: [trade], chestOffer: { owner: "Ayla", lacked: ["bread"] } });
  const found = findOpportunities(facts);
  assert.ok(found.every((hint) => !hint.text.includes("ask_chest")), "the goal line does not name ask_chest");
  const offer = found.find((hint) => hint.text.startsWith("you lack"));
  assert.ok(offer !== undefined);
  assert.deepEqual(offer.activities, []);
  assert.equal(opportunityLine(offer), `- you lack bread: "Ayla" has a house near: you can ask them for items from their chest by whisper, at any distance (no walk there); after their yes, get_items takes them from that chest`);
  assert.equal(offer.pressing, undefined);
  assert.ok(found.indexOf(offer) > found.findIndex((hint) => hint.pressing === true));
});

test("a chest offer is of no drawn activity: a drawn socialising does not move it before the other hints", () => {
  const facts = settled({ farms: [], chestOffer: { owner: "Ayla", lacked: ["bread"] } });
  const starts = findOpportunities(facts, ["socialising"]).map((hint) => hint.text.slice(0, 8));
  assert.deepEqual(starts, ["you have", "you lack"]);
});

test("no chest offer, no chest hint; the lacked list names at most three items, then the count of the rest", () => {
  assert.equal(findOpportunities(settled({ chestOffer: undefined })).filter((hint) => hint.text.startsWith("you lack")).length, 0);
  const rows: readonly [readonly string[], string][] = [
    [["bread"], "you lack bread"],
    [["bread", "carrot", "apple"], "you lack bread, carrot, apple:"],
    [["bread", "carrot", "apple", "beef"], "you lack bread, carrot, apple and 1 more:"],
  ];
  for (const [lacked, start] of rows) {
    const [offer] = findOpportunities(settled({ chestOffer: { owner: "Ayla", lacked } })).filter((hint) => hint.text.startsWith("you lack"));
    assert.ok(offer?.text.startsWith(start), `${lacked.length} lacked: ${offer?.text}`);
  }
});

test("the offer's last ask says it was refused or unanswered, with its minutes (plan 2026-12-23-collab-s2a-chests Task 12)", () => {
  const owner = { owner: "Ayla", lacked: ["bread"] };
  const refused = texts(settled({ chestOffer: { ...owner, ended: { minutesAgo: 4, state: "refused" } } }));
  assert.ok(refused.some((line) => line.endsWith(`from that chest (you asked 4 min ago: they refused)`)), refused.join("\n"));
  const silent = texts(settled({ chestOffer: { ...owner, ended: { minutesAgo: 2, state: "no answer" } } }));
  assert.ok(silent.some((line) => line.endsWith(`from that chest (you asked 2 min ago: no answer)`)), silent.join("\n"));
});

test("an open village wall is a pressing building line that no caring weight hides", () => {
  const open = { member: true, skill: true, wall: { gates: [], standing: [], complete: true, closed: false, old: [], takeDownDue: false, runs:[{ id: "north 40,12", from: { x: 40, z: 12 }, to: { x: 40, z: 12 }, state: "to_build" as const, fill: 1, partlyStanding: false }] } };
  const hidden: WeightedNeed[] = [{ kind: "tools", urgency: 0.2, weighted: 0.1, basic: false, shown: false, text: "need tools" }];
  const found = findOpportunities(settled({ farms: [], wall: open }), [], hidden);
  assert.deepEqual(found[0], { activities: ["building"], pressing: true, text: "your village's wall is open: 1 stretch to build (north 40,12, takes 1 block)" });
});
