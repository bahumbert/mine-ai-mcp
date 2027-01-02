// The step schema, its words and its skill lines: the build templates and their registry, and the skills' usage lines.
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { describeStep, describeStepError, SKILL_NAMES, SKILL_TRAITS, type SkillName, skillUsage, stepKey, stepSchema } from "./actions.ts";
import { PEN_SIZES, planPen } from "./building/pen.ts";
import { STRUCTURE_IDS } from "./building/structures.ts";
import { TEMPLATES, templateFor, type Template } from "./building/templates.ts";
import { BUILT_IN_STANCES } from "./combat-stances.ts";
import { CHEST_FETCH_RANGE } from "./gathering/limits.ts";
import { placeWords, plotName } from "./land/places.ts";
import { PLOT_SIDES, type Plot } from "./land/plots.ts";
import { workSystemPrompt } from "./llm-mind.ts";
import { testPersona } from "./testing.ts";

test("ask_chest's schema takes one or two kinds of item, a count of 1 to 64 each, a whisper of 1 to 100 characters, and an op of take or put", () => {
  const accepts = (items: unknown, say: string = "hi", op: string = "take"): boolean => stepSchema.safeParse({ skill: "ask_chest", owner: "Ayla", op, items, say }).success;
  assert.equal(accepts([{ item: "bread", count: 3 }, { item: "oak_log", count: 2 }]), true, "two kinds");
  assert.equal(accepts([{ item: "bread", count: 3 }, { item: "oak_log", count: 2 }, { item: "dirt", count: 1 }]), false, "three kinds are refused");
  assert.equal(accepts([]), false, "one kind at least");
  assert.equal(accepts([{ item: "bread", count: 0 }]), false, "a count of 0 is refused");
  assert.equal(accepts([{ item: "bread", count: 1 }]), true, "a count of 1");
  assert.equal(accepts([{ item: "bread", count: 64 }]), true, "a count of 64");
  assert.equal(accepts([{ item: "bread", count: 65 }]), false, "a count of 65 is refused");
  assert.equal(accepts([{ item: "bread", count: 1 }], ""), false, "an empty whisper is refused");
  assert.equal(accepts([{ item: "bread", count: 1 }], "x".repeat(100)), true, "a whisper of 100 characters");
  assert.equal(accepts([{ item: "bread", count: 1 }], "x".repeat(101)), false, "a whisper of 101 characters is refused");
  assert.equal(accepts([{ item: "bread", count: 1 }], "hi", "put"), true, "an ask to put");
  assert.equal(accepts([{ item: "bread", count: 1 }], "hi", "give"), false, "no other op");
});

test("two asks of the same items that differ only in their whisper, or in count, are the same step for the failed-twice guard", () => {
  const ask = (say: string, count: number) => stepSchema.parse({ skill: "ask_chest", owner: "Ayla", op: "take", items: [{ item: "bread", count }], say });
  assert.equal(stepKey(ask("Could I take 3 bread?", 3)), stepKey(ask("Any bread to spare, Ayla?", 3)), "the wording is free");
  assert.equal(stepKey(ask("Could I take 3 bread?", 3)), stepKey(ask("Could I take 6 bread?", 6)), "the amount is free");
  assert.notEqual(stepKey(ask("hi", 3)), stepKey(stepSchema.parse({ skill: "ask_chest", owner: "Finn", op: "take", items: [{ item: "bread", count: 3 }], say: "hi" })), "the owner tells the asks apart");
});

test("the get_items line names the word food and is no longer than it was before it did (plan 2026-12-16-l6-food-first Task 2)", () => {
  const usage = skillUsage("get_items", "europe");
  assert.ok(usage.includes('item "food" gets the nearest food there is'), usage);
  assert.ok(usage.length <= 638, `${usage.length} characters, 638 before the food clause: ${usage}`);
});

test("claim_house takes the door's x, y and z, a say to the members, and nothing else (plan 2026-12-23-collab-s3-warehouse Task 11, s4-votes Task 6)", () => {
  const step = { skill: "claim_house", x: 40, y: 64, z: -9 };
  assert.deepEqual(stepSchema.parse(step), step);
  for (const missing of ["x", "y", "z"] as const) assert.equal(stepSchema.safeParse({ ...step, [missing]: undefined }).success, false, `${missing} is required`);
  for (const [y, fits] of [[-65, false], [-64, true], [320, true], [321, false], [64.5, false]] as const) assert.equal(stepSchema.safeParse({ ...step, y }).success, fits, `y ${y}`);
  for (const [say, fits] of [["may I?", true], ["x".repeat(100), true], ["x".repeat(101), false], ["", false], ["  ", false]] as const) assert.equal(stepSchema.safeParse({ ...step, say }).success, fits, `say of ${say.length}`);
  const extra = { ...step, words: "may I?" };
  assert.match(describeStepError(extra, stepSchema.safeParse(extra).error!), /claim_house takes only: "x", "y", "z", "say"/u);
  assert.equal(describeStep(stepSchema.parse(step)), "claim the free house at 40 64 -9");
  assert.equal(skillUsage("claim_house", "europe", fixture), '{"skill":"claim_house","x":<x>,"y":<y>,"z":<z>}  make the house with that door your home: it walks there itself');
});

test("farm takes a place and no coordinates (plan 2026-12-21-land-plots-w2 Task 7)", () => {
  const coordinates = { skill: "farm", crop: "wheat_seeds", x: 1 };
  assert.equal(stepSchema.safeParse(coordinates).success, false);
  assert.match(describeStepError(coordinates, stepSchema.safeParse(coordinates).error!), /farm takes only: "crop", "size", "grow", "beside", "side"/u);
  assert.deepEqual(stepSchema.parse({ skill: "farm", crop: "wheat_seeds", beside: "home", side: "east" }), { skill: "farm", crop: "wheat_seeds", beside: "home", side: "east" });
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "pen 1" }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "farm", side: "south" }).success, true);
  assert.equal(describeStep({ skill: "farm", crop: "wheat_seeds", size: 5, beside: "home", side: "east" }), "farm wheat_seeds (5x5) beside home east");
});

test("pen build takes beside and side; pen release with beside is refused naming it (plan 2026-12-21-land-plots-w2 Task 7)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "build", size: 5, beside: "home", side: "south" }), { skill: "pen", do: "build", size: 5, beside: "home", side: "south" });
  assert.equal(describeStep({ skill: "pen", do: "build", size: 5, beside: "home", side: "south" }), "pen build size 5 beside home south");
  const release = stepSchema.safeParse({ skill: "pen", do: "release", beside: "home" });
  assert.equal(release.success, false);
  assert.match(release.error?.issues.map((issue) => issue.message).join("; ") ?? "", /remove beside/u);
});

test("a direction that is no plot side is refused naming the 8 (plan 2026-12-21-land-plots-w2 Task 7)", () => {
  const behind = stepSchema.safeParse({ skill: "farm", side: "behind" });
  assert.equal(behind.success, false);
  const message = behind.error?.issues.map((issue) => issue.message).join(" ") ?? "";
  for (const side of ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"]) assert.match(message, new RegExp(side, "u"));
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 5, side: "behind" }).success, false);
});

test("every place the room line writes passes the step schema as beside: the longest side, each kind, numbered to two digits (64 plots)", () => {
  // The longest side names are "north-east", "south-east", "south-west" and "north-west" (10 characters); the room line writes "<side> of your <name>".
  const side = PLOT_SIDES.reduce((longest, candidate) => (candidate.length > longest.length ? candidate : longest));
  for (const kind of ["home", "farm", "pen"] as const) {
    const land: Plot[] = Array.from({ length: 64 }, (_, regionId) => ({ regionId, kind, centre: { x: 0, y: 64, z: 0 }, landId: 0, min: { x: 0, y: 64, z: 0 }, max: { x: 1, y: 64, z: 1 } }));
    for (const plot of land) {
      const words = placeWords(side, plotName(plot, land));
      assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", beside: words }).success, true, words);
      assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 5, beside: words }).success, true, words);
    }
  }
});

test("protect_area's step line quotes the label and names the player bare; a farm's beside prints on one line (plan 2026-12-27-fix-steering-text Task 2b)", () => {
  assert.equal(describeStep({ skill: "protect_area", player: "Tom", label: "Tom's house" }), 'protect "Tom\'s house" (around Tom)');
  assert.equal(describeStep({ skill: "farm", beside: "a\nb" }), "farm the crop it has beside a b");
});

test("a beside name is 1 to 96 characters (plan 2026-12-24-r64-houses-and-pens Task 6)", () => {
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "x".repeat(97) }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "x".repeat(96) }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "#1 small rustic house (-11600 129 -23610 to -11400 143 -23410)" }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "x" }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "farm", beside: "home\nfront" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 5, beside: "pen\t1" }).success, false);
});

test("protect_area needs a player and takes no coordinates (plan 2026-12-21-land-plots-w2 Task 7)", () => {
  assert.equal(stepSchema.safeParse({ skill: "protect_area", label: "home" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "protect_area", player: "Ayla", label: "home" }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "protect_area", player: "Ayla", label: "home", x: 1, y: 64, z: 2 }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "protect_area", player: "Ayla", label: "home", radius: 8 }).success, false);
});

/** The templates of two families, as a fixture registry: two of the medieval persona's own, one of another family. */
const fixture: ReadonlyMap<string, Template> = new Map(["medieval-small", "rustic-small", "japanese-small"].map((id) => [id, templateFor(id)!]));

test("a build gives a template of any family or a size, never both; with neither it is the persona's small house", () => {
  const step = stepSchema.parse({ skill: "build", template: "japanese-small" });
  assert.equal(step.skill === "build" && step.template, "japanese-small");
  assert.equal(describeStep(stepSchema.parse({ skill: "build", template: "japanese-small", own: true })), "build the japanese-small house for yourself");
  assert.equal(stepSchema.safeParse({ skill: "build", template: "no-such-house" }).success, false, "the template is one of the registry's ids");
  const refused = stepSchema.safeParse({ skill: "build", template: "medieval-small", size: "small" });
  assert.equal(refused.success, false);
  assert.match(refused.error ? describeStepError({ skill: "build" }, refused.error) : "", /give template or size, not both/u);
  assert.equal(stepSchema.safeParse({ skill: "build", size: "large" }).success, false, "a size is small or medium");
  const bare = stepSchema.parse({ skill: "build" });
  assert.deepEqual([bare.skill === "build" && bare.template, bare.skill === "build" && bare.size], [undefined, undefined]);
  assert.equal(describeStep(bare), "build a small house");
  assert.equal(describeStep(stepSchema.parse({ skill: "build", size: "medium", x: 1, y: 64, z: 2 })), "build a medium house at 1 64 2");
});

test("a build names the player it is for, a Minecraft username, never with own (plan sign-claims-a5 T21)", () => {
  const forBob = stepSchema.parse({ skill: "build", for: "Bob" });
  assert.equal(forBob.skill === "build" && forBob.for, "Bob");
  const refused = stepSchema.safeParse({ skill: "build", own: true, for: "Bob" });
  assert.equal(refused.success, false);
  assert.match(refused.error ? describeStepError({ skill: "build" }, refused.error) : "", /give "own":true when the house is yours .*; never both/u);
  assert.equal(stepSchema.safeParse({ skill: "build", own: false, for: "Bob" }).success, true, "own false is no own house");
  assert.equal(stepSchema.safeParse({ skill: "build", for: "not a name!" }).success, false, "a for is a Minecraft username");
  assert.equal(describeStep(stepSchema.parse({ skill: "build", structure: "house", template: "medieval-small", for: "Tester" })), "build the medieval-small house for Tester");
});

test("list_houses takes a family; abandon_house takes nothing and names a house or a wall", () => {
  const step = stepSchema.parse({ skill: "list_houses", family: "africa" });
  assert.equal(describeStep(step), 'look up the houses of the family "africa"');
  assert.equal(stepSchema.safeParse({ skill: "list_houses" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "list_houses", family: "" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "list_houses", family: "x".repeat(41) }).success, false, "a family name is short");
  assert.equal(describeStep(stepSchema.parse({ skill: "abandon_house" })), "give up your unfinished house or wall");
  assert.equal(stepSchema.safeParse({ skill: "abandon_house", extra: 1 }).success, false);
  // T19: the abandon_house line names a house or a wall, the nouns of the registry's structures (not a written list).
  assert.match(skillUsage("abandon_house", "europe", fixture), /^\{"skill":"abandon_house"\} {2}give up your unfinished house or wall for good: /u);
});

test("the build line lists the own family's house ids, says where their details are, names the other families and how to read them", () => {
  assert.equal(skillUsage("build", "europe", fixture), `{"skill":"build","template":"<id>"}  build a house near you, door facing the player it is for (else north); add "x","y","z" (the door, at walking level) to build it there: it walks there itself; it levels the site first (trees, slopes, holes) and builds in stages (floor, walls, roof...). Send it first, before fetching anything: it starts once you carry the first stage's blocks, else its result names exactly what the next stage lacks (fetch exactly those items, and at least the blocks to stand on); it stops between stages the same way; the step its result gives goes on. Your europe houses: medieval-small, rustic-small; {"skill":"list_houses","family":"<family>"} gives each one's size, materials, what its first stage takes and description. Other house families you know: east-asia: {"skill":"list_houses","family":"<family>"} shows their houses. {"skill":"build","size":"<small|medium>"} is short for your own small or medium house (give template or size, not both). Add "materials":{"<role>":"<block id>"} (roles: foundation, floor, wall, pillar, trim, roof, window, door, accent, railing) to build parts with other blocks you carry (a full block for every role but a door, which must be a door block, and window, accent and railing, which may be "air"); the house is then temporary, its parts swappable later; add "own":true when the house is yours (asked to build yourself one, or for your own goal), not the asker's; "for":"<player>" when it is that player's and they are not the one asking`);
});

test("the build line of a family with no other family has no look-up sentence", () => {
  const alone = new Map([...fixture].filter(([, template]) => template.family === "europe"));
  assert.doesNotMatch(skillUsage("build", "europe", alone), /Other house families/u);
});

test("the build line of a family the registry lacks says so instead of listing nothing", () => {
  assert.match(skillUsage("build", "atlantis", fixture), /You know no atlantis houses; other house families you know: east-asia, europe:/u);
});

test("the build line of a registry with walls keeps the house line, then names the wall step, its facings and the walls it knows (plan 2026-11-29-build-engine-stages-order-registry-a1 T10)", () => {
  const walls: ReadonlyMap<string, Template> = new Map([...fixture, ...["stone-wall", "log-palisade"].map((id) => [id, templateFor(id)!] as const)]);
  assert.equal(skillUsage("build", "europe", walls), `${skillUsage("build", "europe", fixture)}. Walls: {"skill":"build","structure":"wall","template":"<id>","x","y","z","facing":"<north|south|east|west>"} builds a straight wall whose first block stands at x y z (walking level), its front toward facing: "north" runs it east, "south" runs it west, "east" runs it south, "west" runs it north from there; send it first, before fetching anything: its result names exactly what is missing. Walls you know: stone-wall (9 long, 4 high, 41 blocks), log-palisade (9 long, 3 high, 27 blocks)`);
});

test("the list_houses line says each house line ends with the step that builds it", () => {
  assert.match(skillUsage("list_houses", "europe", fixture), /each line ends with the step that builds it/u);
  assert.doesNotMatch(skillUsage("list_houses", "europe", fixture), /then build any of them with its id/u);
});

test("improve_house names which house it works on, what it swaps when no role is listed, and that it swaps for the house's own blocks", () => {
  const line = skillUsage("improve_house", "europe");
  assert.match(line, /your home's swappable temporary parts \(else your latest temporary house's\) for the house's own blocks/u);
  assert.match(line, /the roles listed, or all but a small home's door/u);
});

test("the wait line says what it does and when to use it", () => {
  assert.equal(skillUsage("wait", "europe"), '{"skill":"wait","seconds":<5-60>,"for":"<username>"}  stand still until that player has moved, at most that long: when a result says a player must move first (out of a cell you build in)');
});

test("dig_shelter takes home: true with minutes 1 to 15 or none, and its line says it shuts you in your small home; the plain step is unchanged (plan 2026-12-24-small-homes-w2 Task 2e)", () => {
  const parses = (fields: object) => stepSchema.safeParse({ skill: "dig_shelter", ...fields }).success;
  assert.deepEqual(stepSchema.parse({ skill: "dig_shelter", home: true }), { skill: "dig_shelter", home: true });
  assert.equal(parses({ home: true, minutes: 1 }), true);
  assert.equal(parses({ home: true, minutes: 15 }), true);
  assert.equal(parses({ home: true, minutes: 16 }), false, "the 15-minute bound holds for a home too");
  assert.equal(parses({ home: false }), false, "home is only ever true");
  assert.equal(parses({}), true, "the plain step stays as it is");
  assert.equal(parses({ minutes: 16 }), false, "the plain bound is unchanged");
  assert.equal(describeStep({ skill: "dig_shelter", home: true }), "shut yourself in your small home until day");
  assert.equal(describeStep({ skill: "dig_shelter", home: true, minutes: 5 }), "shut yourself in your small home (5 min)");
  assert.equal(describeStep({ skill: "dig_shelter" }), "dig in and wait for the day");
  assert.equal(describeStep({ skill: "dig_shelter", minutes: 5 }), "dig in and wait for the day (5 min if begun by day)");
});

test("a wait takes 5 to 60 whole seconds, and optionally the player it waits for", () => {
  const parses = (fields: object) => stepSchema.safeParse({ skill: "wait", ...fields }).success;
  assert.deepEqual(stepSchema.parse({ skill: "wait", seconds: 5, for: "Tester" }), { skill: "wait", seconds: 5, for: "Tester" });
  assert.equal(parses({ seconds: 60, for: "Tester" }), true);
  assert.equal(parses({ seconds: 4, for: "Tester" }), false);
  assert.equal(parses({ seconds: 61, for: "Tester" }), false);
  assert.equal(parses({ seconds: 5.5, for: "Tester" }), false);
  assert.equal(parses({ for: "Tester" }), false, "how long");
  assert.equal(describeStep({ skill: "wait", seconds: 30, for: "Tester" }), "wait up to 30 s for Tester to move");
  assert.equal(describeStep({ skill: "wait", seconds: 30 }), "wait up to 30 s");
});

test("\"none\" in for of a wait or an explore reads as not given (plan 2026-12-26-l7-find-words Task 2 step 1)", () => {
  const wait = stepSchema.parse({ skill: "wait", seconds: 30, for: "none" });
  assert.ok(wait.skill === "wait");
  assert.equal(wait.for, undefined);
  assert.deepEqual(stepSchema.parse({ skill: "wait", seconds: 30 }), { skill: "wait", seconds: 30 });
  const explore = stepSchema.parse({ skill: "explore", toward: "east", for: "none" });
  assert.ok(explore.skill === "explore");
  assert.equal(explore.for, undefined);
  assert.equal(describeStep(explore), "explore 4 chunks east");
});

test("collect_block, get_items, farm and level_area accept ignore_claims, a boolean, absent by default; no usage line names it", () => {
  const items = [{ item: "oak_log", count: 4 }];
  const steps = [
    { skill: "collect_block", block: "oak_log" },
    { skill: "get_items", items },
    { skill: "farm", crop: "wheat_seeds" },
    { skill: "level_area", markers: "gold_block" },
  ] as const;
  for (const [step, flagged] of steps.map((step) => [step, { ...step, ignore_claims: true }] as const)) {
    assert.equal("ignore_claims" in stepSchema.parse(step), false, `${step.skill}: absent unless given`);
    assert.equal((stepSchema.parse(flagged) as { ignore_claims?: boolean }).ignore_claims, true);
    assert.equal(stepSchema.safeParse({ ...step, ignore_claims: "yes" }).success, false, `${step.skill}: a boolean only`);
    assert.doesNotMatch(skillUsage(step.skill, "europe"), /ignore_claims/u);
  }
});

test("the level_area usage names the zone's corners in brackets and no longer says \"even after walking up to them\"", () => {
  const usage = skillUsage("level_area", "europe");
  assert.match(usage, /\(they keep no block; when a player placed markers, use "markers" so they stay\)/u);
  assert.doesNotMatch(usage, /even after walking up to them/u);
});

test("build accepts ignore_claims and its line does not name it", () => {
  const step = stepSchema.parse({ skill: "build", size: "small", ignore_claims: true });
  assert.equal(step.skill === "build" && step.ignore_claims, true);
  assert.doesNotMatch(skillUsage("build", "europe", fixture), /ignore_claims/u);
});

test("pen build takes ignore_claims, a boolean, and its usage line does not name it (plan 2026-12-24-small-homes Task 8e)", () => {
  const step = stepSchema.parse({ skill: "pen", do: "build", size: 5, ignore_claims: true });
  assert.equal(step.skill === "pen" && "ignore_claims" in step && step.ignore_claims, true);
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 5, ignore_claims: "yes" }).success, false, "a boolean only");
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "release", ignore_claims: true }).success, false, "build only");
  assert.doesNotMatch(skillUsage("pen", "europe", fixture), /ignore_claims/u);
});

// The structure registry (plan 2026-11-29-build-engine-stages-order-registry T4): the step's words and refusals stay
// those taken on the code before it (1eb0273f), so a house build reads the same to the model.
// The step's words read the structure too: "build the japanese-small house for yourself" and "build a small house" above.
test("a build step names a structure of the registry, house by default, and its key keeps it", () => {
  assert.deepEqual(STRUCTURE_IDS, ["house", "wall"]);
  assert.equal(stepKey(stepSchema.parse({ skill: "build", template: "rondavel" })), '{"skill":"build","structure":"house","template":"rondavel"}');
});

test("an unknown structure is refused with today's words", () => {
  const raw = { skill: "build", structure: "tower" };
  const parsed = stepSchema.safeParse(raw);
  assert.equal(parsed.success, false, "tower is no structure of the registry");
  // The registry holds two structures since T6a (a wall): zod words the enum as a choice of both (was `expected "house"`).
  assert.equal(describeStepError(raw, parsed.error!), '✖ Invalid option: expected one of "house"|"wall"\n  → at structure');
});

// T6b (plan 2026-11-29-build-engine-stages-order-registry-a1): a step whose template and structure disagree is refused at parse,
// never built as the other kind.
test("a wall step names its structure and its template, and a step whose template and structure disagree is refused", () => {
  assert.deepEqual(stepSchema.parse({ skill: "build", structure: "wall", template: "stone-wall" }), { skill: "build", structure: "wall", template: "stone-wall" });
  const refusedWith = (raw: Record<string, unknown>) => {
    const parsed = stepSchema.safeParse(raw);
    assert.equal(parsed.success, false, JSON.stringify(raw));
    return describeStepError(raw, parsed.error!);
  };
  assert.equal(refusedWith({ skill: "build", template: "stone-wall" }), '✖ the template stone-wall is a wall: give "structure":"wall"');
  assert.equal(refusedWith({ skill: "build", structure: "wall" }), '✖ a wall names its template: "template":"<id>"');
  // Both lines are true: the house rule (template or size) and the wall's (a size is a house's).
  assert.equal(refusedWith({ skill: "build", structure: "wall", template: "stone-wall", size: "small" }), '✖ give template or size, not both\n✖ "size" is for a house: give "template"');
  assert.equal(refusedWith({ skill: "build", structure: "wall", size: "small" }), '✖ a wall names its template: "template":"<id>"\n✖ "size" is for a house: give "template"');
  assert.equal(refusedWith({ skill: "build", structure: "wall", template: "medieval-small" }), '✖ the template medieval-small is a house: give "structure":"house"');
});

test("a build step with an unknown field names the fields build takes", () => {
  const raw = { skill: "build", style: "x" };
  const parsed = stepSchema.safeParse(raw);
  assert.equal(parsed.success, false, "build has no style field");
  assert.equal(describeStepError(raw, parsed.error!),
    '✖ Unrecognized key: "style"\nbuild takes only: "structure", "template", "size", "x", "y", "z", "facing", "materials", "own", "for", "beside", "side", "as", "ignore_claims"');
});

// T7: the step's facing is one of the four sides; anything else is refused with the choices named.
test("a build step's facing is a side of the compass: a valid one parses, another word is refused", () => {
  assert.deepEqual(stepSchema.parse({ skill: "build", template: "rondavel", facing: "west" }), { skill: "build", structure: "house", template: "rondavel", facing: "west" });
  const raw = { skill: "build", template: "rondavel", facing: "up" };
  const parsed = stepSchema.safeParse(raw);
  assert.equal(parsed.success, false, "up is no side");
  assert.equal(describeStepError(raw, parsed.error!), '✖ Invalid option: expected one of "north"|"south"|"east"|"west"\n  → at facing');
});

test("ask_help's schema takes 1 or 2 items of 1 to 64 and a whisper of 1 to 100 characters, or cancel alone", () => {
  const accepts = (step: Record<string, unknown>): boolean => stepSchema.safeParse({ skill: "ask_help", ...step }).success;
  const log = { item: "spruce_log", count: 64 };
  assert.equal(accepts({ items: [log], say: "x" }), true);
  assert.equal(accepts({ items: [log, { item: "oak_log", count: 1 }], say: "x".repeat(100) }), true);
  assert.equal(accepts({ cancel: true }), true);
  for (const bad of [
    { items: [], say: "x" }, { items: [log, log, log], say: "x" }, { items: [{ ...log, count: 0 }], say: "x" }, { items: [{ ...log, count: 65 }], say: "x" },
    { items: [log], say: "" }, { items: [log], say: "x".repeat(101) }, { items: [log] }, { say: "x" }, {}, { cancel: false },
    { cancel: true, say: "x" }, { cancel: true, items: [log] }, { items: [log], say: "x", player: "Theo" },
  ]) assert.equal(accepts(bad), false, JSON.stringify(bad));
});

test("ask_help is described by what it asks or stops, has no usage line, and a reworded or recounted ask is the same step", () => {
  const ask = (say: string, count: number) => stepSchema.parse({ skill: "ask_help", items: [{ item: "spruce_log", count }, { item: "coal", count: 2 }], say });
  const cancel = stepSchema.parse({ skill: "ask_help", cancel: true });
  assert.equal(describeStep(ask("hi", 64)), "ask the village for 64 spruce_log and 2 coal");
  assert.equal(describeStep(cancel), "stop asking the village for help");
  assert.equal(skillUsage("ask_help", "europe"), "");
  assert.equal(stepKey(ask("Could you?", 64)), stepKey(ask("Please?", 8)));
  assert.notEqual(stepKey(ask("hi", 64)), stepKey(cancel));
});

test("wall takes a stretch with a block or a gate, or take_down alone, never both or neither (plan 2026-12-23-collab-s5-walls Task 13)", () => {
  const accepts = (step: Record<string, unknown>): boolean => stepSchema.safeParse({ skill: "wall", ...step }).success;
  const stretch = "north 40,12";
  assert.equal(accepts({ stretch, block: "cobblestone" }), true);
  assert.equal(accepts({ stretch: "gate north 44,12", gate: "oak_fence_gate" }), true);
  assert.equal(accepts({ stretch: "old 40,12", take_down: true }), true);
  assert.equal(accepts({ stretch: "x".repeat(40), block: "cobblestone" }), true);
  assert.equal(accepts({ stretch: "x".repeat(41), block: "cobblestone" }), false);
  for (const bad of [
    { stretch }, { block: "cobblestone" }, { stretch: " ", block: "cobblestone" }, { stretch, block: "cobblestone", gate: "oak_fence_gate" },
    { stretch, block: "cobblestone", take_down: true }, { stretch, gate: "oak_fence_gate", take_down: true }, { stretch, take_down: false }, { stretch, block: "cobblestone", count: 3 },
  ]) assert.equal(accepts(bad), false, JSON.stringify(bad));
});

test('a "take_down" sent as the stretch is refused with the right form of the step, and nothing else said (walls plan Task 18b)', () => {
  const RIGHT = /"take_down" is no wall id: .*\{"skill":"wall","stretch":"<old id>","take_down":true\}/u;
  for (const fields of [{}, { block: "cobblestone" }, { gate: "oak_fence_gate" }, { take_down: true }]) {
    const step = { skill: "wall", stretch: "take_down", ...fields };
    const parsed = stepSchema.safeParse(step);
    assert.equal(parsed.success, false, JSON.stringify(step));
    const refusal = describeStepError(step, parsed.error!);
    assert.match(refusal, RIGHT, JSON.stringify(step));
    assert.doesNotMatch(refusal, /wall takes "stretch" with "block"/u, `${JSON.stringify(step)}: one advice only`);
  }
});

test("wall is described by its stretch and material, and another stretch is another step", () => {
  const build = (stretch: string) => stepSchema.parse({ skill: "wall", stretch, block: "cobblestone" });
  assert.equal(describeStep(build("north 40,12")), "build the wall stretch north 40,12 with cobblestone");
  assert.equal(describeStep(stepSchema.parse({ skill: "wall", stretch: "gate north 44,12", gate: "oak_fence_gate" })), "put oak_fence_gate in gate north 44,12");
  assert.equal(describeStep(stepSchema.parse({ skill: "wall", stretch: "old 40,12", take_down: true })), "take down the old wall old 40,12");
  assert.notEqual(stepKey(build("north 40,12")), stepKey(build("south 40,12")));
});

// Cave choices on model-selected block fetching steps, with the other step arguments kept strict.
test("recover_items accepts no arguments beyond the skill", () => {
  assert.deepEqual(stepSchema.parse({ skill: "recover_items" }), { skill: "recover_items" });
  for (const extra of [{ x: 1, y: 64, z: 2 }, { item: "dirt" }, { recover_death_items: true }]) {
    assert.equal(stepSchema.safeParse({ skill: "recover_items", ...extra }).success, false);
  }
});

test("recover_items takes x and z together, or neither (Task 8b: the chosen pile)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "recover_items", x: 473, z: -1746 }), { skill: "recover_items", x: 473, z: -1746 });
  for (const half of [{ x: 473 }, { z: -1746 }]) {
    assert.equal(stepSchema.safeParse({ skill: "recover_items", ...half }).success, false, `only one of x, z: ${JSON.stringify(half)}`);
  }
  for (const value of [30_000_000, -30_000_000]) assert.ok(stepSchema.safeParse({ skill: "recover_items", x: value, z: value }).success, `coordinate ${value} is in range`);
  for (const value of [30_000_001, 1.5]) assert.equal(stepSchema.safeParse({ skill: "recover_items", x: value, z: 0 }).success, false, `coordinate ${value} is out of range`);
});

test("describeStep names the chosen pile's x and z when the step gives them", () => {
  assert.equal(describeStep(stepSchema.parse({ skill: "recover_items", x: 473, z: -1746 })), "recover your things at 473 -1746");
});

test("recover_items is a movement step offered only to personas who have it", () => {
  const step = stepSchema.parse({ skill: "recover_items" });
  assert.equal(describeStep(step), "recover your things");
  const usage = '{"skill":"recover_items"}  go to where you last died and pick up what you dropped there';
  assert.equal(skillUsage(step.skill, "europe"), usage);
  assert.ok(workSystemPrompt(testPersona(), false).includes(usage));
  assert.ok(workSystemPrompt(testPersona({ skills: ["recover_items"] }), false).includes(usage));
  assert.ok(!workSystemPrompt(testPersona({ skills: ["eat"] }), false).includes("recover_items"));
});

test("combat stance names trim before the 1 to 40 character bounds and reject other fields", () => {
  for (const stance of ["x", "x".repeat(40), " balanced "]) {
    assert.deepEqual(stepSchema.parse({ skill: "combat_stance", stance }), { skill: "combat_stance", stance: stance.trim() });
  }
  for (const input of [{}, { stance: "" }, { stance: "   " }, { stance: "x".repeat(41) }, { stance: "balanced", extra: true }]) {
    assert.equal(stepSchema.safeParse({ skill: "combat_stance", ...input }).success, false);
  }
});

test("combat stance is described, offered and allowed to finish in place", () => {
  assert.equal(describeStep({ skill: "combat_stance", stance: "balanced" }), "combat stance balanced");
  assert.deepEqual(SKILL_TRAITS.combat_stance, { offeredOnly: false, finishesInPlace: true });
  assert.deepEqual([...SKILL_NAMES].sort(), stepSchema.options.map((option) => option.shape.skill.value).sort());
  const usage = skillUsage("combat_stance", "europe", TEMPLATES, BUILT_IN_STANCES);
  assert.equal(usage, '{"skill":"combat_stance","stance":"<name>"}  choose your fight reflex until changed (also after death), by your character and last fights: stand_and_fight = pursue 6+, cover below 4, heal to 12, up close; balanced = pursue 12+, cover below 8, heal to 18, up close; defend_and_run = pursue 16+, cover below 12, heal to 20, bow with arrows, else up close. Takes effect at once, even mid-fight.');
  assert.equal(skillUsage("combat_stance", "europe"), usage);
});

test("short stance usage distinguishes an empty override from custom fields outside its short facts", () => {
  const usage = skillUsage("combat_stance", "europe", TEMPLATES, [
    { name: "inherited", combat: {} }, { name: "never_hide", combat: { hide: "never" } },
  ]);
  assert.ok(usage.includes("inherited = runtime defaults"));
  assert.ok(usage.includes("never_hide = custom settings (full facts on choice)"));
  assert.ok(!usage.includes("never_hide = runtime defaults"));
});

test("the equip step takes best: true", () => {
  assert.deepEqual(stepSchema.parse({ skill: "equip", best: true }), { skill: "equip", best: true });
  for (const input of [{ skill: "equip", best: true, item: "x" }, { skill: "equip" }, { skill: "equip", best: false }]) {
    assert.equal(stepSchema.safeParse(input).success, false);
  }
  assert.deepEqual(stepSchema.parse({ skill: "equip", item: "iron_sword" }), { skill: "equip", item: "iron_sword" });
});

test("describeStep says equip best", () => {
  assert.equal(describeStep({ skill: "equip", best: true }), "equip best");
  assert.equal(describeStep({ skill: "equip", item: "iron_sword" }), "equip iron_sword");
});

test("go_to takes x z alone, keeps a given y, and needs both x and z", () => {
  assert.deepEqual(stepSchema.parse({ skill: "go_to", x: 1, z: 2 }), { skill: "go_to", x: 1, z: 2 });
  assert.deepEqual(stepSchema.parse({ skill: "go_to", x: 1, y: 64, z: 2 }), { skill: "go_to", x: 1, y: 64, z: 2 });
  assert.equal(stepSchema.safeParse({ skill: "go_to", x: 1 }).success, false);
  assert.equal(describeStep({ skill: "go_to", x: 1, z: 2 }), "go to 1 2");
  assert.equal(describeStep({ skill: "go_to", x: 1, y: 64, z: 2 }), "go to 1 64 2");
});

test("the go_to usage line gives x z and says that y is optional", () => {
  assert.equal(skillUsage("go_to", "europe"), '{"skill":"go_to","x":0,"z":0}  walk to block x z, to the open floor there; add "y":<n> to go to a floor under the ground');
});

test("the ask_chest usage line says whose words the say holds and how long they may be, that the ask is a whisper at any distance and that get_items takes what is lent after a yes", () => {
  assert.equal(skillUsage("ask_chest", "europe"), '{"skill":"ask_chest","owner":"<username>","op":"take","items":[{"item":"<item id>","count":<n>}],"say":"<your words, at most 100 characters>"}  ask them for items from their chest by whisper, at any distance (no walk there); after their yes, get_items takes them from that chest');
});

test("the explore usage line names no category word in for", () => {
  assert.doesNotMatch(skillUsage("explore", "europe"), /"for":"<block/u);
});

test("block-fetching steps accept optional cave choices and reject unknown arguments", () => {
  for (const step of [
    { skill: "get_items", items: [{ item: "cobblestone", count: 3 }] },
    { skill: "collect_block", block: "stone", count: 3 },
  ] as const) {
    for (const caves of [undefined, "avoid", "accept"] as const) {
      const input = caves === undefined ? step : { ...step, caves };
      assert.deepEqual(stepSchema.parse(input), input);
    }
    for (const caves of ["always", "", 0, null]) {
      assert.equal(stepSchema.safeParse({ ...step, caves }).success, false);
    }
    for (const extra of [{ cave_caution: 0.5 }, { cave_boldness: "bold" }, { extra: true }]) {
      assert.equal(stepSchema.safeParse({ ...step, ...extra }).success, false);
    }
  }
  for (const other of [{ skill: "sleep" }, { skill: "craft_item", item: "stick", count: 1 }]) {
    assert.equal(stepSchema.safeParse({ ...other, caves: "accept" }).success, false);
  }
});

test("skill lines say what the code does, with the code's numbers", () => {
  const usage = (skill: SkillName): string => skillUsage(skill, "europe");
  assert.ok(usage("follow_player").includes("(5 without it)"), usage("follow_player"));
  assert.ok(usage("explore").includes("unless you carry a boat (it then crosses by boat)"), usage("explore"));
  assert.ok(usage("collect_block").includes("within 64 blocks"), usage("collect_block"));
  assert.ok(usage("collect_block").includes('optional "caves" as for get_items'), usage("collect_block"));
  assert.ok(usage("get_items").includes("it fetches within 64 blocks"), usage("get_items"));
  const heldClause = "into your own chest within 32 blocks when one has room and does not hold a full stack of that item yet";
  assert.equal(usage("drop_item").split(heldClause).length - 1, 1, `the held-stack clause appears once: ${usage("drop_item")}`);
  assert.ok(usage("drop_item").includes("all 36 inventory slots"), usage("drop_item"));
  assert.doesNotMatch(usage("drop_item"), /what you drop is lost/u);
  assert.ok(usage("craft_item").includes("at a crafting table near you (it walks there), else one you carry, set down; with none it makes one first (it may chop wood for it)"), usage("craft_item"));
  assert.ok(usage("level_area").includes("(it fetches the tools and fill it needs)"), usage("level_area"));
  assert.ok(usage("level_area").includes("floor of dirt (or spare stone)"), usage("level_area"));
  assert.ok(usage("level_area").includes("at most 32 by 32"), usage("level_area"));
  // No size in the line (spec D6-D7): the model never copies one, a new farm is 3x3 and a farm it knows grows by its seeds.
  // The template holds the crop alone (plan 2026-12-22-one-farm-per-order a2 Task a2-1): a template with "beside" and "side" was copied by a step that meant to tend.
  assert.equal(usage("farm").length, 808, usage("farm"));
  assert.ok(usage("farm").includes("then, on an objective of your own, makes a new one close by"), usage("farm"));
  assert.doesNotMatch(usage("farm"), /"size"|size 3, 5, 7 or 9|a size x size plot|<plot>|<direction>/u);
  assert.ok(usage("farm").startsWith('{"skill":"farm","crop":"<item to plant>"}  '), usage("farm"));
  assert.ok(usage("farm").includes('within 8 blocks of it send the crop alone, from farther also "beside":"farm" (or "farm 2")'), usage("farm"));
  // The last clause: in seeded runs 13, 14 and 17 a tender stored another member's harvest as its own.
  assert.ok(usage("farm").endsWith('a new plot takes "beside" and "side" of a place of the room line (a farm\'s name without "side", for its own crop, works on that farm); what you reap on another member\'s farm is that member\'s'), usage("farm"));
  // Plan 2027-01-01-interview-haiku-texts Task 8: the same clause on the rustic family's farm line (the family takes no difference here).
  assert.ok(skillUsage("farm", "rustic").includes('a new plot takes "beside" and "side" of a place of the room line (a farm\'s name without "side", for its own crop, works on that farm)'), skillUsage("farm", "rustic"));
});

test("a farm step with a string size is refused, a size of 4 is refused and 5 kept, and no size is kept absent (spec D6)", () => {
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", size: "5" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", size: 4 }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", size: 5 }).success, true);
  assert.deepEqual(stepSchema.parse({ skill: "farm", crop: "wheat_seeds" }), { skill: "farm", crop: "wheat_seeds" });
});

test("a farm step takes grow false only: tend without growing, and grow true or \"no\" is refused (spec D6)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "farm", crop: "wheat_seeds", grow: false }), { skill: "farm", crop: "wheat_seeds", grow: false });
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", grow: true }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", grow: "no" }).success, false);
});

test("describeStep names a farm's size only when the step gives one, and says only tend with grow false (spec D6)", () => {
  assert.equal(describeStep({ skill: "farm", crop: "wheat_seeds" }), "farm wheat_seeds");
  assert.equal(describeStep({ skill: "farm", crop: "wheat_seeds", size: 9 }), "farm wheat_seeds (9x9)");
  assert.equal(describeStep({ skill: "farm", crop: "wheat_seeds", grow: false }), "farm wheat_seeds (only tend)");
});

test("build takes its materials as a role map; a list of blocks is refused and the refusal shows the map", () => {
  const build = { skill: "build", structure: "house", size: "small" };
  assert.deepEqual(stepSchema.parse({ ...build, materials: { roof: "dirt" } }), { ...build, materials: { roof: "dirt" } });
  for (const materials of [["cobblestone", "dirt"], ["cobblestone"], []]) {
    const refused = stepSchema.safeParse({ ...build, materials });
    assert.equal(refused.success, false, JSON.stringify(materials));
    assert.equal(describeStepError({ ...build, materials }, refused.error!), '✖ materials is a map from a role to a block id, {"<role>":"<block id>"}, not a list\n  → at materials', JSON.stringify(materials));
  }
  // The map's own refusals keep zod's words.
  const attic = stepSchema.safeParse({ ...build, materials: { attic: "dirt" } });
  assert.equal(attic.success, false);
  assert.doesNotMatch(describeStepError(build, attic.error!), /not a list/u);
  assert.equal(stepSchema.safeParse({ ...build, materials: { roof: "" } }).success, false);
  assert.equal(describeStep(stepSchema.parse({ ...build, materials: { wall: "dirt", roof: "dirt" } })), "build a small house with wall dirt, roof dirt");
});

test("the build line of each family is no longer than it was before the small homes' line replaced the materials list form (guard)", () => {
  // Measured with `skillUsage("build", family)` on claude/level6-fixes before plan 2026-12-24-small-homes Task 5 (spec D6: net not above zero characters).
  const before: Readonly<Record<string, number>> = { "north-america": 2223, "east-asia": 2250, europe: 2251, africa: 2231 };
  for (const [family, length] of Object.entries(before)) assert.ok(skillUsage("build", family).length <= length, `${family}: ${skillUsage("build", family).length} > ${length}`);
});

test("set_home takes no field, is a listed skill and says what it does", () => {
  assert.deepEqual(stepSchema.parse({ skill: "set_home" }), { skill: "set_home" });
  for (const extra of [{ x: 1 }, { house: "mine" }, { name: "home" }]) assert.equal(stepSchema.safeParse({ skill: "set_home", ...extra }).success, false);
  assert.ok((SKILL_NAMES as readonly string[]).includes("set_home"));
  assert.equal(describeStep({ skill: "set_home" }), "make this house your home");
  assert.equal(skillUsage("set_home", "europe"), '{"skill":"set_home"}  make the house of yours you stand in (or the nearest within 16 blocks) your home: the house your situation calls home, where improve_house works first');
  assert.match(describeStepError({ skill: "set_home", x: 1 }, stepSchema.safeParse({ skill: "set_home", x: 1 }).error!), /set_home takes only: no fields besides skill/u);
});

test("light_zone takes a zone and an optional block, refuses a spacing and any other field, and says what it does", () => {
  assert.deepEqual(stepSchema.parse({ skill: "light_zone", zone: "interior" }), { skill: "light_zone", zone: "interior" });
  assert.deepEqual(stepSchema.parse({ skill: "light_zone", zone: "area", block: "redstone_torch" }), { skill: "light_zone", zone: "area", block: "redstone_torch" });
  // Owner O2 (2026-12-11): one spacing in code, none in the step.
  for (const bad of [{ zone: "interior", spacing: 6 }, { zone: "interior", x: 1 }, { zone: "yard" }, {}, { zone: "area", block: "Torch" }]) {
    assert.equal(stepSchema.safeParse({ skill: "light_zone", ...bad }).success, false, JSON.stringify(bad));
  }
  assert.ok((SKILL_NAMES as readonly string[]).includes("light_zone"));
  assert.equal(describeStep({ skill: "light_zone", zone: "interior" }), "light your home's inside");
  assert.equal(describeStep({ skill: "light_zone", zone: "area", block: "lantern" }), "light your home's area with lantern");
  assert.equal(skillUsage("light_zone", "europe"), '{"skill":"light_zone","zone":"interior"}  put light blocks you carry on the floor of your home\'s room; "zone":"area" does the ground around your home and your areas near it; "block" picks which you carry');
  assert.doesNotMatch(skillUsage("light_zone", "europe"), /spacing|\d+ blocks/u, "the line shows no spacing");
});

test("store_items takes items with an optional count, up to 12 kinds as drop_item does, and no other field", () => {
  assert.deepEqual(stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }, { item: "dirt", count: 10 }] }), { skill: "store_items", items: [{ item: "cobblestone" }, { item: "dirt", count: 10 }] });
  const kinds = (count: number) => Array.from({ length: count }, (_, index) => ({ item: `item_${index}` }));
  assert.equal(stepSchema.safeParse({ skill: "store_items", items: kinds(12) }).success, true, "12 kinds");
  assert.equal(stepSchema.safeParse({ skill: "store_items", items: kinds(13) }).success, false, "a 13th kind");
  for (const bad of [{ skill: "store_items" }, { skill: "store_items", items: [] }, { skill: "store_items", item: "dirt" }, { skill: "store_items", items: [{ item: "dirt", count: 0 }] }, { skill: "store_items", items: [{ item: "dirt" }], x: 1 }]) {
    assert.equal(stepSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.ok((SKILL_NAMES as readonly string[]).includes("store_items"));
  assert.equal(describeStep({ skill: "store_items", items: [{ item: "cobblestone" }, { item: "dirt", count: 10 }] }), "store all cobblestone, 10 dirt at home");
});

test("the get_items line says it first takes from the chests the bot knows within the chest fetch range, the constant's number (spec D3.3)", () => {
  const usage = skillUsage("get_items", "europe");
  assert.ok(usage.includes(`keep carried items, then return here; it first takes what the chests you know of within ${CHEST_FETCH_RANGE} blocks hold; it fetches within`), usage);
  assert.equal(CHEST_FETCH_RANGE, 1024);
});

test("the store_items line says what the code does, in the spec's words", () => {
  assert.equal(skillUsage("store_items", "europe"),'{"skill":"store_items","items":[{"item":"<item id>","count":<n>}, ...]}  walk home and put items you carry into a chest there (no "count": all of that item), so they are kept, not buried; with no chest there with room, it places a chest you carry inside your home, or beside it on your plot');
});

test("use_on takes an animal and an item, refuses any other field, is a listed skill and is described (plan 2026-12-14-animal-farm-shearing f4)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "use_on", animal: "sheep", item: "shears" }), { skill: "use_on", animal: "sheep", item: "shears" });
  for (const bad of [{ skill: "use_on" }, { skill: "use_on", animal: "sheep" }, { skill: "use_on", item: "shears" }, { skill: "use_on", animal: "Sheep", item: "shears" }, { skill: "use_on", animal: "sheep", item: "shears", count: 2 }, { skill: "use_on", animal: "sheep", item: "shears", within: {} }]) {
    assert.equal(stepSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.ok((SKILL_NAMES as readonly string[]).includes("use_on"));
  assert.equal(describeStep({ skill: "use_on", animal: "sheep", item: "shears" }), "use shears on sheep");
});

test("the use_on line is the plan's exact words: a fact about the call, no advice", () => {
  const usage = skillUsage("use_on", "europe");
  assert.equal(usage, '{"skill":"use_on","animal":"<id>","item":"<id>"}  use a carried item on grown ones of that kind near you; what you get back is yours');});

test("a breed step parses an animal and an optional food, refuses any other field, is a listed skill and describes itself (plan 2026-12-14-animal-breeding Task 10)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "breed", animal: "cow" }), { skill: "breed", animal: "cow" });
  assert.deepEqual(stepSchema.parse({ skill: "breed", animal: "cow", food: "wheat" }), { skill: "breed", animal: "cow", food: "wheat" });
  for (const bad of [{ skill: "breed" }, { skill: "breed", food: "wheat" }, { skill: "breed", animal: "Cow" }, { skill: "breed", animal: "cow", count: 2 }, { skill: "breed", animal: "cow", within: {} }]) {
    assert.equal(stepSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.ok((SKILL_NAMES as readonly string[]).includes("breed"));
  assert.equal(describeStep({ skill: "breed", animal: "cow" }), "breed cow");
  assert.equal(describeStep({ skill: "breed", animal: "cow", food: "wheat" }), "breed cow with wheat");
});

test("a breed step takes in:\"pen\" (the pen's own animals), refuses any other place, and describes it (plan 2026-12-19-l6-review-b-fixes Task 10, s1 F1)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "breed", animal: "cow", in: "pen" }), { skill: "breed", animal: "cow", in: "pen" });
  assert.deepEqual(stepSchema.parse({ skill: "breed", animal: "cow", food: "wheat", in: "pen" }), { skill: "breed", animal: "cow", food: "wheat", in: "pen" });
  for (const bad of [{ skill: "breed", animal: "cow", in: "wall" }, { skill: "breed", animal: "cow", in: "" }, { skill: "breed", animal: "cow", in: null }]) {
    assert.equal(stepSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.equal(describeStep({ skill: "breed", animal: "cow", in: "pen" }), "breed cow in the pen");
  assert.equal(describeStep({ skill: "breed", animal: "cow", food: "wheat", in: "pen" }), "breed cow with wheat in the pen");
});

test("the breed line is the plan's exact words (its prompt placement is asserted in llm-mind-budget.test.ts)", () => {
  assert.equal(
    skillUsage("breed", "europe"),
    '{"skill":"breed","animal":"<id>"}  feed two grown ones of that kind their food: a baby comes; add "in":"pen" to feed the two inside your pen (two grown there), else the two near you',
  );
});

test("the farm line has no item names and no ripening clause (the room the breed line takes; plan 2026-12-14-animal-breeding Task 10)", () => {
  const usage = skillUsage("farm", "europe");
  assert.ok(usage.includes("tilled and planted with the crop item;"), usage);
  // Plan 2026-12-20-farm-by-home-a2 Task T3: a harvest is planted from its seed, so the line asks for one or more carried, not a harvest.
  assert.ok(usage.includes("needs a hoe, one or more of the crop item (a harvest is planted from its seed: no harvest needed) and a bucket"), usage);
  for (const gone of ["wheat_seeds", "carrot", "potato", "beetroot_seeds", "ripen"]) assert.ok(!usage.includes(gone), `${gone} is still in: ${usage}`);
  // Plan 2026-12-20-farm-by-home Task t2: the farm line says a farm goes by your home, within the home area's reach.
  assert.ok(usage.includes("on a plot touching your land:"), usage);
  // Plan 2026-12-22-one-farm-per-order Task 1 step 5: no size of the plot, and no line offers "none" (the schema reads it as not given).
  assert.doesNotMatch(usage, /13 x 13|none/u);
});

test("\"none\" in beside or side of farm and pen reads as not given; any other side is still refused (plan 2026-12-22-one-farm-per-order Task 1 step 1)", () => {
  const farm = stepSchema.parse({ skill: "farm", crop: "wheat_seeds", beside: "farm 1", side: "none" });
  assert.ok(farm.skill === "farm");
  assert.equal(farm.beside, "farm 1");
  assert.equal(farm.side, undefined);
  const bare = stepSchema.parse({ skill: "farm", crop: "wheat_seeds", beside: "none" });
  assert.ok(bare.skill === "farm");
  assert.equal(bare.beside, undefined);
  const pen = stepSchema.parse({ skill: "pen", do: "build", size: 5, beside: "none", side: "north" });
  assert.ok(pen.skill === "pen");
  assert.equal(pen.beside, undefined);
  assert.equal(pen.side, "north");
  assert.equal(stepSchema.safeParse({ skill: "farm", side: "up" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 5, side: "up" }).success, false);
});

test("the pen line is the plan's exact words and shows in the work prompt only when the work call offers it (lines.pen) (plan 2026-12-14-animal-farm-pen a8)", () => {
  const usage = skillUsage("pen", "europe");
  // Plan 2026-12-19-animal-farm-pen-a4 f2: one form per `do` (the line was 255 characters, plan 2026-12-14-animal-farm-herd e5 with `bring`).
  assert.equal(usage, '{"skill":"pen","do":"build","size":<5-9>,"beside":"<plot>","side":"<direction>"}  build (or mend and shut) your pen touching your land, at a place of the room line ("beside" its plot, "side" its direction; none: its first), from fences and 2 gates you carry ("animal":"<id>": the pen for that kind only); {"skill":"pen","do":"bring","animal":"<id>"}  bring leads in that kind near you, its food held; {"skill":"pen","do":"cull","animal":"<id>","keep":<n>}  cull kills its grown ones beyond keep');
  // Plan 2026-12-22-one-farm-per-order-a2 task a2-8: how a pen of one kind is asked stands on the line, not in the built
  // pen's answer. "the pen", not "a new pen": with that kind's pen standing the same step mends it.
  assert.equal(`- ${usage}`.length, 496);
  for (const [step, told] of [
    [{ skill: "pen", do: "bring", animal: "cow" }, "pen bring cow"],
    [{ skill: "pen", do: "cull", animal: "cow", keep: 2 }, "pen cull cow keep 2"],
    [{ skill: "pen", do: "cull", animal: "cow" }, "pen cull cow"],
    [{ skill: "pen", do: "build", size: 5 }, "pen build size 5"],
    [{ skill: "pen", do: "release" }, "release your pen"],
  ] as const) assert.equal(describeStep(step), told);
  const persona = testPersona();
  assert.ok(workSystemPrompt(persona, false, false, true, false, { pen: true }).includes(`- ${usage}`), "pen offered: the line");
  assert.ok(!workSystemPrompt(persona, false, false, true, false, { pen: false }).includes(usage), "pen not offered: no line");
});

test("the pen line names the gates a new pen takes (plan 2026-12-19-l6-review-b-fixes Task 13, s2 S2)", () => {
  const gates = planPen({ x: 0, y: 0, z: 0 }, "north", PEN_SIZES.min).gates.length;
  const usage = skillUsage("pen", "europe");
  assert.ok(usage.includes(`from fences and ${gates} gates you carry (`), usage);
});

test("a refused pen step names the fields to drop or the field it needs (plan 2026-12-19-animal-farm-pen-a4 f1)", () => {
  const cases: readonly (readonly [Record<string, unknown>, string])[] = [
    [{ skill: "pen", do: "build", animal: "cow", size: 5, keep: 1 }, "pen build takes size (5-9), beside, side, animal only: remove keep"],
    [{ skill: "pen", do: "bring", animal: "cow", size: 3 }, "pen bring takes animal only: remove size"],
    [{ skill: "pen", do: "cull", animal: "cow", size: 3 }, "pen cull takes animal, keep only: remove size"],
    [{ skill: "pen", do: "release", animal: "cow", size: 5 }, "pen release takes animal only: remove size"],
    [{ skill: "pen", do: "build" }, "pen build needs size (5-9)"],
  ];
  for (const [raw, line] of cases) {
    const parsed = stepSchema.safeParse(raw);
    assert.equal(parsed.success, false, JSON.stringify(raw));
    const text = describeStepError(raw, parsed.error!);
    assert.ok(text.split("\n").some((row) => row.replace(/^✖ /u, "") === line), `${JSON.stringify(raw)} -> ${text}`);
  }
  const buildRefusal = describeStepError({ skill: "pen", do: "build", animal: "cow", size: 5, keep: 1 }, stepSchema.safeParse({ skill: "pen", do: "build", animal: "cow", size: 5, keep: 1 }).error!);
  for (const other of ["cull", "bring", "release"]) assert.ok(!buildRefusal.includes(other), `${other} in: ${buildRefusal}`);
  // The accepted forms keep their old shape (the refine's rules, now in PEN_FORMS).
  for (const ok of [{ skill: "pen", do: "build", size: 5 }, { skill: "pen", do: "bring", animal: "cow" }, { skill: "pen", do: "cull", animal: "cow" }, { skill: "pen", do: "cull", animal: "cow", keep: 2 }, { skill: "pen", do: "release" }]) {
    assert.equal(stepSchema.safeParse(ok).success, true, JSON.stringify(ok));
  }
});

test("build and release take a kind; their words name it (plan 2026-12-21-several-pens Task 4a, rows j and l)", () => {
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "build", size: 5, animal: "cow" }), { skill: "pen", do: "build", size: 5, animal: "cow" });
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "release", animal: "cow" }), { skill: "pen", do: "release", animal: "cow" });
  assert.equal(describeStep({ skill: "pen", do: "build", size: 5, animal: "cow" }), "pen build size 5 animal cow");
  assert.equal(describeStep({ skill: "pen", do: "release", animal: "cow" }), "release your cow pen");
  assert.equal(describeStep({ skill: "pen", do: "release" }), "release your pen");
  // Plan a6 p2: the offer starts at the smallest size a bring can use (5): sizes 3 and 4 hold no animal and are refused, as is 10.
  for (const size of [3, 4, 10]) assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size }).success, false, `size ${size}`);
});

test("a refused field whose value is a skill name says that skill: its line when offered, else that it is not offered now (plan 2026-12-19-animal-farm-pen-a4 f3)", () => {
  const penLine = skillUsage("pen", "europe");
  const offered = new Map<string, string>([["pen", penLine]]);
  const pen = { skill: "build", structure: "pen", size: "3" };
  const penError = stepSchema.safeParse(pen).error!;
  assert.match(describeStepError(pen, penError, offered), new RegExp(`pen is a skill: ${penLine.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "u"));
  assert.match(describeStepError(pen, penError), /pen is a skill that is not offered now: pick one of the listed skills$/u);
  // A value that is no skill name keeps the old text exactly.
  const castle = { skill: "build", structure: "castle" };
  const castleError = stepSchema.safeParse(castle).error!;
  assert.equal(describeStepError(castle, castleError, offered), z.prettifyError(castleError));
  assert.equal(describeStepError(castle, castleError), z.prettifyError(castleError));
});

// Plan 2026-12-05-pvp-by-relationship-w2 T1: the two fight steps over the runtime's `fight_player` and `call_off_fight`.
test("fight_player takes a player and optional stop_when fields in the runtime's ranges; call_off_fight takes a player", () => {
  const bare = stepSchema.parse({ skill: "fight_player", player: "Tom" });
  assert.deepEqual(bare, { skill: "fight_player", player: "Tom" });
  const stops = { target_farther_than: 12, my_health_at_most: 8, target_health_at_most: 4, hits_landed: 3, game_seconds: 30 };
  assert.deepEqual(stepSchema.parse({ skill: "fight_player", player: "Tom", stop_when: stops }), { skill: "fight_player", player: "Tom", stop_when: stops });
  assert.deepEqual(stepSchema.parse({ skill: "call_off_fight", player: "Tom" }), { skill: "call_off_fight", player: "Tom" });
  assert.equal(describeStep(stepSchema.parse({ skill: "fight_player", player: "Tom", stop_when: stops })), "fight Tom until the first stop holds (target_farther_than 12, my_health_at_most 8, target_health_at_most 4, hits_landed 3, game_seconds 30)");
  assert.equal(describeStep(bare), "fight Tom until one of you dies, runs out of reach or you call it off");
  assert.equal(describeStep(stepSchema.parse({ skill: "call_off_fight", player: "Tom" })), "call off the fight with Tom");
  assert.notEqual(stepKey(bare), stepKey(stepSchema.parse({ skill: "fight_player", player: "Ann" })), "the key tells the players apart");
});

test("a fight_player stop_when field out of the runtime's range, an unknown field or a missing player is refused", () => {
  const refused = (step: unknown) => stepSchema.safeParse(step).success === false;
  assert.ok(refused({ skill: "fight_player" }), "a fight names its player");
  assert.ok(refused({ skill: "fight_player", player: "not a name!" }), "the player is a Minecraft username");
  // Each bound of the runtime's ranges (`src/actions/fight-player/contract.ts`), both sides of it (T10): the edge is taken, the next value is not.
  const bounds: [string, accepted: number[], refused: number[]][] = [
    ["target_farther_than", [3, 64], [2.9, 64.1]], // from just above one hit's knockback
    ["my_health_at_most", [0, 20], [-1, 20.1]],
    ["target_health_at_most", [0, 20], [-1, 20.1]],
    ["hits_landed", [1, 7], [0, 1.5]],
    ["game_seconds", [1, 600], [0.9, 601]],
  ];
  for (const [field, accepted, notAccepted] of bounds) {
    for (const value of accepted) assert.ok(!refused({ skill: "fight_player", player: "Tom", stop_when: { [field]: value } }), `${field} ${value} is in range`);
    for (const value of notAccepted) assert.ok(refused({ skill: "fight_player", player: "Tom", stop_when: { [field]: value } }), `${field} ${value} is out of range`);
  }
  assert.ok(refused({ skill: "fight_player", player: "Tom", stop_when: { forever: true } }), "an unknown stop field");
  assert.ok(refused({ skill: "fight_player", player: "Tom", mercy: true }), "an unknown step field");
  assert.ok(refused({ skill: "call_off_fight" }));
  assert.ok(refused({ skill: "call_off_fight", player: "Tom", stop_when: {} }));
});

test("the fight_player and call_off_fight usage lines are the plan's exact words, with no condition on who is fought", () => {
  assert.equal(skillUsage("fight_player", "europe"), '{"skill":"fight_player","player":"<name>","stop_when":{"target_farther_than":<3-64>,"my_health_at_most":<0-20>,"target_health_at_most":<0-20>,"hits_landed":<n>,"game_seconds":<1-600>}}  fight that player or bot (it walks up first if they are within 64 blocks) until the first stop you set holds, or one of you dies, runs out of reach or you call it off; every stop is optional; your health floor (set_survival_policy engage_min_health) comes first; they stay marked afterwards (if they hit you, you hit back) until call_off_fight');
  assert.equal(skillUsage("call_off_fight", "europe"), '{"skill":"call_off_fight","player":"<name>"}  stop fighting that player and drop the mark: a later hit from them only tells you');
});

test("build takes beside (1 to 40 characters) and side, \"none\" reading as not given, and says them in its words (plan 2026-12-23-collab-s1-move-in Task 6)", () => {
  assert.equal(stepSchema.safeParse({ skill: "build", beside: "x".repeat(40) }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "build", beside: "x".repeat(41) }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "build", beside: "" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "build", side: "behind" }).success, false);
  const none = stepSchema.parse({ skill: "build", beside: "none", side: "none" });
  assert.ok(none.skill === "build");
  assert.deepEqual([none.beside, none.side], [undefined, undefined]);
  assert.equal(describeStep(stepSchema.parse({ skill: "build", beside: "Ayla's farm 2", side: "south" })), "build a small house beside Ayla's farm 2 south");
});

test("a build \"as\" warehouse or free takes beside and side, and no own, for or wall (plan collab-s3-warehouse T4)", () => {
  for (const as of ["warehouse", "free"] as const) {
    const step = stepSchema.parse({ skill: "build", as, beside: "home 1", side: "south" });
    assert.deepEqual(step, { skill: "build", structure: "house", as, beside: "home 1", side: "south" });
  }
  assert.equal(stepSchema.safeParse({ skill: "build", as: "barn" }).success, false, "no other use");
  const text = (step: unknown) => {
    const parsed = stepSchema.safeParse(step);
    return parsed.success ? "accepted" : describeStepError(step, parsed.error);
  };
  for (const owner of [{ own: true }, { own: false }, { for: "Bob" }, { own: true, for: "Bob" }]) {
    const refused = text({ skill: "build", as: "warehouse", ...owner });
    assert.match(refused, /with "as" you are its builder: leave "own" and "for" out/u, JSON.stringify(owner));
    assert.doesNotMatch(refused, /never both/u, `${JSON.stringify(owner)}: no advice to give one of the two`);
  }
  assert.match(text({ skill: "build", structure: "wall", template: "stone-wall", as: "free" }), /with "as" the structure is a house: leave "structure" out/u);
  // Its own words: the failed-step memory keys on them, so a failed build as the warehouse is not a failed home.
  assert.equal(describeStep(stepSchema.parse({ skill: "build", as: "warehouse" })), "build a small house as the village warehouse");
  assert.equal(describeStep(stepSchema.parse({ skill: "build", as: "free" })), "build a small house as a free house");
});

test("describeStep says over others' sign claims for any step that takes ignore_claims (plan 2027-01-01-interview-haiku-texts Task 1)", () => {
  assert.equal(describeStep(stepSchema.parse({ skill: "level_area", markers: "red_wool", ignore_claims: true })), "level the zone between the red_wool markers, over others' sign claims");
  assert.equal(describeStep(stepSchema.parse({ skill: "level_area", markers: "red_wool" })), "level the zone between the red_wool markers");
  assert.equal(describeStep(stepSchema.parse({ skill: "collect_block", block: "dirt", count: 1, ignore_claims: true })), "collect 1 dirt, over others' sign claims");
  assert.equal(describeStep(stepSchema.parse({ skill: "collect_block", block: "dirt", count: 1, ignore_claims: false })), "collect 1 dirt");
});

test("the wall usage line names the stretch with its block and says what a gate takes (plan 2026-12-23-collab-s5-walls Task 16)", () => {
  assert.equal(skillUsage("wall", "europe"), 'Wall: {"skill":"wall","stretch":"<id>","block":"<block id>"} builds or mends one stretch; a gate takes "gate".');
});
