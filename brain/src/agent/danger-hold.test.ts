// The one warning before a walk or a build into a place this bot was hurt or died at: which steps are held, where each is judged, when told again, and the "go home" labels.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { SKILL_NAMES, type Step } from "../actions.ts";
import { classicTemplate } from "../building/templates.ts";
import type { Danger } from "../danger-places.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillContext, UnfinishedHouse } from "../skills.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { dangerHold, type ToldDanger } from "./danger-hold.ts";
import { atHungDoor, withShutIn } from "./shut-in-menu.ts";
import { situationView } from "./situation-options.ts";

const NOW = Date.parse("2027-01-01T12:00:00.000Z");
const MINUTE = 60_000;
const ago = (minutes: number, now = NOW): string => new Date(now - minutes * MINUTE).toISOString();
const hurt = (minutesAgo: number, x = 100, z = 100, now = NOW): Danger => ({ dimension: null, position: { x, y: 64, z }, at: ago(minutesAgo, now), died: false, reach: 16, threats: [{ name: "pillager", count: 2 }] });
const died = (minutesAgo: number, x = 100, z = 100, dimension = "overworld"): Danger => ({ dimension, position: { x, y: 64, z }, at: ago(minutesAgo), died: true, reach: 16, threats: [] });

const snapshot = (dangers: readonly Danger[], facts: Partial<BotSnapshot> = {}): BotSnapshot => ({ ...new FakeRuntime().snapshot, position: { x: 0, y: 64, z: 0 }, dimension: "overworld", dangers, ...facts });
const HOUSE: NonNullable<KnownPlace["house"]> = { size: "small", style: "medieval", door: { x: 100, y: 64, z: 100 }, facing: "north", materials: {} };
const HOME: HomeRecord = { name: "Home", door: HOUSE.door, facing: "north", dimension: "overworld", min: { x: 98, y: 63, z: 98 }, max: { x: 102, y: 68, z: 102 }, house: HOUSE };

/** A step context of Ayla's: her home, which is also the house `improve_house` swaps unless `facts` says otherwise. */
const contextOf = (home: HomeRecord | null, facts: Partial<SkillContext> = {}): SkillContext => contextFor(new FakeRuntime(), {
  self: "Ayla",
  home: () => home,
  ownHouse: () => home === null ? null : { name: home.name, detail: "", own: true, home: true, house: HOUSE },
  ...facts,
});

const goTo = (x: number, z: number): Step => ({ skill: "go_to", x, z });
const BUILD_HERE: Step = { skill: "build", structure: "house", size: "small" };
const store = (to?: "home" | "warehouse"): Step => ({ skill: "store_items", items: [{ item: "cobblestone" }], ...(to !== undefined && { to }) });
const hold = (step: Step, dangers: readonly Danger[], told: ToldDanger[] = [], facts: Partial<BotSnapshot> = {}, home: HomeRecord | null = HOME, now = NOW): Promise<string | null> =>
  dangerHold(step, snapshot(dangers, facts), contextOf(home), told, now);

test("a destination outside the told area but in another record's reach is held for itself", async () => {
  const told: ToldDanger[] = [];
  const dangers = [hurt(5), hurt(6, 200, 100)];
  assert.ok(await hold(goTo(100, 100), dangers, told));
  assert.match(await hold(goTo(200, 100), dangers, told) ?? "", /at 200 100/u);
  // A newer death somewhere else is no news for a told area.
  assert.equal(await hold(goTo(100, 100), [died(-2, 500, 500), ...dangers], told, {}, HOME, NOW + 10 * MINUTE), null);
});

test("the told area ends at the record's reach: 16 blocks from the told place is told, 17 is not", async () => {
  const told: ToldDanger[] = [];
  const dangers = [hurt(5, 108, 100)];
  assert.ok(await hold(goTo(100, 100), dangers, told));
  assert.equal(await hold(goTo(116, 100), dangers, told), null);
  assert.match(await hold(goTo(117, 100), dangers, told) ?? "", /at 117 100/u);
});

test("a newer death there is told again; a hurt within 30 minutes of the telling is not, one later is", async () => {
  const told: ToldDanger[] = [];
  assert.ok(await hold(goTo(100, 100), [died(5)], told));
  const hurtAfter = (minutes: number): Danger => hurt(-minutes);
  assert.equal(await hold(goTo(100, 100), [hurtAfter(10), died(5)], told, {}, HOME, NOW + 11 * MINUTE), null);
  assert.equal(await hold(goTo(100, 100), [hurtAfter(30), died(5)], told, {}, HOME, NOW + 31 * MINUTE), null, "30 minutes is not over 30");
  assert.match(await hold(goTo(100, 100), [hurtAfter(31), died(5)], told, {}, HOME, NOW + 31 * MINUTE) ?? "", /hurt you 0 min ago/u);
  const later = NOW + 40 * MINUTE;
  const newDeath = died(-35);
  assert.match(await hold(goTo(100, 100), [newDeath, hurtAfter(31), died(5)], told, {}, HOME, later) ?? "", /where you died 5 min ago/u);
  assert.equal(await hold(goTo(100, 100), [newDeath, hurtAfter(31), died(5)], told, {}, HOME, later), null);
});

test("a death newer than the telling is told again though a hurt speaks for the place", async () => {
  const told: ToldDanger[] = [];
  assert.ok(await hold(goTo(100, 100), [hurt(5)], told));
  assert.ok(await hold(goTo(100, 100), [hurt(-9), died(-2), hurt(5)], told, {}, HOME, NOW + 10 * MINUTE));
});

test("a walk is not held when the bot already stands within the record's reach; a build is", async () => {
  const inside = { position: { x: 95, y: 64, z: 100 } };
  assert.equal(await hold(goTo(100, 100), [hurt(5)], [], inside), null);
  assert.equal(await hold({ skill: "sleep", home: true }, [hurt(5)], [], inside), null);
  assert.equal(await hold(store("home"), [hurt(5)], [], inside), null);
  assert.match(await hold(BUILD_HERE, [hurt(5)], [], inside) ?? "", /^not started: at 95 100, where/u);
});

test("a build with its own x y z is held for that place; without all three, for where the bot stands", async () => {
  assert.match(await hold({ ...BUILD_HERE, x: 100, y: 64, z: 100 }, [hurt(5)]) ?? "", /at 100 100/u);
  assert.equal(await hold(BUILD_HERE, [hurt(5)]), null);
  assert.equal(await hold({ ...BUILD_HERE, x: 500, y: 64, z: 500 }, [hurt(5)], [], { position: { x: 100, y: 64, z: 100 } }), null);
  const noY: Step = { ...BUILD_HERE, x: 100, z: 100 };
  assert.equal(await hold(noY, [hurt(5)]), null);
  assert.match(await hold(noY, [hurt(5, 0, 0)]) ?? "", /^not started: at 0 0, where/u);
});

test("sleep at home and store at home go to the home's door", async () => {
  for (const step of [{ skill: "sleep", home: true }, store(), store("home")] as const) {
    assert.match(await hold(step, [hurt(5)]) ?? "", /^not started: at 100 100, where/u, JSON.stringify(step));
    assert.equal(await hold(step, [hurt(5)], [], {}, null), null, `${JSON.stringify(step)} without a home`);
  }
  assert.equal(await hold({ skill: "sleep" }, [hurt(5)]), null);
  assert.equal(await hold(store("warehouse"), [hurt(5)]), null);
});

const swapped = (x: number, dimension?: string): KnownPlace => ({ name: "Hut", detail: "", own: true, house: { ...HOUSE, door: { x, y: 64, z: x }, ...(dimension !== undefined && { dimension }) } });
const improve = (dangers: readonly Danger[], house: KnownPlace | null): Promise<string | null> =>
  dangerHold({ skill: "improve_house" }, snapshot(dangers), contextOf(HOME, { ownHouse: () => house }), [], NOW);

test("improve_house is judged at the house it swaps, not at the home", async () => {
  assert.match(await improve([hurt(5, 300, 300)], swapped(300)) ?? "", /^not started: at 300 300, where/u);
  assert.equal(await improve([hurt(5)], swapped(300)), null, "a danger at the home only");
  assert.equal(await improve([hurt(5)], null), null, "no house to swap");
  assert.match(await improve([died(5, 300, 300, "the_nether")], swapped(300, "the_nether")) ?? "", /at 300 300/u, "the house's own dimension");
  assert.equal(await improve([died(5, 300, 300)], swapped(300, "the_nether")), null);
});

const left = (door: Position, extra: Partial<UnfinishedHouse> = {}): UnfinishedHouse => ({ kind: "house", site: { door, facing: "north" }, part: 0, dimension: "overworld", owner: "Ayla", ...extra });
/** A move to Bruno's home, whose door is at 40 64 2. */
const move = (partnerOnline: boolean) => ({ pendingMove: () => ({ partner: "Bruno", door: { x: 40, y: 64, z: 2 }, partnerOnline, dimension: "overworld" }), moveDone: () => {} });
const AWAY = { position: { x: 300, y: 64, z: 300 } };
const atBot = hurt(5, 300, 300);
const buildAway = (step: Step, dangers: readonly Danger[], facts: Partial<SkillContext>): Promise<string | null> =>
  dangerHold(step, snapshot(dangers, AWAY), contextOf(HOME, facts), [], NOW);

const SMALL = classicTemplate(undefined, "small")!.id;

test("a build that goes back to an unfinished house is judged at its door", async () => {
  const warehouse: Step = { skill: "build", structure: "house", as: "warehouse" };
  const rows: readonly (readonly [string, Step, Position, Partial<SkillContext>])[] = [
    ["a house built as", warehouse, { x: 100, y: 64, z: 100 }, { building: { unfinished: left({ x: 100, y: 64, z: 100 }, { as: "warehouse", template: SMALL }) } }],
    ["the move's house", BUILD_HERE, { x: 40, y: 64, z: 2 }, { building: { unfinished: left({ x: 40, y: 64, z: 2 }, { template: SMALL }) }, villageMove: move(true) }],
  ];
  for (const [name, step, door, facts] of rows) {
    assert.match(await buildAway(step, [hurt(5, door.x, door.z)], facts) ?? "", new RegExp(`^not started: at ${door.x} ${door.z}, where`, "u"), name);
    assert.equal(await buildAway(step, [atBot], facts), null, `${name}: a danger where the bot stands`);
  }
});

test("the move's unfinished house is not where a build that does not resume it goes", async () => {
  const facts = { building: { unfinished: left({ x: 40, y: 64, z: 2 }, { template: SMALL }) }, villageMove: move(true) };
  const wall: Step = { skill: "build", structure: "wall" };
  assert.equal(await buildAway(wall, [hurt(5, 40, 2)], facts), null, "a wall");
  assert.match(await buildAway(wall, [atBot], facts) ?? "", /^not started: at 300 300, where/u);
  assert.equal(await buildAway({ ...BUILD_HERE, size: "medium" }, [atBot, hurt(5, 40, 2)], facts), null, "another size: a new house of the move");
});

test("x y z name the place, whatever house is unfinished or move pending", async () => {
  const named: Step = { ...BUILD_HERE, x: 100, y: 64, z: 100 };
  const unfinished = left({ x: 40, y: 64, z: 2 }, { template: SMALL });
  for (const facts of [{ building: { unfinished }, villageMove: move(true) }, { villageMove: move(true) }]) {
    assert.match(await buildAway(named, [hurt(5)], facts) ?? "", /^not started: at 100 100, where/u);
  }
});

test("a build whose site only the village can give is not held; a move that does not choose the site leaves it where the bot stands", async () => {
  const rows: readonly (readonly [string, Step, Partial<SkillContext>, "village" | "here"])[] = [
    ["a new warehouse", { skill: "build", structure: "house", as: "warehouse" }, {}, "village"],
    ["a new free house", { skill: "build", structure: "house", as: "free" }, {}, "village"],
    ["a warehouse at a wished side", { skill: "build", structure: "house", as: "warehouse", side: "north", x: 300, y: 64, z: 300 }, {}, "village"],
    ["the move's new house", BUILD_HERE, { villageMove: move(true) }, "village"],
    ["beside the partner", { ...BUILD_HERE, beside: "Bruno's home", x: 300, y: 64, z: 300 }, { villageMove: move(true) }, "village"],
    ["partner away", BUILD_HERE, { villageMove: move(false) }, "here"],
    ["a player's order", BUILD_HERE, { villageMove: move(true), requester: "Tom" }, "here"],
    ["for a player", { ...BUILD_HERE, for: "Tom" }, { villageMove: move(true) }, "here"],
    ["a wall", { skill: "build", structure: "wall" }, { villageMove: move(true) }, "here"],
  ];
  for (const [name, step, facts, site] of rows) {
    const held = await buildAway(step, [atBot, hurt(5)], facts);
    if (site === "village") assert.equal(held, null, name);
    else assert.match(held ?? "", /^not started: at 300 300, where/u, name);
  }
});

test("no record in reach, another dimension's death or another skill holds nothing", async () => {
  const steps: readonly Step[] = [goTo(100, 100), BUILD_HERE, { skill: "sleep", home: true }, store(), { skill: "improve_house" }];
  for (const step of steps) {
    assert.equal(await hold(step, []), null);
    assert.equal(await hold(step, [hurt(5, 500, 500)]), null);
  }
  assert.equal(await hold(goTo(100, 100), [died(5)], [], { dimension: "the_nether" }), null);
  assert.equal(await hold({ skill: "explore", toward: "north" } as Step, [hurt(5, 0, 0)]), null);
});

const STARTER_HOME = (x: number, hung: boolean): KnownPlace => ({ name: "Home", detail: "", own: true, home: true, house: { template: "small-home-europe", family: "europe", door: { x, y: 64, z: 0 }, facing: "north", materials: {}, starter: true, ...(hung && { hung: true }) } });

/** The night menu of a bot at 0 0 with its own home 25 blocks east, and a hurt there `minutesAgo`. */
function nightMenu(places: readonly KnownPlace[], dangers: readonly Danger[], kind: "night" | "low_health" = "night") {
  return situationView({
    info: { kind, cause: "night", raisedAt: 0, ...(kind === "low_health" && { health: 6 }) },snapshot: snapshot(dangers, { clock: { phase: "night", minutesUntilChange: 2, timeOfDay: 13_000 } }),
    places, objective: null, ordinary: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000,
  });
}
const labelsOf = (view: ReturnType<typeof nightMenu>): string[] => view.options.map(({ label }) => label).filter((label) => label.startsWith("go home"));

test("the go home and shut yourself in labels carry the home's warning, also after the ground read rewords them", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const dangers = [hurt(3, 25, 0, Date.now())];
  const far = STARTER_HOME(200, false);
  const walk = labelsOf(nightMenu([far], [hurt(3, 200, 0, Date.now())]));
  assert.deepEqual(walk, ["go home, where pillagers hurt you 3 min ago"]);
  assert.deepEqual(labelsOf(nightMenu([far], [hurt(3, 200, 0, Date.now())], "low_health")), walk, "a low-health menu's go home too");
  const shut = nightMenu([STARTER_HOME(25, false)], dangers);
  const [label] = labelsOf(shut);
  assert.match(label ?? "", /^go home, where pillagers hurt you 3 min ago, and shut yourself in until day/u);
  assert.match(labelsOf(withShutIn(shut, true))[0] ?? "", /^go home, where pillagers hurt you 3 min ago, and shut/u);
  const stay = nightMenu([STARTER_HOME(25, true)], dangers);
  assert.match(labelsOf(stay)[0] ?? "", /^go home, where pillagers hurt you 3 min ago, walk in/u);
  assert.match(labelsOf(atHungDoor(stay, stay.homeCheck!.layout, { doorway: [], breach: null, kinds: {} }, snapshot(dangers), true))[0] ?? "", /^go home, where pillagers hurt you/u);
});

test("the labels are unchanged without a record at the home", () => {
  const shut = nightMenu([STARTER_HOME(25, false)], []);
  assert.match(labelsOf(shut)[0] ?? "", /^go home and shut yourself in until day/u);
  assert.deepEqual(labelsOf(nightMenu([STARTER_HOME(200, false)], [hurt(3, 500, 500)])), ["go home"]);
});
