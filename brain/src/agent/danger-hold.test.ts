// The one warning before a walk or a build into a place this bot was hurt or died at: which steps are held, when told again, and the "go home" labels.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { SKILL_NAMES, type Step } from "../actions.ts";
import type { Danger } from "../danger-places.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { dangerHold, type ToldDanger } from "./danger-hold.ts";
import { atHungDoor, withShutIn } from "./shut-in-menu.ts";
import { situationView } from "./situation-options.ts";

const NOW = Date.parse("2027-01-01T12:00:00.000Z");
const MINUTE = 60_000;
const ago = (minutes: number, now = NOW): string => new Date(now - minutes * MINUTE).toISOString();
const hurt = (minutesAgo: number, x = 100, z = 100, now = NOW): Danger => ({ dimension: null, position: { x, y: 64, z }, at: ago(minutesAgo, now), died: false, reach: 16, threats: [{ name: "pillager", count: 2 }] });
const died = (minutesAgo: number, x = 100, z = 100): Danger => ({ dimension: "overworld", position: { x, y: 64, z }, at: ago(minutesAgo), died: true, reach: 16, threats: [] });

const snapshot = (dangers: readonly Danger[], facts: Partial<BotSnapshot> = {}): BotSnapshot => ({ ...new FakeRuntime().snapshot, position: { x: 0, y: 64, z: 0 }, dimension: "overworld", dangers, ...facts });
const HOUSE: NonNullable<KnownPlace["house"]> = { size: "small", style: "medieval", door: { x: 100, y: 64, z: 100 }, facing: "north", materials: {} };
const HOME: HomeRecord = { name: "Home", door: HOUSE.door, facing: "north", dimension: "overworld", min: { x: 98, y: 63, z: 98 }, max: { x: 102, y: 68, z: 102 }, house: HOUSE };

const goTo = (x: number, z: number): Step => ({ skill: "go_to", x, z });
const BUILD_HERE: Step = { skill: "build", structure: "house", size: "small" };
const store = (to?: "home" | "warehouse"): Step => ({ skill: "store_items", items: [{ item: "cobblestone" }], ...(to !== undefined && { to }) });
const hold = (step: Step, dangers: readonly Danger[], told: ToldDanger[] = [], facts: Partial<BotSnapshot> = {}, home: HomeRecord | null = HOME, now = NOW): string | null =>
  dangerHold(step, snapshot(dangers, facts), home, told, now);

test("a destination outside the told area but in another record's reach is held for itself", () => {
  const told: ToldDanger[] = [];
  const dangers = [hurt(5), hurt(6, 200, 100)];
  assert.ok(hold(goTo(100, 100), dangers, told));
  assert.match(hold(goTo(200, 100), dangers, told) ?? "", /at 200 100/u);
  // A newer death somewhere else is no news for a told area.
  assert.equal(hold(goTo(100, 100), [died(-2, 500, 500), ...dangers], told, {}, HOME, NOW + 10 * MINUTE), null);
});

test("the told area ends at the record's reach: 16 blocks from the told place is told, 17 is not", () => {
  const told: ToldDanger[] = [];
  const dangers = [hurt(5, 108, 100)];
  assert.ok(hold(goTo(100, 100), dangers, told));
  assert.equal(hold(goTo(116, 100), dangers, told), null);
  assert.match(hold(goTo(117, 100), dangers, told) ?? "", /at 117 100/u);
});

test("a newer death there is told again; a hurt within 30 minutes of the telling is not, one later is", () => {
  const told: ToldDanger[] = [];
  assert.ok(hold(goTo(100, 100), [died(5)], told));
  const hurtAfter = (minutes: number): Danger => hurt(-minutes);
  assert.equal(hold(goTo(100, 100), [hurtAfter(10), died(5)], told, {}, HOME, NOW + 11 * MINUTE), null);
  assert.equal(hold(goTo(100, 100), [hurtAfter(30), died(5)], told, {}, HOME, NOW + 31 * MINUTE), null, "30 minutes is not over 30");
  assert.match(hold(goTo(100, 100), [hurtAfter(31), died(5)], told, {}, HOME, NOW + 31 * MINUTE) ?? "", /hurt you 0 min ago/u);
  const later = NOW + 40 * MINUTE;
  const newDeath = died(-35);
  assert.match(hold(goTo(100, 100), [newDeath, hurtAfter(31), died(5)], told, {}, HOME, later) ?? "", /where you died 5 min ago/u);
  assert.equal(hold(goTo(100, 100), [newDeath, hurtAfter(31), died(5)], told, {}, HOME, later), null);
});

test("a death newer than the telling is told again though a hurt speaks for the place", () => {
  const told: ToldDanger[] = [];
  assert.ok(hold(goTo(100, 100), [hurt(5)], told));
  assert.ok(hold(goTo(100, 100), [hurt(-9), died(-2), hurt(5)], told, {}, HOME, NOW + 10 * MINUTE));
});

test("a walk is not held when the bot already stands within the record's reach; a build is", () => {
  const inside = { position: { x: 95, y: 64, z: 100 } };
  assert.equal(hold(goTo(100, 100), [hurt(5)], [], inside), null);
  assert.equal(hold({ skill: "sleep", home: true }, [hurt(5)], [], inside), null);
  assert.equal(hold(store("home"), [hurt(5)], [], inside), null);
  assert.match(hold(BUILD_HERE, [hurt(5)], [], inside) ?? "", /^not started: at 95 100, where/u);
});

test("a build with its own x z is held for that place; without, for where the bot stands", () => {
  assert.match(hold({ ...BUILD_HERE, x: 100, y: 64, z: 100 }, [hurt(5)]) ?? "", /at 100 100/u);
  assert.equal(hold(BUILD_HERE, [hurt(5)]), null);
  assert.equal(hold({ ...BUILD_HERE, x: 500, y: 64, z: 500 }, [hurt(5)], [], { position: { x: 100, y: 64, z: 100 } }), null);
});

test("sleep at home, store at home and improve_house go to the home's door", () => {
  for (const step of [{ skill: "sleep", home: true }, store(), store("home"), { skill: "improve_house" }] as const) {
    assert.match(hold(step, [hurt(5)]) ?? "", /^not started: at 100 100, where/u, JSON.stringify(step));
    assert.equal(hold(step, [hurt(5)], [], {}, null), null, `${JSON.stringify(step)} without a home`);
  }
  assert.equal(hold({ skill: "sleep" }, [hurt(5)]), null);
  assert.equal(hold(store("warehouse"), [hurt(5)]), null);
});

test("no record in reach, another dimension's death or another skill holds nothing", () => {
  const steps: readonly Step[] = [goTo(100, 100), BUILD_HERE, { skill: "sleep", home: true }, store(), { skill: "improve_house" }];
  for (const step of steps) {
    assert.equal(hold(step, []), null);
    assert.equal(hold(step, [hurt(5, 500, 500)]), null);
  }
  assert.equal(hold(goTo(100, 100), [died(5)], [], { dimension: "the_nether" }), null);
  assert.equal(hold({ skill: "explore", toward: "north" } as Step, [hurt(5, 0, 0)]), null);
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
