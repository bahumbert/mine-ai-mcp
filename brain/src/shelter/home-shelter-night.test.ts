// The night of the small-home shut-in (spec 2026-12-24-small-homes D2a, plan 2026-12-24-small-homes-w2 Task 2e): the bed,
// the watch, the day's opening, and the server at 20 and 10 ticks a second or stopped.
import assert from "node:assert/strict";
import test from "node:test";
import { digShelter } from "../skills/dig-shelter.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { cellOf, MAX_RESUMES } from "./flow-basics.ts";
import { homeShelterFlow } from "./home-shelter.ts";
import { centre, cut, DOOR, FAST, HOME, homeRig, INNER, intercept, LOWER, LOWER_KEY, mocked, RECORD, refused, ROOM, run, said, serverNight, UPPER, UPPER_KEY, cellKey, WALLS, type HomeRig } from "./home-shelter-fixtures.test.ts";
import { sleepEvidence, ZOMBIE } from "./bed-shelter-fixtures.test.ts";
import type { Position } from "../runtime-client.ts";
import type { ShelterContext } from "./resume.ts";

/** A night takes minutes of the fake clock: settled in steps of one second, within an hour. */
const NIGHT_MS = 3_600_000;
const STEP_MS = 1_000;

const carriedBed = [{ name: "cobblestone", count: 2 }, { name: "white_bed", count: 1, families: ["bed"] }];
const closed = (r: HomeRig) => {
  assert.notEqual(r.blockAt(LOWER), "air", "the lower doorway cell is closed");
  assert.notEqual(r.blockAt(UPPER), "air", "the upper doorway cell is closed");
};

test("a zombie inside, or a wall cell turning to air while waiting: two digs, failed naming it", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const mobbed = homeRig({ inventory: [], closed: true });
  clock.after(20, () => { mobbed.runtime.snapshot = { ...mobbed.runtime.snapshot, hostiles: [{ name: "zombie", position: centre(INNER) }] }; });
  mobbed.dayAt(300);
  const zombied = await run(clock, mobbed, homeShelterFlow(mobbed.context, HOME));
  assert.equal(zombied.status, "failed");
  assert.match(zombied.detail ?? "", /zombie/u);
  assert.deepEqual(mobbed.digs(), [UPPER_KEY, LOWER_KEY]);

  const wall = WALLS.find((cell) => cell.role === "wall" && cell.y === DOOR.y);
  assert.ok(wall !== undefined, "the starter has a wall cell beside the room");
  const opened = homeRig({ inventory: [], closed: true });
  clock.after(20, () => { opened.runtime.world.set(cellKey(wall), "air"); });
  opened.dayAt(300);
  const broke = await run(clock, opened, homeShelterFlow(opened.context, HOME));
  assert.equal(broke.status, "failed");
  assert.match(broke.detail ?? "", /^the wall at \S+ \S+ \S+ is open; my doorway is open now; dig in with \{"skill":"dig_shelter"\} for tonight; \{"skill":"build",[^}]*\} fills the wall/u);
  assert.deepEqual(opened.digs(), [UPPER_KEY, LOWER_KEY]);
});

for (const tps of [20, 10]) {
  test(`a night in bed at ${tps} ticks a second: one sleep that answers at the wake, and no dig before the day`, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    for (const bed of ["room", "carried"] as const) {
      const r = homeRig(bed === "carried" ? { inventory: carriedBed } : {});
      if (bed === "room") r.bedInRoom();
      const night = serverNight(clock, r, { tps, from: 13_000 });
      const started = clock.now();
      const result = await run(clock, r, homeShelterFlow(night.context, HOME), NIGHT_MS, STEP_MS);
      night.stop();
      assert.equal(result.status, "done");
      assert.equal(r.sleeps(), 1, bed);
      assert.ok(night.state.dugAt.every((timeOfDay) => timeOfDay >= 23_459), `dug at ${night.state.dugAt.join(", ")}`);
      assert.ok(clock.now() - started >= ((23_459 - 13_000) / tps) * 1_000, "the night lasts its ticks at this rate");
      assert.doesNotMatch(said(result), /did not sleep/u);
      assert.equal(clock.pendingGlobalTimers(), 0);
    }
  });

  test(`a night with no bed at ${tps} ticks a second: she waits out its ticks and digs at day`, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    const r = homeRig();
    const night = serverNight(clock, r, { tps, from: 20_000 });
    const result = await run(clock, r, homeShelterFlow(night.context, HOME), NIGHT_MS, STEP_MS);
    night.stop();
    assert.equal(result.status, "done");
    assert.equal(r.sleeps(), 0);
    assert.ok(night.state.dugAt.length === 2 && night.state.dugAt.every((timeOfDay) => timeOfDay >= 23_459), `dug at ${night.state.dugAt.join(", ")}`);
  });
}

/** The room's floor cells behind the door's 3 x 3 columns: the only ones a bed pair of the starter fits on. */
const BACK_ROW = ROOM.filter((cell) => cell.y === DOOR.y && Math.abs(cell.z - DOOR.z) > 1);
/** The floor cells beside the inner one: a bed on either back pair then cuts the third back cell off from the door. */
const FRONT_CORNERS = ROOM.filter((cell) => cell.y === DOOR.y && Math.abs(cell.z - DOOR.z) <= 1 && cell.x !== DOOR.x);
const chests = (cells: readonly Position[]) => ({ cells, block: "chest" });

// A carried bed with no pair left for it would be put in the yard, out of the shut home (plan 2026-12-25-vg1-review-fixes RF1a, r2 #1).
for (const tps of [20, 10]) {
  test(`a carried bed at ${tps} ticks a second: slept in only while the room has a pair for it or a bed stands there`, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    for (const hung of [true, false]) {
      for (const [name, filled, bedInRoom, sleeps] of [
        ["back row full", chests(BACK_ROW), false, 0],
        ["one back cell taken", chests(BACK_ROW.slice(0, 1)), false, 1],
        ["back row full, a bed there", chests(BACK_ROW), true, 1],
        ["both front corners taken", chests(FRONT_CORNERS), false, 0],
        ["a room of cave air", { cells: ROOM, block: "cave_air" }, false, 1],
      ] as const) {
        const r = homeRig({ inventory: carriedBed });
        for (const cell of filled.cells) r.runtime.world.set(cellKey(cell), filled.block);
        if (bedInRoom) r.bedInRoom();
        for (const cell of hung ? [LOWER, UPPER] : []) {
          r.runtime.world.set(cellKey(cell), "oak_door");
          r.runtime.openCells.set(cellKey(cell), false);
        }
        const night = serverNight(clock, r, { tps, from: 13_000 });
        const home = hung ? { ...HOME, house: { ...HOME.house, hung: true } } : HOME;
        const result = await run(clock, r, homeShelterFlow(night.context, home), NIGHT_MS, STEP_MS);
        night.stop();
        const label = `${name}, hung ${hung}`;
        assert.equal(r.sleeps(), sleeps, label);
        const slept = sleeps === 1 ? "; I slept till morning in my bed" : "";
        assert.equal(said(result), `${hung ? "the day came; I stayed behind my shut door" : "the day came and my doorway is open"}${slept}; resumes: 0`, label);
        assert.equal(clock.pendingGlobalTimers(), 0, label);
      }
    }
  });
}

test("the server stopped at night, in bed or not: she stays shut in, alive, and a cancel stops the step at once", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  for (const bed of [false, true]) {
    const r = homeRig();
    if (bed) r.bedInRoom();
    const night = serverNight(clock, r, { tps: 20, from: 14_000 });
    let alive = 0;
    const flow = homeShelterFlow({ ...night.context, alive: () => { alive += 1; } }, HOME);
    night.stop();
    clock.after(20 * 60_000, () => r.controller.abort());
    const result = await run(clock, r, flow, NIGHT_MS, STEP_MS);
    assert.equal(result.status, "stopped");
    assert.deepEqual(r.digs(), [], "never opened while it is night");
    closed(r);
    // In bed the one `sleep` call is pending all along; awake, each slice says she is alive.
    assert.equal(r.sleeps(), bed ? 1 : 0);
    if (!bed) assert.ok(alive >= 70, `alive ${alive} times in 20 minutes`);
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

// A `sleep` answered with no morning: refused for a mob that stays, woken at night, or a success that is no morning. None is
// sent again, and the words say why.
const NO_MORNING = [
  ["refused", refused("monsters are near the bed", "BED_HOSTILES_NEARBY"), "monsters are near the bed"],
  ["woken at night", { status: "partial" as const, error: "woke at night", code: null, preempted: false, result: { status: "partial" as const, sleep: sleepEvidence({ morning: false, observation: "woke at night" }) } }, "woke at night"],
  ["no morning", { status: "succeeded" as const, error: null, code: null, preempted: false, result: { status: "succeeded" as const, sleep: sleepEvidence({ morning: false, observation: "respawn set" }) } }, "respawn set"],
] as const;

for (const [name, answer, words] of NO_MORNING) {
  test(`a sleep answered with no morning (${name}): not sent again, the result says why she did not sleep, and no words say she slept`, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    const r = homeRig();
    r.bedInRoom();
    intercept(r, (tool) => (tool === "sleep" ? answer : null));
    r.runtime.blockingBed = ZOMBIE;
    let calls = 0;
    const act = r.context.body.act;
    r.context.body.act = (tool, input, reason, options) => { if (tool === "sleep") calls += 1; return act(tool, input, reason, options); };
    r.dayAt(60);
    const result = await run(clock, r, homeShelterFlow(r.context, HOME));
    assert.equal(result.status, "done");
    assert.equal(calls, 1, "one sleep is sent");
    assert.ok(said(result).includes(`I did not sleep till morning: ${words}`), said(result));
    assert.doesNotMatch(said(result), /I slept/u);
  });
}

const MORNING = { status: "succeeded" as const, error: null, code: null, preempted: false, result: { status: "succeeded" as const, sleep: { asleep: false, morning: true, respawnSet: true, placedBed: false, timeOfDay: 0, observation: "slept" } } };

for (const tps of [20, 10]) {
  for (const hung of [true, false]) {
    test(`asked to end after a slept night at ${tps} ticks a second, ${hung ? "behind a hung door" : "shut in"}: the day came, and the words say she slept`, async () => {
      const { clock, installed } = mocked(); using _installed = installed;
      const r = homeRig({ inventory: carriedBed });
      for (const cell of hung ? [LOWER, UPPER] : []) {
        r.runtime.world.set(cellKey(cell), "oak_door");
        r.runtime.openCells.set(cellKey(cell), false);
      }
      const night = serverNight(clock, r, { tps, from: 13_000 });
      let slept = false;
      const act = night.context.body.act.bind(night.context.body);
      night.context.body.act = async (tool, input, reason, options) => {
        const out = await act(tool, input, reason, options);
        if (tool === "sleep") slept = true;
        return out;
      };
      const home = hung ? { ...HOME, house: { ...HOME.house, hung: true } } : HOME;
      const result = await run(clock, r, homeShelterFlow(night.context, home, {}, () => slept), NIGHT_MS, STEP_MS);
      night.stop();
      const told = hung ? "the day came; I stayed behind my shut door" : "the day came and my doorway is open";
      assert.equal(said(result), `${told}; I slept till morning in my bed; resumes: 0`);
      assert.equal(r.sleeps(), 1);
      assert.equal(clock.pendingGlobalTimers(), 0);
    });
  }
}

// A night slept through in her own bed: the sleep's words tell it, so the clock's jump to morning adds no skip words.
for (const tps of [20, 10]) {
  test(`a night slept in her own bed at ${tps} ticks a second is told once`, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    const r = homeRig({ inventory: carriedBed, clock: { phase: "night", minutesUntilChange: 5, timeOfDay: 13_000, worldAge: 1_000 } });
    r.bedInRoom();
    const act = r.context.body.act.bind(r.context.body);
    let sleeps = 0;
    r.context.body.act = async (tool, input, reason, options) => {
      if (tool !== "sleep") return act(tool, input, reason, options);
      sleeps += 1;
      // The night passes in the sleep: the time of day jumps to morning. The world age moving only six seconds of ticks (chosen) is (unverified).
      r.runtime.snapshot = { ...r.runtime.snapshot, clock: { phase: "day", minutesUntilChange: 5, timeOfDay: 0, worldAge: 1_000 + 6 * tps } };
      r.dayAt(0);
      return { status: "succeeded", error: null, code: null, preempted: false, result: { status: "succeeded", sleep: sleepEvidence({}) } };
    };
    const result = await run(clock, r, homeShelterFlow(r.context, HOME));
    assert.equal(said(result), "the day came and my doorway is open; I slept till morning in my bed; resumes: 0");
    assert.equal(sleeps, 1);
  });
}

test("a slept night stopped in the wait: the sleep was sent, and the stop says nothing about a sleep", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  r.bedInRoom();
  let sent = 0;
  intercept(r, (tool) => { if (tool !== "sleep") return null; sent += 1; return MORNING; });
  clock.after(500, () => r.controller.abort());
  const result = await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.equal(result.status, "stopped");
  assert.equal(sent, 1, "the night was slept before the stop");
  assert.equal("detail" in result, false, "a stopped result carries no words about a sleep");
});

test("a sleep cut before it answered is sent again, within the resume bound", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const once = homeRig();
  once.bedInRoom();
  let cuts = 1;
  let calls = 0;
  intercept(once, (tool) => {
    if (tool !== "sleep") return null;
    calls += 1;
    return cuts-- > 0 ? cut() : { status: "succeeded", error: null, code: null, preempted: false, result: { status: "succeeded", sleep: { asleep: false, morning: true, respawnSet: true, placedBed: false, timeOfDay: 0, observation: "slept" } } };
  });
  once.dayAt(80);
  const result = await run(clock, once, homeShelterFlow(once.context, HOME));
  assert.equal(result.status, "done");
  assert.equal(calls, 2);
  assert.match(said(result), /resumes: 1 \(my sleep was cut/u);

  const always = homeRig();
  always.bedInRoom();
  let sent = 0;
  intercept(always, (tool) => {
    if (tool !== "sleep") return null;
    sent += 1;
    return cut();
  });
  always.dayAt(200);
  assert.equal((await run(clock, always, homeShelterFlow(always.context, HOME))).status, "done");
  assert.equal(sent, MAX_RESUMES);
});

test("a bed in the room: none is slept in at 12541, one is at 12542", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const before = homeRig({ clock: { phase: "day", minutesUntilChange: 5, timeOfDay: 12_541 } });
  before.bedInRoom();
  before.dayAt(40);
  assert.equal((await run(clock, before, homeShelterFlow(before.context, HOME))).status, "done");
  assert.equal(before.sleeps(), 0, "12541 is still day: no bed");

  const bedtime = homeRig();
  bedtime.bedInRoom();
  const night = serverNight(clock, bedtime, { tps: 20, from: 12_542 });
  assert.equal((await run(clock, bedtime, homeShelterFlow(night.context, HOME), NIGHT_MS, STEP_MS)).status, "done");
  night.stop();
  assert.equal(bedtime.sleeps(), 1, "12542 is bedtime: one sleep");
});

test("a dig refused at day: failed with the words, the doorway still closed", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const refusedDig = homeRig({ inventory: [], closed: true });
  intercept(refusedDig, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? refused("the server refused the dig") : null));
  refusedDig.dayAt(20);
  const stuck = await run(clock, refusedDig, homeShelterFlow(refusedDig.context, HOME));
  assert.equal(stuck.status, "failed");
  assert.ok((stuck.detail ?? "").startsWith(`the day came but I could not open my doorway at ${cellOf(UPPER)}: the server refused the dig; it is still closed`), stuck.detail);
  closed(refusedDig);
});

test("asked to end before bedtime with a bed in the room: no sleep is sent, the doorway is opened", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  r.bedInRoom();
  const asked = await run(clock, r, homeShelterFlow(r.context, HOME, {}, () => true));
  assert.equal(asked.status, "done");
  assert.equal(r.sleeps(), 0, "no sleep after the shelter was asked to end");
  assert.deepEqual(r.digs(), [UPPER_KEY, LOWER_KEY]);
});

test("a minutes deadline by day ends the shut-in as the time in my small home ending, not the day: it places, then digs upper first", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  const context: ShelterContext = { ...r.context, timings: { ...FAST, minuteMs: 50 }, dayCame: async () => true };
  const result = await run(clock, r, homeShelterFlow(context, HOME, { minutes: 1 }));
  assert.equal(result.status, "done");
  assert.match(said(result), /the time in my small home ended/u);
  assert.doesNotMatch(said(result), /the day came/u);
  assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
  assert.deepEqual(r.digs(), [UPPER_KEY, LOWER_KEY]);
});

test("the step tells its caller whether it began by day with minutes, and ends when another step asks", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  for (const [phase, timeOfDay, minutes, byDay] of [["day", 1_000, 1, true], ["night", 13_000, 1, false], ["night", 13_000, undefined, false]] as const) {
    const r = homeRig({ clock: { phase, minutesUntilChange: 5, timeOfDay } });
    const told: boolean[] = [];
    let ask = false;
    clock.after(1_000, () => { ask = true; });
    const context = contextFor(r.runtime, { home: () => RECORD, body: r.context.body, shelterBegunByDay: (value: boolean) => { told.push(value); }, shelterExitRequested: () => ask });
    const result = await run(clock, r, digShelter(context, { skill: "dig_shelter", home: true, ...(minutes !== undefined && { minutes }) }), 300_000, 500);
    assert.equal(result.status, "done");
    assert.deepEqual(told, [byDay], `${phase}, minutes ${minutes}`);
  }
});

/** The block names of the doorway's places, in the order the step sent them. */
const placedBlocks = (r: HomeRig) => r.runtime.submitted.filter((call) => call.tool === "raw_action" && call.input.operation === "place").map((call) => call.input.block_name);
/** The items of each `equip` call, in order. */
const equipped = (r: HomeRig) => r.runtime.submitted.filter((call) => call.tool === "equip").map((call) => call.input.items);
const carriedOf = (r: HomeRig, item: string) => r.runtime.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);

/**
 * The doorway's closing order by what she carries (the block that drops itself goes first, glass gives no copy of
 * itself) and the morning hold of the pickaxe (one hold for both cells; the cobblestone it digs comes back).
 */
const closingRows = [
  { name: "dirt before cobblestone, with no pickaxe", inventory: [{ name: "cobblestone", count: 1 }, { name: "dirt", count: 1 }], placed: ["dirt", "cobblestone"], equipped: [] },
  { name: "dirt before glass, though more glass is carried", inventory: [{ name: "glass", count: 3 }, { name: "dirt", count: 2 }], placed: ["dirt", "dirt"], equipped: [] },
  { name: "cobblestone and a carried pickaxe: held once for the morning's two digs, and both blocks come back", inventory: [{ name: "cobblestone", count: 2 }, { name: "iron_pickaxe", count: 1 }], placed: ["cobblestone", "cobblestone"], equipped: [[{ item_name: "iron_pickaxe", destination: "hand" }]], back: 2 },
  { name: "cobblestone alone: closed with it as today, and the morning dig holds nothing", inventory: [{ name: "cobblestone", count: 2 }], placed: ["cobblestone", "cobblestone"], equipped: [] },
] as const;

for (const row of closingRows) {
  test(`the doorway's closing and the morning dig, ${row.name}`, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    const r = homeRig({ inventory: [...row.inventory], drops: "game" });
    r.dayAt(300);
    const result = await run(clock, r, homeShelterFlow(r.context, HOME));
    assert.equal(result.status, "done");
    assert.deepEqual(placedBlocks(r), row.placed);
    assert.deepEqual(equipped(r), row.equipped);
    if ("back" in row) assert.equal(carriedOf(r, "cobblestone"), row.back, "the cobblestone the pickaxe dig drops is carried again");
  });
}

test("a crafting table carried is no doorway block: the station is left out as the small home's build leaves it out", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig({ inventory: [{ name: "crafting_table", count: 3 }, { name: "dirt", count: 1 }, { name: "cobblestone", count: 1 }], drops: "game" });
  r.runtime.itemFamilies = { station: ["crafting_table"] };
  r.dayAt(300);
  const result = await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.equal(result.status, "done");
  assert.deepEqual(placedBlocks(r), ["dirt", "cobblestone"], "the two doorway blocks are the dirt and the cobblestone, not the table");
  assert.equal(carriedOf(r, "crafting_table"), 3, "the three crafting tables stay in the inventory");
});

test("the doorway leaves out stations and owed blocks together: one dirt of two is promised, then both", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const rows = [
    { owed: 1, status: "done", placed: ["dirt", "cobblestone"] },
    { owed: 2, status: "failed", placed: [] },
  ] as const;
  for (const row of rows) {
    const r = homeRig({ inventory: [{ name: "crafting_table", count: 3 }, { name: "dirt", count: 2 }, { name: "cobblestone", count: 1 }], drops: "game" });
    r.runtime.itemFamilies = { station: ["crafting_table"] };
    r.dayAt(300);
    const owed = () => [{ item: "dirt", count: row.owed, partner: "Tom", tradeId: "t1" }];
    const result = await run(clock, r, homeShelterFlow({ ...r.context, owed }, HOME));
    assert.equal(result.status, row.status, `${row.owed} dirt owed`);
    assert.deepEqual(placedBlocks(r), row.placed, `${row.owed} dirt owed`);
  }
});

/**
 * The morning's hold of the pickaxe (`openDoorway`), answered by the body each way an action stops: a cut one is sent
 * again by the resume, a refused one lets the dig go on by hand (the hold is asked again for the next cell), a cancelled
 * one digs nothing and the step stops.
 */
const holdRows = [
  { answer: "cut", name: "the morning's hold cut: sent again, and both cobblestone blocks come back", holds: 2, digs: [UPPER_KEY, LOWER_KEY], back: 2, status: "done" },
  { answer: "refused", name: "the morning's hold refused: each dig goes on by hand, and nothing drops", holds: 2, digs: [UPPER_KEY, LOWER_KEY], back: 0, status: "done" },
  { answer: "cancelled", name: "the morning's hold cancelled: nothing is dug, and the step stops", holds: 1, digs: [], back: 0, status: "stopped" },
] as const;

for (const row of holdRows) {
  test(row.name, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    const r = homeRig({ inventory: [{ name: "cobblestone", count: 2 }, { name: "iron_pickaxe", count: 1 }], drops: "game" });
    let holds = 0;
    intercept(r, (tool) => {
      if (tool !== "equip") return null;
      holds += 1;
      if (row.answer === "cancelled") { r.controller.abort(); return cut(); }
      if (row.answer === "refused") return refused("the server refused the hold");
      return holds === 1 ? cut() : null;
    });
    // Shut in first (the closing places both cells), then the morning comes.
    r.dayAt(300);
    const result = await run(clock, r, homeShelterFlow(r.context, HOME));
    assert.equal(result.status, row.status);
    assert.equal(holds, row.holds, "times the hold was asked");
    assert.deepEqual(r.digs(), row.digs);
    assert.equal(carriedOf(r, "cobblestone"), row.back);
    if (row.status === "stopped") closed(r);
  });
}

const MOB_REFUSAL = "[BED_HOSTILES_NEARBY] a zombie";

for (const tps of [20, 10]) {
  for (const leaves of [true, false]) {
    test(`a bed refused for a mob at ${tps} ticks a second, the zombie ${leaves ? "leaves: a second sleep, slept" : "stays: one call"}`, async () => {
      const { clock, installed } = mocked(); using _installed = installed;
      const r = homeRig();
      r.bedInRoom();
      r.runtime.blockingBed = ZOMBIE;
      const night = serverNight(clock, r, { tps, from: 13_000 });
      let calls = 0;
      const act = night.context.body.act;
      night.context.body.act = (tool, input, reason, options) => {
        if (tool !== "sleep" || ++calls > 1) return act.call(night.context.body, tool, input, reason, options);
        return Promise.resolve(refused(MOB_REFUSAL, "BED_HOSTILES_NEARBY"));
      };
      let atLeaving = 0;
      if (leaves) clock.after(60_000, () => { atLeaving = calls; r.runtime.blockingBed = []; });
      const result = await run(clock, r, homeShelterFlow(night.context, HOME), NIGHT_MS, STEP_MS);
      night.stop();
      assert.equal(result.status, "done");
      assert.equal(calls, leaves ? 2 : 1);
      if (leaves) {
        assert.equal(atLeaving, 1, "no second sleep while the zombie stands");
        assert.match(said(result), /; I slept till morning in my bed at a second try; resumes: 0$/u);
      } else assert.ok(said(result).includes(`I did not sleep till morning: ${MOB_REFUSAL}`), said(result));
      assert.equal(clock.pendingGlobalTimers(), 0);
    });
  }
}

test("the home asks about the bed the refusal names", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  r.bedInRoom();
  const named = { x: INNER.x, y: INNER.y, z: INNER.z + 7 };
  const refusal = { ...refused(MOB_REFUSAL, "BED_HOSTILES_NEARBY"), result: { status: "failed", error: MOB_REFUSAL, sleep: sleepEvidence({ morning: false, bedPosition: named }) } };
  intercept(r, (tool) => (tool === "sleep" ? refusal : null));
  const asked: Position[] = [];
  r.runtime.bedBlockers = async (bed) => { asked.push(bed); return ZOMBIE; };
  r.dayAt(300);
  await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.deepEqual(asked[0], named);
});

test("a push out of the home between the refusal and the second try: no early call", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  // The doorway's blocks come back from the dig that lets her in again.
  const r = homeRig({ inventory: [{ name: "cobblestone", count: 2 }, { name: "iron_pickaxe", count: 1 }], drops: "game" });
  r.bedInRoom();
  r.runtime.blockingBed = ZOMBIE;
  let calls = 0;
  const act = r.context.body.act;
  r.context.body.act = (tool, input, reason, options) => {
    if (tool !== "sleep") return act.call(r.context.body, tool, input, reason, options);
    calls += 1;
    if (calls > 1) return Promise.resolve(MORNING);
    // Pushed out just after the refusal; the zombie leaves long after the home is shut again.
    clock.after(1, () => r.moveOutside());
    clock.after(400, () => { early = calls; r.runtime.blockingBed = []; });
    return Promise.resolve(refused(MOB_REFUSAL, "BED_HOSTILES_NEARBY"));
  };
  let early = 0;
  r.dayAt(900);
  const result = await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.equal(early, 1, said(result));
  assert.equal(calls, 2);
  assert.match(said(result), /at a second try; resumes: 1/u);
});

for (const ends of ["stop", "day", "finish"] as const) {
  test(`${ends} while a second try is due at home: no second call`, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    const r = homeRig();
    r.bedInRoom();
    let calls = 0;
    const act = r.context.body.act;
    r.context.body.act = (tool, input, reason, options) => {
      if (tool !== "sleep") return act.call(r.context.body, tool, input, reason, options);
      calls += 1;
      return Promise.resolve(refused(MOB_REFUSAL, "BED_HOSTILES_NEARBY"));
    };
    let finish = false;
    let day = false;
    r.runtime.bedBlockers = async () => {
      if (ends === "stop") r.controller.abort();
      else if (ends === "day") day = true;
      else finish = true;
      return [];
    };
    const result = await run(clock, r, homeShelterFlow({ ...r.context, dayCame: async () => day }, HOME, {}, () => finish));
    assert.equal(calls, 1);
    assert.equal(result.status, ends === "stop" ? "stopped" : "done");
  });
}

test("asked to end in the night's wait: the result's last words say the shelter was ended early", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  const asked = await run(clock, r, homeShelterFlow(r.context, HOME, {}, () => true));
  assert.equal(asked.status, "done", said(asked));
  assert.ok(said(asked).endsWith("; the shelter was ended early for another decision"), said(asked));
});

test("a cancel as the shelter ends at home: stopped, with no words", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig({ clock: { phase: "night", minutesUntilChange: 5, timeOfDay: 13_000, worldAge: 1_000 } });
  clock.after(1_000, () => {
    r.runtime.snapshot = { ...r.runtime.snapshot, clock: { phase: "day", minutesUntilChange: 5, timeOfDay: 500, worldAge: 1_020 } };
    r.dayAt(0);
  });
  // The door's last pick-up is the exit's last action: the first clock read after it is the end read, and a cancel there stops the result.
  let picked = false;
  const act = r.context.body.act;
  r.context.body.act = (tool, input, reason, options) => act.call(r.context.body, tool, input, reason, options).then((outcome) => {
    if (tool === "pick_up_items") picked = true;
    return outcome;
  });
  const status = r.runtime.status.bind(r.runtime);
  r.runtime.status = async () => {
    const snapshot = await status();
    if (picked) r.controller.abort();
    return snapshot;
  };
  const result = await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.equal(result.status, "stopped", said(result));
});

// One second of the fake clock at the server's rate: the time of day and the world age both move `tps` ticks, unless the
// clock jumps (players asleep skip the night: the time of day moves on, the world age does not).
for (const tps of [20, 10]) {
  test(`at ${tps} ticks a second, the night's clock jumps to morning in the wait: the result ends with the skip words; an ordinary dawn has none`, async () => {
    for (const [dawn, words] of [[{ timeOfDay: 500, worldAge: 1_000 + tps }, /the night was skipped: the clock jumped to day/u], [{ timeOfDay: 13_000 + tps, worldAge: 1_000 + tps }, null]] as const) {
      const { clock, installed } = mocked(); using _installed = installed;
      const r = homeRig({ clock: { phase: "night", minutesUntilChange: 5, timeOfDay: 13_000, worldAge: 1_000 } });
      clock.after(1_000, () => {
        r.runtime.snapshot = { ...r.runtime.snapshot, clock: { phase: "day", minutesUntilChange: 5, ...dawn } };
        r.dayAt(0);
      });
      const result = await run(clock, r, homeShelterFlow(r.context, HOME));
      assert.equal(result.status, "done", said(result));
      if (words === null) assert.doesNotMatch(said(result), /the night was skipped/u);
      else assert.match(said(result), words);
    }
  });
}
