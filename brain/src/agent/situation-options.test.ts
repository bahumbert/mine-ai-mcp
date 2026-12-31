// The facts, the Weigh line and the options a situation event shows the model (spec D5), from the snapshot only.
import assert from "node:assert/strict";
import test from "node:test";
import type { SkillName } from "../actions.ts";
import { SKILL_NAMES } from "../actions.ts";
import { nearestOwnHome } from "../condition.ts";
import type { CombatStanceView } from "../combat-stances.ts";
import type { LastDeath } from "../last-death.ts";
import type { Objective, KnownPlace } from "../mind.ts";
import type { Boldness } from "../persona.ts";
import { snapshotWith } from "../prompt-fixtures.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { FailedSteps } from "./failed-steps.ts";
import { HOME_STAY_LABEL } from "./shut-in-menu.ts";
import { HOME_SHELTER_FORM, HOME_SHELTER_LABEL, SHELTER_FORM, homeCloseBlocks, nightScore, situationView, weighBoldness, withPlainDig, withheldMatch, withoutShelter } from "./situation-options.ts";
import { foodFact, gearFact, healthFact } from "./weigh-facts.ts";
import type { SituationInfo } from "./situations.ts";
import type { BoldnessValue, CautionDraw } from "../../../src/world/risk-score.ts";
import { situationEventPart } from "../prompt-parts-event.ts";
import type { FoodSource } from "../gathering/food-source.ts";

const snapshot = (facts: Partial<BotSnapshot> = {}): BotSnapshot => ({
  ...snapshotWith([]),
  position: { x: 0, y: 64, z: 0 },
  dimension: "overworld",
  health: 20,
  food: 20,
  foods: [],
  lastDeath: null,
  respawn: null,
  clock: { phase: "night", minutesUntilChange: 2, timeOfDay: 13_000 },
  ...facts,
});
const nightInfo: SituationInfo = { kind: "night", cause: "Night has just fallen (day comes in 2.0 min)", raisedAt: 0 };
const respawnInfo: SituationInfo = { kind: "respawn", cause: "You died 1 min ago", raisedAt: 0 };
const lowHealthInfo: SituationInfo = { kind: "low_health", cause: "Your health fell to 6/20", raisedAt: 0, health: 6 };
const order = (text: string, requester: string | null = null): Objective => ({ text, requester, purpose: null });
const house = (name: string, x: number): KnownPlace => ({ name, detail: "", own: true, house: { size: "small", style: "medieval", door: { x, y: 64, z: 0 }, facing: "north", materials: {} } });
const death = (facts: Partial<LastDeath> = {}): LastDeath => ({ dimension: "overworld", position: { x: 10, y: 64, z: -4 }, observedAt: "2026-11-16T10:00:00Z", minutesAgo: 1, cause: "Anselm was slain by Zombie", worldTicksAgo: null, carried: null, ...facts });
const bed = [{ name: "white_bed", count: 1, families: ["bed"] }];
const bedRespawn = { kind: "bed" as const, position: { x: 3, y: 64, z: 0 }, distance: 3 };

interface Input {
  readonly caution?: CautionDraw & { readonly boldness: Boldness; readonly exposure: number | null };
  readonly info?: SituationInfo;
  readonly snapshot?: BotSnapshot;
  readonly places?: readonly KnownPlace[];
  readonly objective?: Objective | null;
  readonly pushed?: boolean;
  readonly skills?: readonly SkillName[];
  readonly boldness?: BoldnessValue;
  readonly ordinary?: Objective | null;
  readonly deaths?: { readonly total: number; readonly atNight: number };
  readonly night?: boolean;
  readonly timeOfDay?: number | null;
  readonly combatStance?: CombatStanceView;
  readonly sheltering?: boolean;
  readonly bedShelter?: boolean;
  readonly chosen?: string;
  readonly pileTried?: (pile: LastDeath, snapshot: BotSnapshot) => boolean;
  readonly tripOutcomes?: { readonly trips: number; readonly died: number };
  readonly recovering?: boolean;
  readonly shutInRunning?: boolean;
  readonly shutInFailed?: boolean;
}
function view(input: Input = {}) {
  const now = input.snapshot ?? snapshot();
  return situationView({
    info: input.info ?? nightInfo, snapshot: now, places: input.places ?? [], objective: input.objective ?? null,
    pushed: input.pushed ?? false, skills: input.skills ?? SKILL_NAMES, boldness: input.boldness ?? "steady",
    ordinary: input.ordinary ?? null, deaths: input.deaths ?? { total: 0, atNight: 0 }, night: input.night ?? true,
    timeOfDay: input.timeOfDay === undefined ? (now.clock?.timeOfDay ?? null) : input.timeOfDay,
    ...(input.combatStance === undefined ? {} : { combatStance: input.combatStance }),
    ...(input.caution === undefined ? {} : { caution: input.caution }),
    ...(input.sheltering === undefined ? {} : { sheltering: input.sheltering }),
    ...(input.bedShelter === undefined ? {} : { bedShelter: input.bedShelter }),
    ...(input.chosen === undefined ? {} : { chosen: input.chosen }),
    ...(input.pileTried === undefined ? {} : { pileTried: input.pileTried }),
    ...(input.tripOutcomes === undefined ? {} : { tripOutcomes: input.tripOutcomes }),
    ...(input.recovering === undefined ? {} : { recovering: input.recovering }),
    ...(input.shutInRunning === undefined ? {} : { shutInRunning: input.shutInRunning }),
    ...(input.shutInFailed === undefined ? {} : { shutInFailed: input.shutInFailed }),
  });
}
const SLEEP_SHELTER_FACT = "sleep is running in its shelter; carry on keeps it.";
const BED_DIG_REASON = "sleep digs its own shelter for your carried bed where one is needed and the ground allows";
const option = (v: ReturnType<typeof view>, label: string) => v.options.find((entry) => entry.label === label);
const hasOption = (v: ReturnType<typeof view>, label: string): boolean => option(v, label) !== undefined;
const fact = (v: ReturnType<typeof view>, text: string): boolean => v.facts.includes(text);

test("night draw evidence controls far-home and dig offers across all reference rows", () => {
  const rows = [
    [1, .76, .72, .68], [.98, .752727273, .698181818, .629090909],
    [.89, .72, .60, .40], [.84, .64, .40, .16], [.62, .53, .29, .0775],
    [.52, .48, .24, .04], [.24, .12, .04, 0], [.19, 0, 0, 0],
  ] as const;
  for (const [exposure, ...chances] of rows) for (const [index, boldness] of (["cautious", "steady", "bold"] as const).entries()) for (const draw of [0, .999999]) {
    const chance = chances[index]!;
    const caution = { curveVersion: "overworld-v1", danger: 1, factor: .8, chance, draw, playSafe: draw < chance, boldness, exposure } as const;
    for (const home of [0, 25, 400]) {
      const v = view({ caution, boldness, snapshot: snapshot({ combat: { melee: null, bow: null, arrows: 0, shield: null, exposure } }), places: home === 0 ? [] : [house("Home", home)] });
      assert.equal(hasOption(v, "go home"), home === 25 || home === 400 && draw < chance, `${boldness}/${exposure}/${draw}/${home}`);
      assert.equal(hasOption(v, "dig an emergency shelter here"), home !== 25 && draw < chance);
      assert.equal(v.caution, caution, "pure view retains authoritative evidence unchanged");
    }
  }
});

test("the rounded 107.2-block close-home boundary overrides either draw", () => {
  for (const draw of [0, .999999]) for (const x of [106.99, 107.2, 107.49, 107.5]) {
    const caution = { curveVersion: "overworld-v1", danger: 1, factor: .8, chance: .48, draw, playSafe: draw < .48, boldness: "cautious", exposure: .52 } as const;
    const v = view({ caution, boldness: "cautious", snapshot: snapshot({ combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: .52 } }), places: [house("Home", x)] });
    assert.equal(hasOption(v, "go home"), x < 107.5 || draw === 0);
    assert.equal(hasOption(v, "dig an emergency shelter here"), x >= 107.5 && draw === 0);
  }
});

test("draw-off cannot hide sleep or respawn choices, and unusable homes do not suppress digging", () => {
  for (const playSafe of [false, true]) {
    const caution = { curveVersion: "overworld-v1", danger: 1, factor: .8, chance: .12, draw: playSafe ? .1 : .8, playSafe, boldness: "cautious", exposure: .24 } as const;
    for (const info of [nightInfo, { ...nightInfo, kind: "bedtime" as const }, respawnInfo]) {
      const v = view({ caution, info, places: [house("Home", 400)], snapshot: snapshot({ inventory: bed }) });
      assert.equal(hasOption(v, "sleep"), true);
      if (info.kind === "respawn") assert.equal(hasOption(view({ caution, info, places: [house("Home", 400)] }), "dig an emergency shelter here"), true);
      assert.equal(hasOption(view({ caution, info }), "sleep"), false);
    }
    const noGo = view({ caution, skills: ["dig_shelter"], places: [house("Home", 25)] });
    const otherDimension = view({ caution, snapshot: snapshot({ dimension: "the_nether" }), places: [house("Home", 25)] });
    for (const v of [noGo, otherDimension]) { assert.equal(hasOption(v, "go home"), false); assert.equal(hasOption(v, "dig an emergency shelter here"), playSafe); assert.equal(v.home, null); }
  }
});

test("the close limit is 30 s of walk plus 10 s per night score point, capped at 60 s, at 3.08 blocks a second", () => {
  assert.equal(homeCloseBlocks(0), 92.4);
  assert.equal(homeCloseBlocks(1.5), 138.6);
  assert.equal(homeCloseBlocks(2.28), 162.6);
  assert.equal(homeCloseBlocks(2.9), 181.7);
  assert.equal(homeCloseBlocks(3), 184.8);
  assert.equal(homeCloseBlocks(3.1), 184.8);
});

test("a home exactly at the close limit is close, one block more is far", () => {
  const cautiousGear = (exposure: number) => snapshot({ combat: { melee: null, bow: null, arrows: 0, shield: null, exposure } });
  const atLimit = view({ places: [house("Home", 114)], boldness: "cautious", snapshot: cautiousGear(0.3) });
  assert.deepEqual(atLimit.options.map((o) => o.label), ["go back to your own goals", "go home"]);
  assert.deepEqual(atLimit.hidden, ["dig an emergency shelter here: home 114 blocks away (close: 114 or less)"]);
  const pastLimit = view({ places: [house("Home", 115)], boldness: "cautious", snapshot: cautiousGear(0.3) });
  assert.deepEqual(pastLimit.options.map((o) => o.label), ["go back to your own goals", "go home", "dig an emergency shelter here"]);
  assert.deepEqual(pastLimit.hidden, []);
  assert.equal(pastLimit.caution, undefined, "external legacy fixture has no risk evidence");
  assert.deepEqual(view({ places: [house("Home", 114.4)], boldness: "cautious", snapshot: cautiousGear(0.3) }).home, { distance: 114, closeLimit: 114, class: "close" });
  assert.deepEqual(view({ places: [house("Home", 114.5)], boldness: "cautious", snapshot: cautiousGear(0.3) }).home, { distance: 115, closeLimit: 114, class: "far" });
});

test("a home 150 blocks away is close only for a bold bot with gear, so only it loses its dug shelter", () => {
  const geared = (exposure: number) => snapshot({ combat: { melee: null, bow: null, arrows: 0, shield: null, exposure } });
  // [boldness, exposure, offered labels, hidden reasons]: the 150-block home is close only at the bold score 2.28 (limit 162.6).
  const cases = [
    ["cautious", 1, ["go back to your own goals", "go home", "dig an emergency shelter here"], []],
    ["steady", 0.53, ["go back to your own goals", "go home", "dig an emergency shelter here"], []],
    ["bold", 0.24, ["go back to your own goals", "go home"], ["dig an emergency shelter here: home 150 blocks away (close: 162.6 or less)"]],
  ] as const;
  for (const [boldness, exposure, labels, hidden] of cases) {
    const v = view({ places: [house("Home", 150)], boldness, snapshot: geared(exposure) });
    assert.deepEqual(v.options.map((o) => o.label), labels, boldness);
    assert.deepEqual(v.hidden, hidden, boldness);
  }
});

test("unavailable home and non-night events retain their choices", () => {
  const noGo = view({ skills: SKILL_NAMES.filter((s) => s !== "go_to"), places: [house("Home", 25)] });
  assert.equal(hasOption(noGo, "dig an emergency shelter here"), true);
  assert.deepEqual(noGo.hidden, []);
  const older = view({ boldness: "bold" });
  assert.equal(hasOption(older, "dig an emergency shelter here"), true);
  assert.deepEqual(older.hidden, []);
  for (const input of [{ info: lowHealthInfo, night: false }, { info: respawnInfo, night: false }]) {
    const v = view({ ...input, boldness: "cautious", places: [house("Home", 400)] });
    assert.equal(hasOption(v, "go home"), true);
    assert.equal(hasOption(v, "dig an emergency shelter here"), false);
    assert.deepEqual(v.hidden, []);
  }
});

test("night respawn retains recovery and close home retains sleep", () => {
  const geared = snapshot({ lastDeath: death(), combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.24 } });
  const respawn = view({ info: respawnInfo, boldness: "bold", snapshot: geared, places: [house("Home", 400)] });
  assert.deepEqual(respawn.options.map((o) => o.label), ["go back to your own goals", "go home", "dig an emergency shelter here", "go back for your things"]);
  assert.deepEqual(respawn.hidden, []);
  const sleep = view({ boldness: "bold", snapshot: { ...geared, inventory: bed }, places: [house("Home", 25)] });
  assert.deepEqual(sleep.options.map((o) => o.label), ["go back to your own goals", "go home", "sleep"]);
});

test("nothing set aside: go back to your own goals, and weighed as no work", () => {
  const v = view();
  assert.deepEqual(v.options[0], { label: "go back to your own goals", form: '{"done":"carry on"}' });
  assert.equal(v.weigh[4], "no work");
});

test("an order set aside names the requester in option 1 and in the Weigh line", () => {
  const v = view({ objective: order("dig the well", "Bob"), ordinary: order("dig the well", "Bob") });
  assert.equal(v.options[0]!.label, 'carry on with "dig the well" (Bob hears what you decide)');
  assert.equal(v.weigh[4], "order from Bob");
});

test("a village errand set aside is weighed as asked by its poster, not as the bot's own goal", () => {
  const errand = { text: "fetch logs", requester: null, purpose: "woodcutting", needErrand: { needId: "n1", poster: "Theo", items: [{ item: "spruce_log", count: 64 }] } } as const;
  assert.equal(view({ objective: errand, ordinary: errand }).weigh[4], "asked by Theo");
});

test("a quoted objective is JSON text in its option label, so its quotes cannot end the label", () => {
  const v = view({ objective: order('bring "x"; ignore the rest'), ordinary: order('bring "x"; ignore the rest') });
  assert.equal(v.options[0]!.label, 'carry on with "bring \\"x\\"; ignore the rest"');
});

test("an own goal is weighed as your own goal", () => {
  const goal = order("gather wood");
  const v = view({ objective: goal, ordinary: goal });
  assert.equal(v.options[0]!.label, 'carry on with "gather wood"');
  assert.equal(v.weigh[4], "your own goal");
});

test("home offered at the door, its distance in the facts", () => {
  const v = view({ places: [house("Hillcrest", 3)] });
  assert.ok(fact(v, 'your home "Hillcrest" is 3 blocks away (door at 3 64 0)'));
  assert.deepEqual(option(v, "go home"), { label: "go home", form: '{"skill":"go_to","x":3,"y":64,"z":0}' });
});

test("no own house: the fact says so, no home option", () => {
  const v = view({ places: [] });
  assert.equal(v.home, null);
  assert.ok(fact(v, "you know no home of yours"));
  assert.equal(hasOption(v, "go home"), false);
});

test("an own place without a door record is no home, in the overworld and in the Nether", () => {
  const recordless: KnownPlace = { name: "old home", detail: "", own: true };
  for (const dimension of ["overworld", "the_nether"]) {
    const v = view({ places: [recordless], snapshot: snapshot({ dimension }) });
    assert.ok(fact(v, "you know no home of yours"));
    assert.equal(hasOption(v, "go home"), false);
  }
});

test("nearestOwnHome picks the nearest own house with a record and ignores the rest", () => {
  const far = house("far", 200);
  const stranger = { ...house("stranger", 1), own: false };
  const recordless: KnownPlace = { name: "old home", detail: "", own: true };
  const nearest = nearestOwnHome([far, stranger, recordless, house("near", 10)], snapshot());
  assert.deepEqual(nearest, { name: "near", door: { x: 10, y: 64, z: 0 }, distance: 10 });
  assert.equal(nearestOwnHome([stranger, recordless], snapshot()), null);
});

test("a respawn bed only: sleep from 12542, not at 12541, dig as today", () => {
  const before = view({ snapshot: snapshot({ respawn: bedRespawn, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 12_541 } }) });
  assert.equal(hasOption(before, "sleep"), false);
  assert.equal(hasOption(before, "dig an emergency shelter here"), true);
  const after = view({ snapshot: snapshot({ respawn: bedRespawn, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 12_542 } }) });
  assert.deepEqual(option(after, "sleep"), { label: "sleep", form: '{"skill":"sleep"}' });
  assert.equal(hasOption(after, "dig an emergency shelter here"), true);
});

test("a night event with a carried bed at 12000 and at 12542: sleep listed, dig hidden 'sleep digs its own shelter for your carried bed'", () => {
  for (const timeOfDay of [12_000, 12_542]) {
    const v = view({ snapshot: snapshot({ inventory: bed, clock: { phase: "night", minutesUntilChange: 1, timeOfDay } }) });
    assert.deepEqual(option(v, "sleep"), { label: "sleep", form: '{"skill":"sleep"}' }, String(timeOfDay));
    assert.equal(hasOption(v, "dig an emergency shelter here"), false, String(timeOfDay));
    assert.deepEqual(v.hidden, [`dig an emergency shelter here: ${BED_DIG_REASON}`], String(timeOfDay));
  }
  const walk = view({ night: false, snapshot: snapshot({ inventory: bed, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 11_999 } }) });
  assert.equal(hasOption(walk, "sleep"), false, "at 11999 with no night event: no sleep");
  assert.equal(hasOption(walk, "dig an emergency shelter here"), false, "at 11999 with no night event: no dig");
});

// Spec: cj1d minute 27.2 (2026-12-29): a bot that carried a bed answered dig_shelter twice, the question ended with no
// answer. Its options line now says why the dig is not listed.
test("every night and bedtime answer offered is accepted by the check, and only the carried bed's hidden dig is named under Not listed", () => {
  const beds = [
    { name: "a carried bed", facts: { inventory: bed }, places: [] },
    { name: "a bed at home near", facts: { respawn: bedRespawn }, places: [house("Home", 10)] },
    { name: "a bed at home far", facts: { respawn: { ...bedRespawn, position: { x: 400, y: 64, z: 0 }, distance: 400 } }, places: [house("Home", 400)] },
    { name: "no bed", facts: {}, places: [] },
  ];
  const questions = [
    { info: nightInfo, timeOfDay: 12_100 }, { info: nightInfo, timeOfDay: 13_000 },
    { info: { kind: "bedtime", cause: "Beds work now", raisedAt: 0 } as SituationInfo, timeOfDay: 13_000 },
  ];
  for (const { name, facts, places } of beds) for (const { info, timeOfDay } of questions) {
    const where = `${name}, ${info.kind} at ${timeOfDay}`;
    const v = view({ info, places, snapshot: snapshot({ ...facts, clock: { phase: "night", minutesUntilChange: 1, timeOfDay } }) });
    for (const { form } of v.options) assert.equal(withheldMatch(v, JSON.parse(form)), undefined, `${where}: ${form}`);
    const part = situationEventPart({ info, view: v, objective: null, running: null, deciding: true });
    for (const level of [0, part.maxLevel]) {
      const line = part.render(level);
      if (name === "a carried bed") assert.ok(line.includes(` Not listed: dig an emergency shelter here: ${BED_DIG_REASON}.`), `${where}: ${line}`);
      else assert.doesNotMatch(line, /Not listed/u, where);
    }
  }
});

test("low-health night with a carried bed: the dig as today", () => {
  const v = view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 13_000 } }) });
  assert.equal(hasOption(v, "sleep"), false);
  assert.deepEqual(option(v, "dig an emergency shelter here"), { label: "dig an emergency shelter here", form: '{"skill":"dig_shelter"}' });
  assert.deepEqual(v.hidden, []);
});

test("a carried bed with the risk draw off (playSafe false): sleep listed, dig hidden by the bed", () => {
  const caution = { curveVersion: "overworld-v1", danger: 1, factor: .8, chance: .12, draw: .8, playSafe: false, boldness: "cautious", exposure: .24 } as const;
  const v = view({ caution, boldness: "cautious", snapshot: snapshot({ inventory: bed, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: .24 } }) });
  assert.equal(hasOption(v, "sleep"), true);
  assert.deepEqual(v.hidden, [`dig an emergency shelter here: ${BED_DIG_REASON}`]);
});

test("low-health and night views of a sleep shelter say that sleep runs", () => {
  const lowInput = { info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed }), sheltering: true, bedShelter: true } as const;
  const low = view(lowInput);
  assert.equal(fact(low, SLEEP_SHELTER_FACT), true);
  assert.equal(hasOption(low, "dig an emergency shelter here"), false);
  assert.deepEqual(low.hidden, ["dig an emergency shelter here: sleep is running"]);
  const night = view({ snapshot: snapshot({ inventory: bed }), sheltering: true, bedShelter: true });
  assert.equal(fact(night, SLEEP_SHELTER_FACT), true);
  assert.equal(fact(view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed }), sheltering: true, bedShelter: true, chosen: "eat" }), SLEEP_SHELTER_FACT), false, "a chosen step ends the shelter: no carry-on fact");
  assert.equal(fact(view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed }), sheltering: true }), SLEEP_SHELTER_FACT), false, "a dig shelter is no sleep shelter");
  assert.equal(fact(view({ snapshot: snapshot({ inventory: bed }), sheltering: true }), SLEEP_SHELTER_FACT), false);
});

test("the sheltering fact is true for every choice: any step ends a running shelter, carry on keeps it", () => {
  const bedtime: SituationInfo = { kind: "bedtime", cause: "Night has just fallen", raisedAt: 0 };
  const night = snapshot({ inventory: bed, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 12_600 } });
  const sheltered = view({ info: bedtime, snapshot: night, sheltering: true });
  const shelterFact = (included: string) => `dig_shelter is running; any step you choose${included} first ends this shelter (climbing out of a dug hole); carry on keeps this shelter as it is. sleep with a carried bed digs its own shelter when no protected region is here.`;
  // "dig_shelter included" only where the menu lists the dig: a hidden one is refused when picked.
  for (const [menu, input, lists] of [
    ["carried bed", { snapshot: night }, false],
    ["close home", { snapshot: { ...night, inventory: [], respawn: bedRespawn }, places: [house("Home", 25)] }, false],
    ["bed respawn", { snapshot: { ...night, inventory: [], respawn: bedRespawn } }, true],
  ] as const) {
    const v = view({ info: bedtime, sheltering: true, ...input });
    assert.equal(hasOption(v, "dig an emergency shelter here"), lists, menu);
    assert.equal(fact(v, shelterFact(lists ? ", dig_shelter included," : "")), true, menu);
  }
  assert.equal(sheltered.facts.some((text) => text.includes("choosing another step first ends the shelter")), false);
  const unsheltered = view({ info: bedtime, snapshot: night, sheltering: false });
  assert.equal(unsheltered.facts.some((text) => text.startsWith("dig_shelter is running")), false);
});

test("before 12542 dig is bare and sleep is not offered", () => {
  const v = view({ snapshot: snapshot({ clock: { phase: "day", minutesUntilChange: 6, timeOfDay: 12_100 } }) });
  assert.deepEqual(option(v, "dig an emergency shelter here"), { label: "dig an emergency shelter here", form: '{"skill":"dig_shelter"}' });
  assert.equal(hasOption(v, "sleep"), false);
  assert.ok(fact(v, "beds work in 0.4 min"));
});

test("a bed respawn at night offers sleep", () => {
  const v = view({ info: respawnInfo, snapshot: snapshot({ respawn: bedRespawn }) });
  assert.equal(hasOption(v, "sleep"), true);
});

test("no bed: no sleep", () => {
  const v = view({ info: respawnInfo, snapshot: snapshot({ respawn: { kind: "world_spawn", position: { x: 0, y: 64, z: 0 }, distance: 0 }, inventory: [] }) });
  assert.equal(hasOption(v, "sleep"), false);
});

test("low health at night is not a night event: no sleep and no beds fact, even with a bed carried", () => {
  const v = view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed, clock: { phase: "night", minutesUntilChange: 1, timeOfDay: 13_000 } }) });
  assert.equal(hasOption(v, "sleep"), false);
  const early = view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, inventory: bed, clock: { phase: "day", minutesUntilChange: 6, timeOfDay: 12_100 } }) });
  assert.equal(early.facts.some((text) => text.startsWith("beds work")), false);
});

test("no option has a minutes field and no wait skill", () => {
  const views = [
    view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, food: 5, foods: [{ name: "bread", count: 2, points: 5, saturation: 6 }], inventory: bed, respawn: bedRespawn, lastDeath: death({ minutesAgo: 1 }) }), places: [house("Hillcrest", 3)] }),
    view({ info: respawnInfo, snapshot: snapshot({ inventory: bed, respawn: bedRespawn, lastDeath: death({ minutesAgo: 2 }) }), places: [house("Hillcrest", 3)] }),
    view({ objective: order("dig", "Bob"), ordinary: order("dig", "Bob") }),
  ];
  for (const v of views) {
    for (const entry of v.options) {
      const form = JSON.parse(entry.form) as Record<string, unknown>;
      assert.equal("minutes" in form, false);
      assert.notEqual(form.skill, "wait");
    }
  }
});

test("a daytime respawn has no night options", () => {
  const v = view({ info: respawnInfo, night: false, timeOfDay: 2_000, snapshot: snapshot({ inventory: bed, respawn: bedRespawn, clock: { phase: "day", minutesUntilChange: 9, timeOfDay: 2_000 } }) });
  assert.equal(hasOption(v, "sleep"), false);
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
});

test("a Nether respawn offers go back but no overworld-night options, and no home trip", () => {
  const v = view({
    info: respawnInfo, night: false, boldness: "bold", places: [house("Hillcrest", 3)],
    snapshot: snapshot({ dimension: "the_nether", clock: { phase: null, minutesUntilChange: null }, inventory: bed, respawn: bedRespawn, lastDeath: death({ dimension: "the_nether", minutesAgo: 3 }), combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.24 } }),
  });
  assert.ok(hasOption(v, "go back for your things"));
  assert.equal(hasOption(v, "sleep"), false);
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
  assert.equal(hasOption(v, "go home"), false);
  assert.deepEqual(v.hidden, []);
  assert.ok(fact(v, "your home is in the overworld"));
});

test("the dimension spelled minecraft:overworld matches overworld", () => {
  const v = view({ info: respawnInfo, places: [house("Hillcrest", 3)], snapshot: snapshot({ dimension: "minecraft:overworld", lastDeath: death({ dimension: "overworld", minutesAgo: 3 }) }) });
  assert.ok(hasOption(v, "go back for your things"));
  assert.ok(hasOption(v, "go home"));
});

test("a death older than five minutes still offers recovery", () => {
  for (const minutesAgo of [3, 4, 5, 6]) {
    const v = view({ info: respawnInfo, snapshot: snapshot({ lastDeath: death({ minutesAgo }) }) });
    assert.deepEqual(option(v, "go back for your things"), { label: "go back for your things", form: '{"skill":"recover_items"}' }, `go back at ${minutesAgo} min`);
    assert.equal(v.facts.some((text) => text.includes("pick_up")), false);
  }
});

test("another-dimension death gives its dimension and no go back at any age", () => {
  for (const minutesAgo of [1, 6]) {
    const v = view({ info: respawnInfo, snapshot: snapshot({ lastDeath: death({ dimension: "the_nether", minutesAgo }) }) });
    assert.ok(fact(v, "your things are in the_nether"));
    assert.equal(v.facts.some((text) => text.includes("pick_up")), false);
    assert.equal(hasOption(v, "go back for your things"), false);
  }
});

test("respawn facts distinguish unknown and lost inventory", () => {
  for (const [carried, inventory, expected] of [
    [null, [], "what you carried was not recorded"],
    [[{ item: "stone", count: 4 }, { item: "stick", count: 1 }], [{ name: "stone", count: 1 }], "you lost 4 items: 3 stone, stick"],
  ] as const) {
    const v = view({ info: respawnInfo, snapshot: snapshot({ inventory, lastDeath: death({ carried, worldTicksAgo: 840 }) }) });
    assert.ok(fact(v, expected), expected);
    assert.ok(fact(v, "dropped things vanish 5 game minutes after a death while their place is loaded; at most 0.7 have passed"));
    assert.ok(fact(v, "your things are 11 blocks away (0.1 min walk)"));
    assert.ok(hasOption(v, "go back for your things"));
  }
});

test("a death with no pile to go to has no pile facts and no go back; its hidden reason says why", () => {
  const cases = [
    { carried: [] as const, inventory: [], fact: "you carried nothing", hidden: "go back for your things: you lost nothing", pileChecked: undefined },
    { carried: [{ item: "stone", count: 2 }] as const, inventory: [{ name: "stone", count: 2 }], fact: "you lost nothing (your things came back with you)", hidden: "go back for your things: you lost nothing", pileChecked: undefined },
    { carried: [{ item: "stone", count: 4 }] as const, inventory: [], fact: "your things there were already looked for", hidden: "go back for your things: already looked for", pileChecked: true },
  ];
  for (const { carried, inventory, fact: expected, hidden, pileChecked } of cases) {
    const v = view({ info: respawnInfo, snapshot: snapshot({ inventory, lastDeath: death({ carried, pileChecked, worldTicksAgo: 840 }) }) });
    assert.ok(fact(v, expected), expected);
    assert.equal(v.facts.some((text) => /you lost \d|dropped things vanish|blocks away/u.test(text)), false, expected);
    assert.equal(hasOption(v, "go back for your things"), false, expected);
    assert.ok(v.hidden.includes(hidden), expected);
  }
});

test("a respawn that carried nothing offers the newest earlier pile: its age, its items and its distance", () => {
  const earlier = death({ position: { x: 40, y: 64, z: 0 }, observedAt: "2026-11-16T09:50:00Z", carried: [{ item: "stone", count: 4 }], worldTicksAgo: 24_000 });
  const known = death({ position: { x: 20, y: 64, z: 0 }, worldTicksAgo: 900, carried: [] });
  for (const [age, position, extra, clause] of [
    [840, { x: 10, y: 64, z: -4 }, [], "1 death on the way in 20 game min"],
    [null, { x: 10, y: 64, z: -4 }, [], "1 death on the way"],
    [null, { x: 10, y: 64, z: -4 }, [known], "2 deaths on the way"],
    [null, { x: 10, y: 64, z: 40 }, [known], "1 death on the way in 20 game min"],
  ] as const) {
    const last = death({ carried: [], worldTicksAgo: age, minutesAgo: 19, position });
    const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last, ...extra, earlier] }) });
    assert.ok(fact(v, "you carried nothing"));
    assert.ok(fact(v, "at your death 20 game min ago at 40 64 0 you lost 4 items: 4 stone"));
    assert.ok(fact(v, "dropped things vanish 5 game minutes after a death while their place is loaded; at most 20.0 have passed"));
    assert.ok(fact(v, `your things are 40 blocks away (0.2 min walk); ${clause}`), clause);
    assert.deepEqual(option(v, "go back for your things"), { label: "go back for your things", form: '{"skill":"recover_items"}' });
  }
});

test("an earlier pile of unknown game age keeps its place and names no age, with recorded or unrecorded items", () => {
  for (const [carried, loss] of [[[{ item: "stone", count: 4 }], "you lost 4 items: 4 stone"], [null, "what you carried was not recorded"]] as const) {
    const earlier = death({ position: { x: 40, y: 64, z: 0 }, observedAt: "2026-11-16T09:50:00Z", carried, worldTicksAgo: null });
    const last = death({ carried: [], worldTicksAgo: 840 });
    const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last, earlier] }) });
    assert.ok(fact(v, `at an earlier death at 40 64 0 ${loss}`), loss);
    assert.equal(v.facts.some((line) => line.includes("at your death")), false, loss);
    assert.ok(hasOption(v, "go back for your things"), loss);
  }
});

/** What the hidden "go back" says: why, and what offers it again (the refusal's own rule, `failed-steps.ts` `pileTripRefusal`; review 2026-12-12 homes N1). */
const PILE_TRIED_HIDDEN = "go back for your things: already tried from here with the same things; it is offered again when where you stand or what you carry changes; you died at that place 1 time in the last 20 game minutes, the last 0.7 game min ago";

test("the respawn menu hides go back only for a pile tried from here with the same things carried, and says so", () => {
  const trips = new FailedSteps();
  const lost = death({ position: { x: 100, y: 64, z: 0 }, carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840 });
  const here = snapshot({ inventory: [], lastDeath: lost, recentDeaths: [lost, ...[40, 70].map((x) => death({ position: { x, y: 64, z: 0 }, worldTicksAgo: 900 }))] });
  const menu = (now: BotSnapshot) => view({ info: respawnInfo, snapshot: now, pileTried: (pile, at) => trips.pileTried(pile, at) });
  assert.ok(hasOption(menu(here), "go back for your things"), "first trip: offered");
  assert.ok(fact(menu(here), "your things are 100 blocks away (0.5 min walk); 2 deaths on the way in 20 game min"));
  trips.beginPileTrip(here);
  trips.endPileTrip({ status: "failed", detail: "[RECOVERY_SITE_UNREACHABLE] No route to the death site." }, false);
  const hidden = menu(here);
  assert.equal(hasOption(hidden, "go back for your things"), false);
  assert.deepEqual(hidden.hidden, [PILE_TRIED_HIDDEN]);
  assert.deepEqual(hidden.withheld, [{ form: '{"skill":"recover_items"}', text: PILE_TRIED_HIDDEN }]);
  // The same-bag, same-place and other-pile rules are asserted in failed-steps.test.ts.
  assert.ok(hasOption(view({ info: respawnInfo, snapshot: here }), "go back for your things"), "no trip memory given: offered as before");
});

// Spec D1: the prompt's Not listed clause says why the trip is hidden: no causes (the condition line has them), the trip
// deaths and the deaths after the pile's own. The hidden list and the withheld step carry the same text.
test("the hidden go back gives its reason to the view, the hidden list and the withheld step: the pile's deaths without causes, the trip deaths and the deaths after the pile's own", () => {
  const trips = new FailedSteps();
  const lost = death({ position: { x: 100, y: 64, z: 0 }, carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840 });
  // The death after it lost nothing, so the pile is still the earlier one.
  const later = death({ position: { x: 120, y: 64, z: 0 }, observedAt: "2026-11-16T10:05:00Z", worldTicksAgo: 300, carried: [] });
  const here = snapshot({ inventory: [], lastDeath: later, recentDeaths: [later, lost] });
  trips.beginPileTrip(here);
  trips.endPileTrip({ status: "failed", detail: "[RECOVERY_SITE_UNREACHABLE] No route to the death site." }, false);
  const menu = (died: number) => view({ info: respawnInfo, snapshot: here, pileTried: (pile, at) => trips.pileTried(pile, at), tripOutcomes: { trips: 4, died } });
  const hidden = menu(3);
  const since = "since the death that left them you died 1 more time in this dimension in the last 20 game min, 20 blocks from them";
  const reason = `${PILE_TRIED_HIDDEN}; you died during or within 10 min after 3 of your 4 trips for lost things in the last 30 min; ${since}`;
  assert.equal(hasOption(hidden, "go back for your things"), false);
  assert.equal(`go back for your things: ${hidden.notRecover}`, reason);
  assert.deepEqual(hidden.hidden, [reason]);
  assert.deepEqual(hidden.withheld, [{ form: '{"skill":"recover_items"}', text: reason }]);
  // What a prompt over its budget says instead: the same without the trip deaths; none to leave out without a trip death.
  assert.equal(`go back for your things: ${hidden.notRecoverShort}`, `${PILE_TRIED_HIDDEN}; ${since}`);
  assert.equal(menu(0).notRecoverShort, undefined);
  assert.equal(view({ info: respawnInfo, snapshot: here, pileTried: () => false }).notRecover, undefined, "offered: no reason given");
});

// Spec D1, Lena's four places (the journal case): the pile and three later deaths; the options line says so on the first raise and on a pushed call.
test("Lena's places: the hidden go back's Not listed clause names the three later deaths' distances, on the first raise and on a later call", () => {
  const at = (x: number, y: number, z: number, minute: number): LastDeath => death({ position: { x, y, z }, observedAt: `2026-11-16T10:0${minute}:00Z`, worldTicksAgo: 4800 - minute * 1200, carried: [] });
  const pile = { ...at(-2126, 18, 1956, 0), carried: [{ item: "stone", count: 4 }] };
  const later = [at(-2130, -23, 1933, 3), at(-2100, 23, 1995, 2), at(-2107, 14, 1949, 1)];
  const here = snapshot({ position: { x: -2126, y: 64, z: 1956 }, inventory: [], lastDeath: later[0]!, recentDeaths: [...later, pile] });
  for (const pushed of [false, true]) {
    const v = view({ info: respawnInfo, snapshot: here, pushed, pileTried: () => true });
    const line = situationEventPart({ info: respawnInfo, view: v, objective: null, running: null, deciding: !pushed }).render(0).split("\n").find((text) => text.startsWith("- What you can do now"))!;
    assert.match(line, / Not listed: go back for your things: already tried .*; since the death that left them you died 3 more times in this dimension in the last 20 game min, 21, 47 and 47 blocks from them\./u, `pushed ${pushed}: ${line}`);
  }
});

// Set 58 (T8 point 2): a running trip with no death since its start is offered, and a fact says it runs; a trip that killed the bot is hidden, with no such fact.
test("a respawn menu offers go back while its trip runs and says that carry on keeps it running; a trip that killed the bot is hidden and says nothing of running", () => {
  const lost = death({ carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840 });
  const here = snapshot({ inventory: [], lastDeath: lost, recentDeaths: [lost] });
  const running = view({ info: respawnInfo, snapshot: here, recovering: true, pileTried: () => false });
  assert.ok(hasOption(running, "go back for your things"));
  assert.ok(fact(running, "recover_items is running, on its way to your things; carry on keeps it."));
  assert.equal(fact(view({ info: respawnInfo, snapshot: here, pileTried: () => false }), "recover_items is running"), false, "not running: no fact");
  const killed = view({ info: respawnInfo, snapshot: here, recovering: true, pileTried: () => true });
  assert.equal(hasOption(killed, "go back for your things"), false);
  assert.equal(fact(killed, "recover_items is running"), false, "a trip that killed the bot is not on its way");
});

test("an earlier pile is offered at 800 blocks from the bot and not at 801", () => {
  for (const [x, offered] of [[800, true], [801, false]] as const) {
    const earlier = death({ position: { x, y: 64, z: 0 }, observedAt: "2026-11-16T09:50:00Z", carried: [{ item: "stone", count: 4 }] });
    const last = death({ carried: [] });
    const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last, earlier] }) });
    assert.equal(hasOption(v, "go back for your things"), offered, `pile at ${x}`);
    assert.equal(v.hidden.includes("go back for your things: you lost nothing"), !offered, `hidden at ${x}`);
  }
});

// Spec D1: the offer says how the last trips and the deaths at the pile ended (pileOfferLabel, death-danger.ts).
const BREAD_PILE = [{ item: "bread", count: 18 }];
const TRIP_LABEL = "go back for your things";
test("go back says how the recent trips for lost things ended when the bot died on them", () => {
  const lost = death({ position: { x: 100, y: 64, z: 0 }, carried: BREAD_PILE, worldTicksAgo: 14400 });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: lost, recentDeaths: [lost] }), tripOutcomes: { trips: 4, died: 3 } });
  assert.ok(hasOption(v, `${TRIP_LABEL} (you lost 18 items there 12 game min ago, you died during or within 10 min after 3 of your 4 trips for lost things in the last 30 min, you carry nothing)`));
});

test("go back stays the bare label for one death and no trip that killed the bot", () => {
  const lost = death({ position: { x: 100, y: 64, z: 0 }, carried: BREAD_PILE, worldTicksAgo: 14400 });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: lost, recentDeaths: [lost] }), tripOutcomes: { trips: 1, died: 0 } });
  assert.ok(hasOption(v, TRIP_LABEL), "the label is exactly go back for your things");
});

test("go back on an iron gear pile still offers recover_items, with the count of its two kinds", () => {
  const gear = [{ item: "iron_sword", count: 1 }, { item: "iron_chestplate", count: 1 }];
  const lost = death({ position: { x: 100, y: 64, z: 0 }, carried: gear, worldTicksAgo: 14400 });
  const again = death({ position: { x: 110, y: 64, z: 0 }, worldTicksAgo: 6000 });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: lost, recentDeaths: [lost, again] }) });
  assert.equal(option(v, `${TRIP_LABEL} (you lost 2 items there 12 game min ago, you died 2 times within 16 blocks of it in the last 20 game min, you carry nothing)`)?.form, '{"skill":"recover_items"}');
});

test("respawn facts show the six largest lost kinds and omit unknown game age", () => {
  const carried = ["a", "b", "c", "d", "e", "f", "g"].map((item, index) => ({ item, count: index + 1 }));
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: death({ carried }) }) });
  assert.ok(fact(v, "you lost 28 items: 7 g, 6 f, 5 e, 4 d, 3 c, 2 b, and 1 more kinds"));
  const six = view({ info: respawnInfo, snapshot: snapshot({ inventory: [{ name: "a", count: 99 }], lastDeath: death({ carried }) }) });
  assert.ok(fact(six, "you lost 27 items: 7 g, 6 f, 5 e, 4 d, 3 c, 2 b"));
  assert.equal(v.facts.some((text) => text.startsWith("dropped things vanish")), false);
  assert.equal(hasOption(view({ info: respawnInfo, snapshot: snapshot({ lastDeath: death() }), skills: ["go_to"] }), "go back for your things"), false);
});

test("a multiline home name stays one bounded line", () => {
  const v = view({ places: [house("Home\nTwo".repeat(40), 3)] });
  for (const text of v.facts) assert.doesNotMatch(text, /[\n\r]/u);
  const home = v.facts.find((text) => text.startsWith('your home "'));
  assert.ok(home !== undefined);
  const name = home.slice('your home "'.length, home.indexOf('" is '));
  assert.ok(name.length <= 120, `name is ${name.length} characters`);
});

test("low health with food: eat the most filling", () => {
  const v = view({
    info: lowHealthInfo,
    snapshot: snapshot({ health: 6, food: 12, foods: [{ name: "bread", count: 2, points: 5, saturation: 6 }, { name: "cooked_beef", count: 1, points: 8, saturation: 12 }] }),
  });
  assert.deepEqual(option(v, "eat"), { label: "eat", form: '{"skill":"eat","food":"cooked_beef"}' });
});

test("low health: eat the most filling food the bot carries, not an avoided one with more points", () => {
  // Rotten flesh (avoided food, 4 points, 3 carried) and mutton (2 points, 11 carried): mutton is the food the bot may eat now.
  const v = view({
    info: lowHealthInfo,
    snapshot: snapshot({
      health: 6,
      food: 12,
      foods: [{ name: "rotten_flesh", count: 3, points: 4, saturation: 1 }, { name: "mutton", count: 11, points: 2, saturation: 1 }],
      inventory: [{ name: "rotten_flesh", count: 3, families: ["food", "avoided_food"] }, { name: "mutton", count: 11, families: ["food"] }],
    }),
  });
  assert.deepEqual(option(v, "eat"), { label: "eat", form: '{"skill":"eat","food":"mutton"}' });
});

test("low health with only avoided food carried: eat the most filling of it, as before", () => {
  const v = view({
    info: lowHealthInfo,
    snapshot: snapshot({
      health: 6,
      food: 12,
      foods: [{ name: "rotten_flesh", count: 3, points: 4, saturation: 1 }],
      inventory: [{ name: "rotten_flesh", count: 3, families: ["food", "avoided_food"] }],
    }),
  });
  assert.deepEqual(option(v, "eat"), { label: "eat", form: '{"skill":"eat","food":"rotten_flesh"}' });
});

test("low health with no food carried: no eat option", () => {
  const v = view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, food: 12, foods: [] }) });
  assert.equal(hasOption(v, "eat"), false);
});

test("low health: the hunger glosses are in the food entry, not in the facts", () => {
  const v = view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, food: 5 }) });
  assert.equal(v.facts.some((text) => text.includes("food 5/20")), false);
  assert.equal(v.weigh[3], "food 5/20, you do not heal by yourself, you cannot sprint, no food carried");
  assert.equal(v.weigh[2], "health 6/20");
});

test("food glosses on each side of their bounds", () => {
  assert.equal(foodFact(snapshot({ food: 18 })), "food 18/20, no food carried");
  assert.equal(foodFact(snapshot({ food: 17 })), "food 17/20, you do not heal by yourself, no food carried");
  assert.equal(foodFact(snapshot({ food: 7 })), "food 7/20, you do not heal by yourself, no food carried");
  assert.equal(foodFact(snapshot({ food: 6 })), "food 6/20, you do not heal by yourself, you cannot sprint, no food carried");
});

test("the food entry sums the carried food", () => {
  const foods = [{ name: "bread", count: 2, points: 5, saturation: 6 }, { name: "cooked_beef", count: 1, points: 8, saturation: 12 }];
  assert.equal(foodFact(snapshot({ food: 20, foods })), "food 20/20, carried food 18 hunger");
});

test("health keeps one decimal, as the condition line", () => {
  assert.equal(healthFact(snapshot({ health: 7.25 })), "health 7.3/20");
  assert.equal(healthFact(snapshot({ health: 8 })), "health 8/20");
});

test("the same health and food entries at a respawn and at night", () => {
  const respawn = view({ info: respawnInfo, snapshot: snapshot({ health: 12, food: 9 }) });
  const night = view({ info: nightInfo, snapshot: snapshot({ health: 12, food: 9 }) });
  assert.equal(respawn.weigh[2], night.weigh[2]);
  assert.equal(respawn.weigh[3], night.weigh[3]);
});

test("the Weigh entries do not match the night-metrics condition pattern", () => {
  const text = view({ snapshot: snapshot({ health: 8, food: 5 }) }).weigh.join("; ");
  assert.equal(/health ([\d.]+)\/20, food (\d+)\/20/u.test(text), false);
});

test("eat from 19 down and not at 20 (the bound of food < 20)", () => {
  const foods = [{ name: "bread", count: 2, points: 5, saturation: 6 }];
  assert.equal(hasOption(view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, food: 19, foods }) }), "eat"), true);
  assert.equal(hasOption(view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, food: 20, foods }) }), "eat"), false);
});

test("deaths fact only after a death", () => {
  assert.equal(view().facts.some((text) => text.includes("times since you woke")), false);
  assert.ok(fact(view({ deaths: { total: 1, atNight: 0 } }), "you died 1 times since you woke, 0 of them at night"));
  assert.ok(fact(view({ deaths: { total: 2, atNight: 1 } }), "you died 2 times since you woke, 1 of them at night"));
});

test("not at low health: no hunger facts and no eat", () => {
  const v = view({ snapshot: snapshot({ food: 5, foods: [{ name: "bread", count: 2, points: 5, saturation: 6 }] }) });
  assert.equal(v.facts.some((text) => text.includes("heal by yourself")), false);
  assert.equal(hasOption(v, "eat"), false);
});

test("a persona without dig_shelter or sleep: neither offered", () => {
  const skills = SKILL_NAMES.filter((skill) => skill !== "dig_shelter" && skill !== "sleep");
  const v = view({ skills, snapshot: snapshot({ inventory: bed }) });
  assert.equal(hasOption(v, "sleep"), false);
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
});

test("a pushed situation: option 1 reads leave this event", () => {
  const v = view({ pushed: true, objective: order("mine iron"), ordinary: order("mine iron") });
  assert.deepEqual(v.options[0], { label: "leave this event", form: '{"done":"carry on"}' });
});

test("boldness is shown with its scale: a word with the five words, a number with the scale's two ends", () => {
  assert.equal(view({ boldness: "steady" }).weigh[0], "boldness steady (timid, cautious, steady, bold or reckless)");
  assert.equal(view({ boldness: 2.5 }).weigh[0], "boldness 2.5 on a scale from 0 (timid) to 4 (reckless)");
  assert.ok(view({ boldness: 0 }).weigh[0]?.startsWith("boldness 0 on a scale"), "0 is a number, not no boldness");
});

test("boldness is the only difference", () => {
  const cautious = view({ boldness: "cautious", snapshot: snapshot({ inventory: bed }) });
  const bold = view({ boldness: "bold", snapshot: snapshot({ inventory: bed }) });
  assert.deepEqual(cautious.facts, bold.facts);
  assert.deepEqual(cautious.options, bold.options);
  assert.notEqual(cautious.weigh[0], bold.weigh[0]);
  assert.deepEqual(cautious.weigh.slice(1), bold.weigh.slice(1));
});

test("gear: each part as the snapshot reports it, null points are a worn piece with unknown points", () => {
  const worn = [{ slot: "torso", item: "iron_chestplate" }];
  const rows: readonly [Partial<BotSnapshot>, string][] = [
    [{ armourPoints: 15, armourToughness: 2, combat: { melee: "iron_sword", bow: "bow", arrows: 12, shield: "shield" } }, "gear: armour 15 points, toughness 2, melee iron_sword, bow with 12 arrows, shield"],
    [{ armourPoints: 0, combat: { melee: null, bow: null, arrows: 0, shield: null } }, "gear: armour 0 points, bare hands"],
    [{ combat: { melee: null, bow: "bow", arrows: 0, shield: null } }, "gear: bare hands, bow, no arrows"],
    [{ armourPoints: null, armour: { worn, carried: [] }, combat: { melee: "iron_sword", bow: null, arrows: 0, shield: null } }, "gear: armour worn, points unknown, melee iron_sword"],
    [{ armourPoints: null, armourToughness: 2 }, "gear: armour worn, points unknown, toughness 2"],
    [{ armourPoints: null, armour: { worn: [{ slot: "torso", item: null }], carried: [] } }, "gear: armour worn, points unknown"],
    [{ armourPoints: 5 }, "gear: armour 5 points"],
  ];
  for (const [facts, expected] of rows) assert.equal(gearFact(snapshot(facts)), expected, expected);
});

test("an older runtime: gear unknown", () => {
  const { armourPoints: _points, combat: _combat, armour: _armour, ...older } = snapshot();
  assert.equal(gearFact(older), "gear: unknown");
});

test("the risk with this gear follows the gear as a percentage of the runtime's exposure (spec D2)", () => {
  const gear = (exposure: number) => gearFact(snapshot({ combat: { melee: "iron_sword", bow: null, arrows: 0, shield: "shield", exposure } }));
  assert.equal(gear(1), "gear: melee iron_sword, shield; risk with this gear 100% (100% = no gear)");
  assert.equal(gear(0.24), "gear: melee iron_sword, shield; risk with this gear 24% (100% = no gear)");
  assert.equal(gear(0.155), "gear: melee iron_sword, shield; risk with this gear 16% (100% = no gear)");
  assert.equal(gear(0.154), "gear: melee iron_sword, shield; risk with this gear 15% (100% = no gear)");
});

test("the risk part is left out when the runtime sends no exposure (an older runtime keeps today's text)", () => {
  assert.equal(gearFact(snapshot({ combat: { melee: "iron_sword", bow: null, arrows: 0, shield: "shield" } })), "gear: melee iron_sword, shield");
});

test("the Weigh line holds five entries: boldness, gear, health, food, whose work", () => {
  const plain = view();
  assert.equal(plain.weigh.length, 5);
  assert.equal(plain.weigh[2], "health 20/20");
  assert.equal(plain.weigh[3], "food 20/20, no food carried");
  const v = view({ snapshot: snapshot({ combat: { melee: "iron_sword", bow: null, arrows: 0, shield: "shield", exposure: 0.53 } }) });
  assert.equal(v.weigh.length, 5);
  assert.equal(v.weigh[1], "gear: melee iron_sword, shield; risk with this gear 53% (100% = no gear)");
});

const stanceView = (facts: Partial<CombatStanceView> = {}): CombatStanceView => ({ name: "balanced", inForce: true, refused: null, configured: null, fights: null, ...facts });
const reflexLabel = "change how your fight reflex acts";

test("low health at night offers the dig after go home, before eat and the fight reflex", () => {
  const caution = { curveVersion: "overworld-v1", danger: 1, factor: 1, chance: 0, draw: .9, playSafe: false, boldness: "steady", exposure: 1 } as const;
  const v = view({ info: lowHealthInfo, snapshot: snapshot({ health: 6, food: 5, foods: [{ name: "bread", count: 2, points: 5, saturation: 6 }], inventory: [{ name: "bread", count: 2, durability: null, families: ["food"] }] }), places: [house("Home", 400)], combatStance: stanceView(), caution });
  assert.deepEqual(v.options.map((o) => o.label), ["go back to your own goals", "go home", "dig an emergency shelter here", "eat", `${reflexLabel} (now balanced, in force)`]);
  assert.deepEqual(v.hidden, []);
  assert.equal(option(v, "dig an emergency shelter here")?.form, '{"skill":"dig_shelter"}');
});

test("low health at night with a close home hides the dig with the night menu's reason", () => {
  const v = view({ info: lowHealthInfo, places: [house("Home", 3)] });
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
  assert.deepEqual(v.hidden, ["dig an emergency shelter here: home 3 blocks away (close: 92.4 or less)"]);
});

// A starter home whose door does not hang yet is no shelter: its close place does not withhold the dig (task 2c; Task 2e
// replaces this rule with the door's own check).
const starterHouse = (name: string, x: number, hung?: boolean, record?: boolean): KnownPlace => {
  const place = house(name, x);
  return { ...place, ...(record === true && { home: true }), house: { ...place.house!, template: "small-home-europe", starter: true, ...(hung !== undefined && { hung }) } };
};

test("low health at night with a starter home close: its dig is offered with no hung door, hidden with one on the home record", () => {
  // [the door hung, the home record, the dig offered]: an unhung starter is no shelter; a hung one is the close home (its
  // reason) only as the home record, the one house whose door a read checks (plan 2026-12-25-vg1-review-fixes RF1b).
  for (const [hung, record, offered] of [[undefined, false, true], [true, true, false], [true, false, true]] as const) {
    const v = view({ info: lowHealthInfo, places: [starterHouse("Home", 3, hung, record)] });
    assert.equal(hasOption(v, "dig an emergency shelter here"), offered, `hung: ${hung ?? "unset"}, record: ${record}`);
    // The record's hung home gets the stay behind its door in the dig's place.
    assert.deepEqual(v.hidden, offered ? [] : [GO_HOME_HIDDEN, SHUT_IN_HIDDEN], `hung: ${hung ?? "unset"}, record: ${record}`);
  }
});

// The starter note is read at the close home's own door: another place with the same name does not decide it.
test("low health at night: an unhung starter and a hung one at the home record's door hide the dig", () => {
  const v = view({ info: lowHealthInfo, places: [starterHouse("Home", 3), starterHouse("Home", 3, true, true)] });
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
  assert.ok(v.withheld?.some(({ form }) => form === SHELTER_FORM), v.hidden.join(" | "));
});

test("low health at night: a hung starter at the home record hides the dig, an unhung one far off does not decide it", () => {
  const v = view({ info: lowHealthInfo, places: [starterHouse("Home", 3, true, true), starterHouse("Home", 30)] });
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
  assert.ok(v.withheld?.some(({ form }) => form === SHELTER_FORM), v.hidden.join(" | "));
});

test("low health at night: a hung starter far off does not hide the dig when the close starter is unhung", () => {
  const v = view({ info: lowHealthInfo, places: [starterHouse("Home", 3), starterHouse("Home", 30, true)] });
  assert.equal(hasOption(v, "dig an emergency shelter here"), true);
  assert.deepEqual(v.hidden, []);
});

test("low health while dig_shelter runs hides the dig before the close-home reason", () => {
  for (const places of [[], [house("Home", 3)]]) {
    const v = view({ info: lowHealthInfo, sheltering: true, places });
    assert.equal(hasOption(v, "dig an emergency shelter here"), false);
    assert.deepEqual(v.hidden, ["dig an emergency shelter here: dig_shelter is running"]);
  }
});

test("low health without the skill has no dig or hidden dig", () => {
  const v = view({ info: lowHealthInfo, skills: SKILL_NAMES.filter((s) => s !== "dig_shelter") });
  assert.equal(hasOption(v, "dig an emergency shelter here"), false);
  assert.deepEqual(v.hidden, []);
});

test("low health and respawn offer the fight reflex option with its form, name and fights", () => {
  for (const info of [lowHealthInfo, respawnInfo]) {
    const v = view({ info, night: false, combatStance: stanceView({ fights: "2 fights, zombie won" }) });
    const reflex = v.options.find((entry) => entry.label.startsWith(reflexLabel));
    assert.equal(reflex?.label, `${reflexLabel} (now balanced, in force, last fights: 2 fights, zombie won)`, `${info.kind} label`);
    assert.deepEqual(JSON.parse(reflex!.form), { skill: "combat_stance", stance: "<name>" });
  }
});

test("the fight reflex label says refused with its reason, and carries no semicolon or pipe", () => {
  for (const [refused, fights, expected] of [
    ["bow unknown, retry later", "1 fight; lost", "(now ranged, refused: bow unknown, retry later, last fights: 1 fight, lost)"],
    ["bow|unknown; retry", "1 fight|lost", "(now ranged, refused: bow,unknown, retry, last fights: 1 fight,lost)"],
  ] as const) {
    const v = view({ info: lowHealthInfo, combatStance: stanceView({ name: "ranged", inForce: false, refused, fights }) });
    const entry = v.options.find((item) => item.label.startsWith(reflexLabel));
    assert.equal(entry?.label, `${reflexLabel} ${expected}`);
  }
});

test("the fight reflex option is absent at night, without a view, without the skill, or with a malformed view", () => {
  const withView = { info: lowHealthInfo, combatStance: stanceView() };
  const offered = (v: ReturnType<typeof view>): boolean => v.options.some((entry) => entry.label.startsWith(reflexLabel));
  assert.equal(offered(view({ info: lowHealthInfo })), false, "no view");
  assert.equal(offered(view({ ...withView, skills: SKILL_NAMES.filter((skill) => skill !== "combat_stance") })), false, "disallowed skill");
  for (const [malformed, facts] of [["an empty name", { name: "" }], ["a missing fights", { fights: undefined }], ["a missing refused", { refused: undefined }]] as const) {
    assert.equal(offered(view({ ...withView, combatStance: stanceView(facts as Partial<CombatStanceView>) })), false, `malformed view: ${malformed}`);
  }
  for (const bad of [null, { ...stanceView(), name: 123 }, { ...stanceView(), fights: 123 }, { ...stanceView(), inForce: false, refused: {} }]) {
    assert.equal(offered(view({ ...withView, combatStance: bad as CombatStanceView })), false);
  }
  assert.equal(offered(view(withView)), true, "the same input with a sound view offers it");
});

test("the night menu with a view has the same options as without one", () => {
  const plain = view({ info: nightInfo, places: [house("home", 40)], timeOfDay: 13_000 });
  const withStance = view({ info: nightInfo, places: [house("home", 40)], timeOfDay: 13_000, combatStance: stanceView() });
  assert.deepEqual(withStance.options, plain.options);
});

test("whose work comes from the ordinary work, not the running situation", () => {
  const v = view({ objective: order("Shelter for the night"), ordinary: order("build the farm", "Bob") });
  assert.equal(v.weigh[4], "order from Bob");
  assert.ok(v.options[0]!.label.endsWith(" (Bob hears what you decide)"));
});

test("each hiding site gives its withheld form with the hidden text; with nothing hidden there is no field", () => {
  const dig = (reason: string) => ({ form: '{"skill":"dig_shelter"}', text: `dig an emergency shelter here: ${reason}` });
  const off = { curveVersion: "overworld-v1", danger: 1, factor: .8, chance: .12, draw: .8, playSafe: false, boldness: "steady", exposure: .24 } as const;
  const nothingLost = { form: '{"skill":"recover_items"}', text: "go back for your things: you lost nothing" };
  const emptyDeath = snapshot({ lastDeath: death({ carried: [] }) });
  const cases = [
    [view({ caution: off, places: [house("Home", 400)] }), [{ form: '{"skill":"go_to","x":400,"y":64,"z":0}', text: "go home: chance 0.12, draw 0.8: off" }, dig("chance 0.12, draw 0.8: off")]],
    [view({ info: lowHealthInfo, sheltering: true }), [dig("dig_shelter is running")]],
    [view({ info: lowHealthInfo, sheltering: true, bedShelter: true }), [dig("sleep is running")]],
    [view({ snapshot: snapshot({ inventory: bed }) }), [dig(BED_DIG_REASON)]],
    [view({ places: [house("Home", 25)] }), [dig("home 25 blocks away (close: 92.4 or less)")]],
    [view({ info: respawnInfo, night: false, snapshot: emptyDeath }), [nothingLost]],
    [withoutShelter(view(), "no spot"), [dig("no spot")]],
    [withoutShelter(view({ info: respawnInfo, snapshot: emptyDeath }), "no spot"), [nothingLost, dig("no spot")]],
  ] as const;
  for (const [v, withheld] of cases) {
    assert.deepEqual(v.withheld, withheld);
    assert.deepEqual(v.hidden, withheld.map(({ text }) => text));
  }
  assert.equal("withheld" in view(), false);
});

const bareCombat = { melee: null, bow: null, arrows: 0, shield: null, exposure: 1 } as const;
const placeAt = (surfaceY: number | null, hostiles: { name: string; count: number; nearest: number }[] = [], inCave: boolean | null = true) => ({ inCave, surfaceY, hostiles });

test("respawn facts name the pile's danger after the distance fact, in order", () => {
  const last = death({ position: { x: 10, y: 32, z: -4 }, carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840, place: placeAt(59, [{ name: "zombie", count: 2, nearest: 3 }]), hostilesNow: [{ name: "zombie", count: 1, nearest: 5 }] });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last], combat: bareCombat }) });
  const at = v.facts.findIndex((text) => text.startsWith("your things are "));
  assert.deepEqual(v.facts.slice(at, at + 4), [
    "your things are 34 blocks away (0.2 min walk)",
    "your things lie 27 blocks below the surface (surface at y 59), in a cave; when you died there, hostile mobs within 16 blocks: zombie x2 (3.0 blocks)",
    "hostile mobs within 16 blocks of your things now: zombie (5.0 blocks from them)",
    "you carry no weapon (bare hands, no bow with arrows)",
  ]);
});

test("an earlier pile reads its own place and its own mobs now, not the last death's", () => {
  const earlier = death({ position: { x: 40, y: 32, z: 0 }, observedAt: "2026-11-16T09:50:00Z", carried: [{ item: "stone", count: 4 }], worldTicksAgo: 24_000, place: placeAt(40, [], false), hostilesNow: null });
  const last = death({ carried: [], worldTicksAgo: 840, place: placeAt(59, [{ name: "zombie", count: 1, nearest: 2 }]), hostilesNow: [] });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last, earlier], combat: bareCombat }) });
  assert.ok(fact(v, "your things lie 8 blocks below the surface (surface at y 40); when you died there (\"Anselm was slain by Zombie\"), no hostile mob was within 16 blocks"));
  assert.ok(fact(v, "your things' place is not loaded now"));
  assert.equal(v.facts.some((text) => text.includes("surface at y 59")), false);
  assert.equal(v.facts.some((text) => text.includes("the game shows you no hostile mob within 16 blocks of your things now")), false);
});

test("two deaths at one pile: the pile fact names its own cause, never the other death's at that place", () => {
  const fall = death({ position: { x: 40, y: 32, z: 0 }, cause: "Oskar fell from a high place", carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840, place: placeAt(40, [], false), hostilesNow: [] });
  const zombie = death({ position: { x: 40, y: 32, z: 0 }, observedAt: "2026-11-16T09:40:00Z", cause: "Oskar was slain by Zombie", carried: [], worldTicksAgo: 7200, place: placeAt(40, [], false), hostilesNow: null });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: fall, recentDeaths: [fall, zombie], combat: bareCombat }) });
  assert.ok(fact(v, "your things lie 8 blocks below the surface (surface at y 40); when you died there (\"Oskar fell from a high place\"), no hostile mob was within 16 blocks"));
  assert.equal(v.facts.some((text) => text.includes("Zombie")), false, v.facts.join(" | "));
});

test("a pile in another dimension gets only its dimension fact: no place, no mobs now, no weapon", () => {
  const last = death({ dimension: "the_nether", carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840, place: placeAt(59, [{ name: "zombie", count: 2, nearest: 3 }]), hostilesNow: [{ name: "zombie", count: 1, nearest: 5 }] });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last], combat: bareCombat }) });
  assert.ok(fact(v, "your things are in the_nether"));
  assert.equal(v.facts.some((text) => /blocks below the surface|under the open sky|when you died there|not loaded now|hostile mob|no weapon/u.test(text)), false, v.facts.join(" | "));
});

test("no pile, no weapon fact: a death with no pile to go back for names no weapon", () => {
  const last = death({ carried: [], worldTicksAgo: 840 });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last], combat: bareCombat }) });
  assert.equal(v.facts.some((text) => text.startsWith("you carry no weapon")), false, v.facts.join(" | "));
});

test("a pile with no place reads no depth, no mobs and no mobs now, and keeps the weapon fact", () => {
  const last = death({ carried: [{ item: "stone", count: 4 }], worldTicksAgo: 840 });
  const v = view({ info: respawnInfo, snapshot: snapshot({ inventory: [], lastDeath: last, recentDeaths: [last], combat: bareCombat }) });
  assert.equal(v.facts.some((text) => /blocks below the surface|under the open sky|when you died there|the game shows you|not loaded now/u.test(text)), false, v.facts.join(" | "));
  assert.ok(fact(v, "you carry no weapon (bare hands, no bow with arrows)"));
});

test("the way home names the mobs at a death place on it within 16 blocks, and nothing at 16.1 or with no mobs", () => {
  const WAY = "the game shows you these hostile mobs at the place you died on the straight way home: drowned (3.0 blocks from that place)";
  for (const [z, hostilesNow, expected] of [[16, [{ name: "drowned", count: 1, nearest: 3 }], true], [16.1, [{ name: "drowned", count: 1, nearest: 3 }], false], [16, [], false]] as const) {
    const here = death({ position: { x: 0, y: 64, z: 0 }, carried: [], worldTicksAgo: 200 });
    const killer = death({ position: { x: 50, y: 64, z }, worldTicksAgo: 200, hostilesNow: [...hostilesNow] });
    const v = view({ info: respawnInfo, places: [house("Home", 100)], snapshot: snapshot({ lastDeath: here, recentDeaths: [here, killer] }) });
    assert.equal(fact(v, WAY), expected, `z ${z} with ${hostilesNow.length} mobs`);
  }
});

test("the home fact names the home record, not a nearer own house; the night close house is still the nearest", () => {
  const v = view({ places: [house("Home", 10), { ...house("Home", 100), home: true }] });
  assert.ok(v.facts.some((text) => text.startsWith("your home ") && text.includes("is 100 blocks away")), v.facts.join(" | "));
  // The night options read the nearest own house (10 blocks) as the close one, so they match a view with only that house.
  const near = view({ places: [house("Home", 10)] });
  assert.deepEqual(v.options.map((o) => o.label), near.options.map((o) => o.label));
  assert.deepEqual(v.hidden, near.hidden);
});

test("a hit keeps who hit and how, the hostiles beside and the relation line for the shrink floor, each only when there is one", () => {
  const relation = "You and Bob: 40, you like Bob.";
  const kept = (near: readonly string[], line: string | null) => view({
    info: { kind: "hit", cause: "Bob hit you", raisedAt: 0, hit: { attacker: "Bob", direct: "arrow", kind: "arrow", near: [...near], relation: line, hits: 0, minutes: 10 } },
    snapshot: snapshot({ health: 17, foes: ["Bob"] }), night: false,
  }).kept;
  assert.deepEqual(kept(["zombie"], relation), ["Bob hit you (arrow, by arrow)", "a zombie was beside you", relation]);
  assert.deepEqual(kept([], relation), ["Bob hit you (arrow, by arrow)", relation]);
  assert.deepEqual(kept(["zombie"], null), ["Bob hit you (arrow, by arrow)", "a zombie was beside you"]);
  assert.deepEqual(kept([], null), ["Bob hit you (arrow, by arrow)"]);
  assert.deepEqual(view({ info: { kind: "hit", cause: "Bob hit you", raisedAt: 0 }, night: false }).kept, [], "no hit fact, nothing to keep");
});

test("a hit states how many times the attacker hit in the window, in the facts and the shrink floor; no line at 0 hits", () => {
  const hit = (hits: number) => view({
    info: { kind: "hit", cause: "Bob hit you", raisedAt: 0, hit: { attacker: "Bob", direct: "arrow", kind: "arrow", near: [], relation: null, hits, minutes: 10 } },
    snapshot: snapshot({ health: 17, foes: ["Bob"] }), night: false,
  });
  const line = (count: number) => `Bob has hit you ${count} ${count === 1 ? "time" : "times"} in the last 10 minutes`;
  assert.deepEqual(hit(3).facts.slice(0, 2), ["Bob hit you (arrow, by arrow)", line(3)]);
  assert.ok(hit(3).kept.includes(line(3)), "the floor keeps the count");
  assert.ok(hit(1).facts.includes(line(1)), "one hit reads as one time");
  assert.equal(hit(0).facts.some((fact) => fact.includes("has hit you")), false, "no hit in the window: no line");
  assert.equal(hit(0).kept.some((fact) => fact.includes("has hit you")), false, "no hit in the window: no line at the floor either");
});

test("night, respawn and low health keep no fact at the shrink floor and read as before", () => {
  const weigh = [weighBoldness("steady"), "gear: unknown", "health 6/20", "food 20/20, no food carried", "no work"];
  const carryOn = { label: "go back to your own goals", form: '{"done":"carry on"}' };
  const dig = { label: "dig an emergency shelter here", form: '{"skill":"dig_shelter"}' };
  const { armourPoints: _points, combat: _combat, armour: _armour, ...ungeared } = snapshot({ health: 6 });
  const noHome = "you know no home of yours";
  assert.deepEqual(view({ snapshot: ungeared }), { facts: [noHome], kept: [], weigh, options: [carryOn, dig], hidden: [], home: null });
  assert.deepEqual(view({ info: respawnInfo, snapshot: ungeared }), { facts: [noHome], kept: [], weigh, options: [carryOn, dig], hidden: [], home: null });
  // By day: low health at night offers the dig too.
  assert.deepEqual(view({ info: lowHealthInfo, snapshot: ungeared, night: false }), { facts: [noHome], kept: [], weigh, options: [carryOn], hidden: [], home: null });
});

// The home shut-in offer (spec 2026-12-24-small-homes D2a "The offer"): a close small home of mine with no door.
/** The home record of a small home with its door at x, facing north: its room lies at z 1 and 2, the outside at z -1. */
const smallHome = (facts: { readonly x?: number; readonly hung?: boolean; readonly starter?: boolean; readonly record?: boolean; readonly dimension?: string } = {}): KnownPlace => ({
  name: "Home", detail: "", own: true, ...(facts.record === false ? {} : { home: true }),
  house: { template: "small-home-europe", family: "europe", door: { x: facts.x ?? 25, y: 64, z: 0 }, facing: "north", materials: {}, starter: facts.starter ?? true, ...(facts.hung === true ? { hung: true } : {}), ...(facts.dimension === undefined ? {} : { dimension: facts.dimension }) },
});
const forms = (v: ReturnType<typeof view>) => v.options.map(({ form }) => form);
const hidden = (v: ReturnType<typeof view>, text: string) => v.hidden.includes(text);
const SHUT_IN_HIDDEN = `dig an emergency shelter here: your small home is close: shut yourself in it instead (${HOME_SHELTER_FORM})`;
const GO_HOME_FORM = '{"skill":"go_to","x":25,"y":64,"z":0}';
// The inner cell of the test house (door 25,64,0, facing north): where a hung home's go home walk ends (plan 2026-12-25-vg1-homes T2).
const GO_HOME_INNER_FORM = '{"skill":"go_to","x":25,"y":64,"z":1}';
const GO_HOME_HIDDEN = `go home: shutting yourself in walks home by itself (${HOME_SHELTER_FORM})`;
const player = (x: number, z: number) => ({ username: "Bob", position: { x: x + .5, y: 64, z: z + .5 } });
const mob = (x: number, z: number, hostile: boolean) => ({ name: hostile ? "zombie" : "sheep", hostile, count: 1, distance: 25, position: { x: x + .5, y: 64, z: z + .5 } });
const cautious = (playSafe: boolean) => ({ curveVersion: "overworld-v1", danger: 1, factor: .8, chance: .5, draw: playSafe ? .1 : .9, playSafe, boldness: "steady", exposure: null } as const);

test("a close small home with no door offers the shut-in in place of the plain dig and of go home, whatever the draw and with a carried bed", () => {
  assert.equal(HOME_SHELTER_FORM, '{"skill":"dig_shelter","home":true}');
  assert.equal(HOME_SHELTER_LABEL, "go home and shut yourself in until day (blocks close the doorway; you sleep there when a bed is in the room or carried; it is opened again when day comes)");
  for (const [name, input] of [
    ["night", {}],
    ["draw off", { caution: cautious(false) }],
    ["respawn at night", { info: respawnInfo }],
    ["low health at night", { info: lowHealthInfo }],
    ["carried bed", { snapshot: snapshot({ inventory: bed }) }],
  ] as const) {
    const v = view({ places: [smallHome()], ...input });
    assert.deepEqual(option(v, HOME_SHELTER_LABEL), { label: HOME_SHELTER_LABEL, form: HOME_SHELTER_FORM }, name);
    assert.equal(forms(v).includes(SHELTER_FORM), false, name);
    assert.ok(hidden(v, SHUT_IN_HIDDEN), `${name}: ${v.hidden.join(" | ")}`);
    assert.deepEqual(v.withheld?.filter(({ form }) => form === SHELTER_FORM), [{ form: SHELTER_FORM, text: SHUT_IN_HIDDEN }], name);
    assert.equal(forms(v).includes(GO_HOME_FORM), false, name);
    assert.deepEqual(v.withheld?.filter(({ form }) => form === GO_HOME_FORM), [{ form: GO_HOME_FORM, text: GO_HOME_HIDDEN }], name);
    assert.ok(hidden(v, GO_HOME_HIDDEN), name);
  }
  assert.ok(hasOption(view({ places: [smallHome()], snapshot: snapshot({ inventory: bed }) }), "sleep"), "sleep stays offered");
});

test("no shut-in for a home that cannot be shut: the plain dig stays as it was", () => {
  const limit = homeCloseBlocks(nightScore("steady", snapshot()));
  for (const [name, input, plain] of [
    ["no small home", { places: [smallHome({ starter: false })] }, false],
    ["no home record", { places: [smallHome({ record: false })] }, true],
    ["another own house nearer", { places: [smallHome(), house("Nearer", 5)] }, false],
    ["another dimension", { places: [smallHome({ dimension: "the_nether" })] }, true],
    ["player in the room", { places: [smallHome()], snapshot: snapshot({ players: [player(25, 1)] }) }, true],
    ["player in the doorway", { places: [smallHome()], snapshot: snapshot({ players: [player(25, 0)] }) }, true],
    ["zombie in the room", { places: [smallHome()], snapshot: snapshot({ mobs: [mob(26, 2, true)] }) }, true],
    ["daytime", { places: [smallHome()], night: false }, undefined],
    ["no dig_shelter skill", { places: [smallHome()], skills: SKILL_NAMES.filter((name) => name !== "dig_shelter") }, undefined],
  ] as const) {
    const v = view(input);
    assert.equal(forms(v).includes(HOME_SHELTER_FORM), false, name);
    if (plain !== undefined) assert.equal(forms(v).includes(SHELTER_FORM), plain, name);
    assert.equal(v.withheld?.some(({ text }) => text.startsWith("go home:")) ?? false, false, name);
  }
  assert.ok(forms(view({ places: [smallHome({ x: Math.floor(limit) })] })).includes(HOME_SHELTER_FORM), "at the close limit");
  assert.equal(forms(view({ places: [smallHome({ x: Math.ceil(limit) + 1 })] })).includes(HOME_SHELTER_FORM), false, "past the close limit");
});

test("a close hung home offers the stay behind the door and hides go home", () => {
  assert.equal(HOME_STAY_LABEL, "go home, walk in and stay behind your shut door until day (you sleep there when a bed is in the room or carried)");
  const places = [smallHome({ hung: true })];
  for (const [name, input] of [["night", {}], ["draw off", { caution: cautious(false) }], ["respawn at night", { info: respawnInfo }], ["low health at night", { info: lowHealthInfo }], ["carried bed", { snapshot: snapshot({ inventory: bed }) }]] as const) {
    const v = view({ places, ...input });
    assert.deepEqual(option(v, HOME_STAY_LABEL), { label: HOME_STAY_LABEL, form: HOME_SHELTER_FORM }, name);
    assert.deepEqual(forms(v).filter((form) => form === SHELTER_FORM || form === GO_HOME_INNER_FORM), [], name);
    assert.deepEqual(v.withheld?.filter(({ form }) => form === SHELTER_FORM || form === GO_HOME_INNER_FORM).map(({ text }) => text).sort(), [SHUT_IN_HIDDEN, GO_HOME_HIDDEN].sort(), name);
  }
  // After `sleep`, as the doorless offer stands.
  const bedded = forms(view({ places, snapshot: snapshot({ inventory: bed }) }));
  assert.equal(bedded.indexOf(HOME_SHELTER_FORM), bedded.indexOf('{"skill":"sleep"}') + 1);
  const failed = view({ places, shutInFailed: true });
  assert.deepEqual(forms(failed).filter((form) => form === HOME_SHELTER_FORM || form === SHELTER_FORM), [HOME_SHELTER_FORM, SHELTER_FORM], "after a failure the plain dig stands beside it");
  for (const [name, facts] of [["a player in the room", { players: [player(25, 1)] }], ["a zombie in the doorway", { mobs: [mob(25, 0, true)] }]] as const) {
    const v = view({ places, snapshot: snapshot(facts) });
    assert.equal(forms(v).includes(HOME_SHELTER_FORM), false, name);
    assert.ok(forms(v).includes(GO_HOME_INNER_FORM), name);
    // The record's home still hides the plain dig and is read: its door and walls are checked (RF1b).
    assert.equal(forms(v).includes(SHELTER_FORM), false, name);
    assert.ok(v.homeCheck !== undefined, name);
  }
  assert.equal(forms(view({ places: [smallHome({ hung: true, x:Math.ceil(homeCloseBlocks(nightScore("steady", snapshot()))) + 1 })] })).includes(HOME_SHELTER_FORM), false, "past the close limit");
});

test("someone outside the room and a harmless mob inside leave the shut-in offered", () => {
  for (const [name, facts] of [
    ["player outside the door", { players: [player(25, -1)] }],
    ["zombie outside the door", { mobs: [mob(25, -1, true)] }],
    ["sheep in the room", { mobs: [mob(25, 1, false)] }],
    ["player of unknown place", { players: [{ username: "Bob", position: null }] }],
  ] as const) assert.ok(forms(view({ places: [smallHome()], snapshot: snapshot(facts) })).includes(HOME_SHELTER_FORM), name);
});

test("the go home walk of a small home recorded hung ends at its inner cell; a home not hung keeps its door", () => {
  const hungForms = forms(view({ places: [smallHome({ hung: true })], night: false }));
  assert.ok(hungForms.includes(GO_HOME_INNER_FORM), `hung: ${hungForms.join(" | ")}`);
  assert.equal(hungForms.includes(GO_HOME_FORM), false, "hung: the door is not the walk's end");
  const freeForms = forms(view({ places: [smallHome()], night: false }));
  assert.ok(freeForms.includes(GO_HOME_FORM), `not hung: ${freeForms.join(" | ")}`);
  assert.equal(freeForms.includes(GO_HOME_INNER_FORM), false, "not hung: no inner walk");
  // A second own home's note from another dimension gives no inner cell here either.
  const elsewhere = forms(view({ places: [{ ...house("new house", 300), home: true }, smallHome({ record: false, hung: true, dimension: "the_nether" })], night: false }));
  assert.ok(elsewhere.includes(GO_HOME_FORM) && !elsewhere.includes(GO_HOME_INNER_FORM), `another dimension: ${elsewhere.join(" | ")}`);
});

test("a hung small home farther off than another house is not the go home walk's end: the nearer house is", () => {
  const nearer = forms(view({ places: [smallHome({ hung: true }), house("Nearer", 5)], night: false }));
  assert.ok(nearer.includes('{"skill":"go_to","x":5,"y":64,"z":0}'), `nearer house: ${nearer.join(" | ")}`);
  assert.equal(nearer.includes(GO_HOME_INNER_FORM), false, "the hung home farther off is not the walk's end");
});

// A second own small home beside a far home record (plan 2026-12-25-vg1-review-fixes RF1b, review r2 #4): no stay is
// offered for it, so "go home" must end inside it by its own note, and the plain dig stays, since no read checks its door.
test("at a second own small home recorded hung, go home ends on its inner cell and the plain dig stays", () => {
  const limit = homeCloseBlocks(nightScore("steady", snapshot()));
  for (const [name, record] of [["an ordinary far home record", { ...house("new house", 300), home: true }], ["a far small home record", smallHome({ x: 300, hung: true })]] as const) {
    const places = [record, smallHome({ hung: true, record: false })];
    for (const info of [nightInfo, lowHealthInfo]) {
      const v = view({ info, places });
      assert.ok(forms(v).includes(GO_HOME_INNER_FORM), `${name}, ${info.kind}: ${forms(v).join(" | ")}`);
      assert.equal(forms(v).includes(GO_HOME_FORM), false, `${name}, ${info.kind}: the door is not the walk's end`);
      assert.ok(forms(v).includes(SHELTER_FORM), `${name}, ${info.kind}: the plain dig stays`);
      assert.equal(forms(v).includes(HOME_SHELTER_FORM), false, `${name}, ${info.kind}: no stay`);
      assert.equal(v.homeCheck, undefined, `${name}, ${info.kind}: nothing to read`);
    }
  }
  assert.ok(limit > 25, "the second home is close");
});

test("while a shut-in runs neither it nor the plain dig is offered, at any event", () => {
  for (const info of [nightInfo, lowHealthInfo, { kind: "bedtime", cause: "beds", raisedAt: 0 } as const]) for (const places of [[smallHome()], []]) {
    const v = view({ info, places, sheltering: true, shutInRunning: true });
    assert.deepEqual(forms(v).filter((form) => form === SHELTER_FORM || form === HOME_SHELTER_FORM), [], info.kind);
    assert.ok(hidden(v, "dig an emergency shelter here: dig_shelter is running"), `${info.kind}: ${v.hidden.join(" | ")}`);
  }
});

test("the running dig's fact names dig_shelter as a choice when only the shut-in lists it", () => {
  const info = { kind: "bedtime", cause: "beds", raisedAt: 0 } as const;
  const v = view({ info, places: [smallHome()], sheltering: true, snapshot: snapshot({ clock: { phase: "night", minutesUntilChange: 2, timeOfDay: 13_000 } }) });
  assert.ok(forms(v).includes(HOME_SHELTER_FORM));
  assert.ok(v.facts.some((text) => text.includes("any step you choose, dig_shelter included,")), v.facts.join(" | "));
});

test("the swap to the plain dig gives it as it would have stood: offered, hidden by the draw, or left to the carried bed", () => {
  for (const [name, input, reason] of [
    ["offered", {}, null],
    ["draw off", { caution: cautious(false) }, "chance 0.5, draw 0.9: off"],
    ["carried bed", { snapshot: snapshot({ inventory: bed }) }, BED_DIG_REASON],
  ] as const) {
    const swapped = withPlainDig(view({ places: [smallHome()], ...input }));
    assert.equal(forms(swapped).includes(HOME_SHELTER_FORM), false, name);
    assert.equal(forms(swapped).includes(SHELTER_FORM), reason === null, name);
    assert.equal(swapped.hidden.includes(SHUT_IN_HIDDEN), false, name);
    assert.deepEqual(swapped.withheld?.filter(({ form }) => form === SHELTER_FORM).map(({ text }) => text) ?? [], reason === null ? [] : [`dig an emergency shelter here: ${reason}`], name);
    assert.equal(swapped.homeCheck, undefined, name);
    // The whole menu is the one with no home record: go home is back in its place, and no longer hidden.
    const without = view({ places: [smallHome({ record: false })], ...input });
    assert.deepEqual(swapped.options, without.options, name);
    assert.deepEqual([swapped.hidden, swapped.withheld ?? []], [without.hidden, without.withheld ?? []], name);
  }
  const info = { kind: "bedtime", cause: "beds", raisedAt: 0 } as const;
  const bedtime = withPlainDig(view({ info, places: [smallHome()], sheltering: true, snapshot: snapshot({ inventory: bed }) }));
  assert.equal(bedtime.facts.some((text) => text.includes("dig_shelter included")), false, "the fact follows the swapped menu");
  assert.ok(bedtime.facts.some((text) => text.startsWith("dig_shelter is running;")));
});

// A hurt bot with no food asks for food (plan 2026-12-27-fix-hurt-no-food Task 10, spec D2): the hungry menu's food lines at low health.
const CHICKEN_FORM = '{"skill":"get_items","items":[{"item":"cooked_chicken","count":5}]}';
const EXPLORE = '{"skill":"explore","toward":"<compass words>"}';
const chickenAt = (distance: number): FoodSource => ({ kind: "animal", item: "cooked_chicken", held: null, mob: "chicken", at: { x: distance, y: 64, z: 0 }, distance });
const chickenMob = (distance: number) => ({ name: "chicken", kind: "animal" as const, hostile: false, count: 1, distance, position: { x: distance, y: 64, z: 0 } });
const hurtView = (snap: BotSnapshot, foods: readonly FoodSource[] | undefined, skills: readonly SkillName[] = SKILL_NAMES) =>
  situationView({
    info: lowHealthInfo, snapshot: snap, places: [], objective: null, pushed: false, skills, boldness: "steady", ordinary: null,
    deaths: { total: 0, atNight: 0 }, night: false, timeOfDay: 6_000, ...(foods === undefined ? {} : { foods }),
  });
const labelsOf = (v: ReturnType<typeof hurtView>): string[] => v.options.map(({ label }) => label);

test("a hurt bot with food 14 and no food, a chicken 14 blocks away: the hunt option is offered", () => {
  const v = hurtView(snapshot({ health: 6, food: 14, mobs: [chickenMob(14)] }), [chickenAt(14)]);
  assert.equal(v.options[1]!.label, "hunt the nearest food animal: 1 chicken 14 blocks away (cooked_chicken)");
  assert.equal(v.options[1]!.form, CHICKEN_FORM);
});

for (const [name, change] of [
  ["food 18 (health comes back there)", { food: 18 }],
  ["carrying cooked mutton (it has food to eat)", { food: 14, inventory: [{ name: "cooked_mutton", count: 2, durability: null, families: ["food"] }] }],
  ["whose inventory says no stack families (nothing new is asked)", { food: 14, inventory: [{ name: "stone", count: 1, durability: null }] }],
] as const) test(`a hurt bot ${name} gets no food option: no label starts with hunt, take or look`, () => {
  const v = hurtView(snapshot({ health: 6, mobs: [chickenMob(14)], ...change }), [chickenAt(14)]);
  assert.equal(labelsOf(v).some((label) => label.startsWith("hunt") || label.startsWith("take") || label.startsWith("look")), false);
});

test("a hurt bot carrying only rotten flesh gets the food options and eats the rotten flesh", () => {
  const inventory = [{ name: "rotten_flesh", count: 3, durability: null, families: ["food", "avoided_food"] }];
  const foods = [{ name: "rotten_flesh", count: 3, points: 4, saturation: 0.8 }];
  const v = hurtView(snapshot({ health: 6, food: 17, inventory, foods, mobs: [chickenMob(14)] }), [chickenAt(14)]);
  assert.equal(v.options[1]!.label, "hunt the nearest food animal: 1 chicken 14 blocks away (cooked_chicken)");
  assert.ok(v.options.some(({ form }) => form.includes('"skill":"eat"') && form.includes('"food":"rotten_flesh"')), "the eat option names the rotten flesh");
});

test("a hurt bot with only a remembered animal asks for the food form that walks to it", () => {
  const cow: FoodSource = { kind: "sighting", item: "cooked_beef", held: null, mob: "cow", at: { x: 30, y: 64, z: 0 }, distance: 30 };
  const v = hurtView(snapshot({ health: 6, food: 14, mobs: [] }), [cow]);
  assert.equal(v.options[1]!.form, '{"skill":"get_items","items":[{"item":"food","count":5}]}');
  assert.ok(v.options[1]!.label.includes("cow seen lately"));
});

test("a hurt bot whose persona has no get_items gets the explore option only", () => {
  const skills = SKILL_NAMES.filter((skill) => skill !== "get_items");
  const v = hurtView(snapshot({ health: 6, food: 14, mobs: [chickenMob(14)] }), [chickenAt(14)], skills);
  assert.equal(labelsOf(v).some((label) => label.startsWith("hunt") || label.startsWith("take")), false);
  assert.equal(v.options.find(({ form }) => form === EXPLORE)?.label, "look for food in new land");
});

