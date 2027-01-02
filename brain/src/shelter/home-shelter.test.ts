// The doorway of the small-home shut-in (spec 2026-12-24-small-homes D2a, plan 2026-12-24-small-homes-w2 Task 2e): the
// refusals, the way in, the two places, the take-back, the dug blocks, and what a cut call does. The end states a later
// step meets are followed up here and in `doorway.test.ts` (code-changes.md "Next action from every new end state").
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "../actions.ts";
import { TEMPLATES, templateFor } from "../building/templates.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { runStep } from "../skills.ts";
import { digShelter } from "../skills/dig-shelter.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime } from "../testing.ts";
import { cellOf } from "./flow-basics.ts";
import { homeLayout, homeShelterFlow } from "./home-shelter.ts";
import { openDoorway } from "./home-doorway.ts";
import { centre, cut, DOOR, HOME, holding, homeRig, HOUSE, INNER, intercept, LOWER, LOWER_KEY, mocked, OUTER, RECORD, refused, ROOM, run, said, serverNight, UPPER, UPPER_KEY, cellKey, type HomeRig } from "./home-shelter-fixtures.test.ts";
import type { ShelterContext } from "./resume.ts";

const PLAIN = /\{"skill":"dig_shelter"\}/u;
const HOME_STEP: Extract<Step, { skill: "dig_shelter" }> = { skill: "dig_shelter", home: true };

/** A later step's context over the rig's world: nothing kept but the records. */
const atHome = (r: HomeRig) => contextFor(r.runtime, { body: r.context.body, home: () => RECORD, ownHouses: () => [{ name: RECORD.name, detail: "", own: true, house: { ...HOUSE, dimension: RECORD.dimension } }] });

const zombie = (at: typeof INNER) => ({ name: "zombie", hostile: true, count: 1, distance: 1, position: centre(at) });
const bothOpen = (r: HomeRig) => {
  assert.equal(r.blockAt(LOWER), "air", "the lower doorway cell is open");
  assert.equal(r.blockAt(UPPER), "air", "the upper doorway cell is open");
};

test("the starter's doorway is on its door's column, the inside cell behind it and the front cell before it", () => {
  const layout = homeLayout(HOME);
  assert.ok(layout !== null);
  assert.deepEqual(layout.doorway, [LOWER, UPPER]);
  assert.deepEqual(layout.inner, INNER);
  assert.deepEqual(layout.outer, OUTER);
  assert.deepEqual(layout.room.map(cellKey).sort(), ROOM.map(cellKey).sort());
});

test("a night from inside: the doorway is placed lower first; at day it is dug upper first, done, and a walk out digs nothing", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  r.dayAt(20);
  const result = await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.equal(result.status, "done");
  assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
  assert.deepEqual(r.digs(), [UPPER_KEY, LOWER_KEY]);
  // The next action from the finished end state: a walk step out of the house finishes, and digs nothing.
  const walked = await run(clock, r, runStep({ skill: "go_to", x: 20, y: 64, z: 0 }, atHome(r)), 120_000, 1_000);
  assert.equal(walked.status, "done", said(walked));
  assert.deepEqual(r.digs(), [UPPER_KEY, LOWER_KEY], "the walk out digs nothing more");
  bothOpen(r);
});

test("one block carried with both doorway cells open: failed with the count and nothing placed; nothing carried and both cells filled: it waits for day", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const short = homeRig({ inventory: [{ name: "cobblestone", count: 1 }] });
  const failed = await run(clock, short, homeShelterFlow(short.context, HOME));
  assert.equal(failed.status, "failed");
  assert.match(failed.detail ?? "", /missing 1 full block to shut my doorway \(I carry 1\)/u);
  assert.match(failed.detail ?? "", PLAIN, "the refusal names the plain step");
  assert.deepEqual(short.places(), []);

  const waiting = homeRig({ inventory: [], closed: true });
  waiting.dayAt(30);
  const waited = await run(clock, waiting, homeShelterFlow(waiting.context, HOME));
  assert.equal(waited.status, "done");
  assert.deepEqual(waiting.places(), [], "nothing placed: both cells were already closed");
});

test("of two carried blocks one is owed to a trade: the doorway is not shut with it", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  const owed = () => [{ item: "cobblestone", count: 1, partner: "Tom", tradeId: "t1" }];
  const failed = await run(clock, r, homeShelterFlow({ ...r.context, owed }, HOME));
  assert.equal(failed.status, "failed");
  assert.match(failed.detail ?? "", /missing 1 full block to shut my doorway \(I carry 1\)/u);
  assert.deepEqual(r.places(), []);
});

test("two kinds of block, one of each, shut the doorway", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig({ inventory: [{ name: "cobblestone", count: 1 }, { name: "dirt", count: 1 }] });
  r.dayAt(20);
  assert.equal((await run(clock, r, homeShelterFlow(r.context, HOME))).status, "done");
  assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
});

test("a drop read that fails does not stop the shut-in: it only orders the blocks", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  r.runtime.blockDrops = async () => { throw new Error("could not read what drops"); };
  r.dayAt(20);
  assert.equal((await run(clock, r, homeShelterFlow(r.context, HOME))).status, "done");
  assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
});

test("a second place refused takes the first back and fails; a take-back refused too fails naming the closed cell", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const back = homeRig();
  intercept(back, (tool, input) => (tool === "raw_action" && input.operation === "place" && Number(input.y) === LOWER.y ? refused("the upper place was refused") : null));
  const taken = await run(clock, back, homeShelterFlow(back.context, HOME));
  assert.equal(taken.status, "failed");
  assert.match(taken.detail ?? "", /the upper place was refused/u);
  assert.match(taken.detail ?? "", /my doorway is open/u);
  assert.match(taken.detail ?? "", PLAIN);
  assert.deepEqual(back.digs(), [LOWER_KEY], "the lower cell is taken back");
  bothOpen(back);

  // A first place refused: there is nothing to dig.
  const first = homeRig();
  intercept(first, (tool, input) => (tool === "raw_action" && input.operation === "place" ? refused("the lower place was refused") : null));
  const none = await run(clock, first, homeShelterFlow(first.context, HOME));
  assert.equal(none.status, "failed");
  assert.deepEqual(first.digs(), [], "nothing to take back");

  // A cell already shut before the step, and the other place refused: it is opened too, never left half shut.
  const half = homeRig();
  half.runtime.world.set(LOWER_KEY, "oak_planks");
  intercept(half, (tool, input) => (tool === "raw_action" && input.operation === "place" ? refused("the upper place was refused") : null));
  assert.equal((await run(clock, half, homeShelterFlow(half.context, HOME))).status, "failed");
  bothOpen(half);

  // The upper cell's place stands on the lower cell (its support is at the lower cell's height): refused, and the take-back too.
  const stuck = homeRig();
  intercept(stuck, (tool, input) => {
    if (tool !== "raw_action") return null;
    if (input.operation === "place" && Number(input.y) === LOWER.y) return refused("the upper place was refused");
    return input.operation === "dig" ? refused("the dig was refused") : null;
  });
  const closed = await run(clock, stuck, homeShelterFlow(stuck.context, HOME));
  assert.equal(closed.status, "failed");
  assert.match(closed.detail ?? "", new RegExp(`the doorway cell ${cellOf(LOWER)} stays closed`, "u"));
});

test("a zombie or a player in the room: failed naming it, and nothing placed", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const mobbed = homeRig();
  mobbed.runtime.snapshot = { ...mobbed.runtime.snapshot, mobs: [zombie(INNER)] };
  const zombied = await run(clock, mobbed, homeShelterFlow(mobbed.context, HOME));
  assert.equal(zombied.status, "failed");
  assert.match(zombied.detail ?? "", /zombie/u);
  assert.match(zombied.detail ?? "", PLAIN, "the refusal names the plain step");
  assert.deepEqual(mobbed.places(), []);

  const player = homeRig();
  player.runtime.snapshot = { ...player.runtime.snapshot, players: [{ username: "Ayla", position: centre(ROOM[0]!) }] };
  const playerIn = await run(clock, player, homeShelterFlow(player.context, HOME));
  assert.equal(playerIn.status, "failed");
  assert.match(playerIn.detail ?? "", /Ayla/u);
  assert.deepEqual(player.places(), []);
});

test("a zombie in the room behind a nearer zombie outside: the status lists one per species, its hostiles list every one", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const behind = ROOM.find((cell) => cell.y === DOOR.y && cellKey(cell) !== cellKey(INNER))!;
  const outside = { x: 2, y: 64, z: 1 };
  const r = homeRig();
  r.runtime.snapshot = { ...r.runtime.snapshot, mobs: [{ ...zombie(outside), count: 2 }], hostiles: [{ name: "zombie", position: centre(outside) }, { name: "zombie", position: centre(behind) }] };
  const result = await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /hostile zombie is in my small home/u);
  assert.deepEqual(r.places(), []);
});

test("a player who comes into the room on the walk in: failed naming it, nothing placed, the doorway left open", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig({ closed: true, outside: true, drops: "carried" });
  const walkIn = r.runtime.succeedEffects.navigate!;
  r.runtime.succeedEffects.navigate = (input) => {
    walkIn(input);
    if (Number(input.z) === INNER.z) r.runtime.snapshot = { ...r.runtime.snapshot, players: [{ username: "Ayla", position: centre(ROOM[0]!) }] };
  };
  const result = await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.equal(result.status, "failed");
  assert.match(result.detail ?? "", /Ayla/u);
  assert.deepEqual(r.places(), [], "nothing is shut in with a player there");
  bothOpen(r);
});

test("a cancel after one place stops; the same step again places the other cell only", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  const placeOnce = r.runtime.succeedEffects.raw_action!;
  r.runtime.succeedEffects.raw_action = (input) => { placeOnce(input); if (input.operation === "place") r.controller.abort(); };
  const first = await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.equal(first.status, "stopped");
  assert.deepEqual(r.places(), [LOWER_KEY]);

  r.runtime.succeedEffects.raw_action = placeOnce;
  const again: ShelterContext = { ...r.context, signal: new AbortController().signal };
  r.dayAt(20);
  const second = await run(clock, r, homeShelterFlow(again, HOME));
  assert.equal(second.status, "done");
  assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
});

test("outside with the doorway closed: two digs, a walk in, two places; dug blocks that are lost: failed with the doorway open", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const picked = homeRig({ inventory: [], closed: true, outside: true, drops: "carried" });
  picked.dayAt(60);
  const done = await run(clock, picked, homeShelterFlow(picked.context, HOME));
  assert.equal(done.status, "done");
  assert.deepEqual(picked.digs().slice(0, 2), [UPPER_KEY, LOWER_KEY]);
  assert.deepEqual(picked.walks().slice(0, 2), [cellKey(OUTER), cellKey(INNER)], "to the front cell, then in");
  assert.deepEqual(picked.places(), [LOWER_KEY, UPPER_KEY]);

  const lost = homeRig({ inventory: [], closed: true, outside: true, drops: "lost" });
  const short = await run(clock, lost, homeShelterFlow(lost.context, HOME));
  assert.equal(short.status, "failed");
  assert.match(short.detail ?? "", /missing 2 full blocks/u);
  assert.deepEqual(lost.digs(), [UPPER_KEY, LOWER_KEY]);
  bothOpen(lost);
});

test("dug blocks left lying are picked up before the doorway is shut, and again after it is opened at day", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig({ inventory: [], closed: true, outside: true, drops: "lying" });
  r.dayAt(60);
  const done = await run(clock, r, homeShelterFlow(r.context, HOME));
  assert.equal(done.status, "done");
  assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
  assert.deepEqual(r.runtime.groundItems, [], "nothing of hers is left on the floor");
  assert.deepEqual(r.runtime.snapshot.inventory, [{ name: "cobblestone", count: 2 }].map((stack) => ({ ...stack, name: "oak_planks" })));
});

test("moved out: back in and closed again within the bound, past the bound failed; a doorway cell turned to air is placed again", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const once = homeRig({ inventory: [{ name: "oak_planks", count: 0 }], closed: true, drops: "carried" });
  clock.after(20, () => once.moveOutside());
  once.dayAt(200);
  const back = await run(clock, once, homeShelterFlow(once.context, HOME));
  assert.equal(back.status, "done");
  assert.match(back.detail ?? "", /resumes: 1/u);
  assert.deepEqual(once.places(), [LOWER_KEY, UPPER_KEY], "closed again from outside: lower first");

  const always = homeRig({ inventory: [{ name: "oak_planks", count: 2 }], closed: true, drops: "carried" });
  always.moveOutside();
  const stopMoving = clock.every(() => always.moveOutside(), 20);
  const bounded = await run(clock, always, homeShelterFlow(always.context, HOME));
  stopMoving();
  assert.equal(bounded.status, "failed");
  assert.match(bounded.detail ?? "", /resumes: 4/u);
  assert.match(bounded.detail ?? "", PLAIN);
  // The next action from there, the same step once she is left alone: it shuts her in and ends at day.
  always.dayAt(200);
  assert.equal((await run(clock, always, homeShelterFlow(always.context, HOME))).status, "done");

  const cell = homeRig({ inventory: [{ name: "cobblestone", count: 1 }], closed: true });
  clock.after(20, () => { cell.runtime.world.set(LOWER_KEY, "air"); });
  cell.dayAt(120);
  const replaced = await run(clock, cell, homeShelterFlow(cell.context, HOME));
  assert.equal(replaced.status, "done");
  assert.ok(cell.places().includes(LOWER_KEY), "the cell turned to air is placed again");
});

test("a walk the body is taken from stops the step, one the runtime refuses fails it with the way to dig in: to the front cell and in, nothing placed", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  for (const answer of [cut(), { ...cut(), preempted: true }, refused("no path")]) {
    for (const target of [OUTER, INNER]) {
      const r = homeRig({ closed: true, outside: true, drops: "carried" });
      intercept(r, (tool, input) => (tool === "navigate" && Number(input.z) === target.z ? answer : null));
      const result = await run(clock, r, homeShelterFlow(r.context, HOME));
      assert.equal(result.status, answer.status === "failed" ? "failed" : "stopped", `walk to ${cellOf(target)}, ${answer.status}, preempted ${answer.preempted}`);
      if (result.status === "failed") assert.match(result.detail, /no path; dig in with \{"skill":"dig_shelter"\}/u);
      assert.deepEqual(r.places(), []);
      assert.equal(r.digs().length, target === OUTER ? 0 : 2);
    }
  }
  // The pick-up of the dug blocks is a walk too.
  const picking = homeRig({ inventory: [], closed: true, outside: true, drops: "lying" });
  intercept(picking, (tool) => (tool === "pick_up_items" ? cut() : null));
  assert.equal((await run(clock, picking, homeShelterFlow(picking.context, HOME))).status, "stopped");
  assert.deepEqual(picking.places(), []);
});

/** The first raw call of this kind is cut by a reflex, which moves her out when asked to. */
function cutOnce(r: HomeRig, operation: "dig" | "place", movedOut = false): void {
  let cuts = 1;
  intercept(r, (tool, input) => {
    if (tool !== "raw_action" || input.operation !== operation || cuts-- <= 0) return null;
    if (movedOut) r.moveOutside();
    return cut();
  });
}

test("a dig or a place a reflex cuts is sent again as a resume: on the way in, on a place, at day, and after a breach", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const entering = homeRig({ inventory: [], closed: true, outside: true, drops: "carried" });
  cutOnce(entering, "dig");
  entering.dayAt(200);
  const entered = await run(clock, entering, homeShelterFlow(entering.context, HOME));
  assert.equal(entered.status, "done", said(entered));
  assert.match(said(entered), /resumes: 1 \(my dig was cut/u);
  assert.deepEqual(entering.places(), [LOWER_KEY, UPPER_KEY], "she got in and shut the doorway");

  const placing = homeRig();
  cutOnce(placing, "place", true);
  placing.dayAt(200);
  const placed = await run(clock, placing, homeShelterFlow(placing.context, HOME));
  assert.equal(placed.status, "done", said(placed));
  assert.match(said(placed), /resumes: 1 \(my place was cut/u);
  assert.equal(placing.walks()[0], cellKey(INNER), "moved out by the reflex: she walks back in before placing");
  assert.deepEqual(placing.places(), [LOWER_KEY, UPPER_KEY]);

  const morning = homeRig({ inventory: [], closed: true, clock: { phase: "day", minutesUntilChange: 5, timeOfDay: 1_000 } });
  cutOnce(morning, "dig");
  const exit = await run(clock, morning, homeShelterFlow(morning.context, HOME, { minutes: 1 }, () => true));
  assert.equal(exit.status, "done", said(exit));
  bothOpen(morning);

  const breached = homeRig({ inventory: [], closed: true });
  cutOnce(breached, "dig");
  clock.after(20, () => { breached.runtime.snapshot = { ...breached.runtime.snapshot, hostiles: [{ name: "zombie", position: centre(INNER) }] }; });
  const out = await run(clock, breached, homeShelterFlow(breached.context, HOME));
  assert.equal(out.status, "failed");
  assert.match(said(out), /zombie.*my doorway is open now/u);
  bothOpen(breached);
});

test("cut past the resume bound: failed; a take-back dig cut goes again; a cut with the step aborted (a death) stops with nothing more", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const always = homeRig({ inventory: [], closed: true, outside: true, drops: "carried" });
  intercept(always, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? cut() : null));
  const bounded = await run(clock, always, homeShelterFlow(always.context, HOME));
  assert.equal(bounded.status, "failed");
  assert.match(said(bounded), /gave up after 4 resumes/u);
  assert.match(said(bounded), PLAIN);

  const back = homeRig();
  let digCuts = 1;
  intercept(back, (tool, input) => {
    if (tool !== "raw_action") return null;
    if (input.operation === "place" && Number(input.y) === LOWER.y) return refused("the upper place was refused");
    return input.operation === "dig" && digCuts-- > 0 ? cut() : null;
  });
  const taken = await run(clock, back, homeShelterFlow(back.context, HOME));
  assert.equal(taken.status, "failed");
  assert.match(said(taken), /the upper place was refused; my doorway is open/u);
  bothOpen(back);

  const dead = homeRig();
  intercept(dead, (tool, input) => {
    if (tool !== "raw_action" || input.operation !== "place" || Number(input.y) !== LOWER.y) return null;
    dead.controller.abort();
    return cut();
  });
  assert.equal((await run(clock, dead, homeShelterFlow(dead.context, HOME))).status, "stopped");
  assert.deepEqual(dead.digs(), [], "no take-back");
  assert.equal(dead.blockAt(LOWER), "cobblestone", "the first block stays for the next step");
});

test("shut in already with a zombie or a player: the doorway is dug open and the step fails naming it", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const mobbed = homeRig({ closed: true });
  mobbed.runtime.snapshot = { ...mobbed.runtime.snapshot, hostiles: [{ name: "zombie", position: centre(INNER) }] };
  const zombied = await run(clock, mobbed, homeShelterFlow(mobbed.context, HOME));
  assert.equal(zombied.status, "failed");
  assert.match(said(zombied), /zombie is in my small home; my doorway is open now/u);
  assert.deepEqual(mobbed.digs(), [UPPER_KEY, LOWER_KEY]);
  assert.deepEqual(mobbed.places(), []);

  const half = homeRig();
  half.runtime.world.set(LOWER_KEY, "oak_planks");
  half.runtime.snapshot = { ...half.runtime.snapshot, players: [{ username: "Ayla", position: centre(ROOM[0]!) }] };
  const joined = await run(clock, half, homeShelterFlow(half.context, HOME));
  assert.match(said(joined), /Ayla is in my small home; my doorway is open now/u);
  assert.deepEqual(half.digs(), [LOWER_KEY]);
});

test("her body over the doorway line (an off-centre arrival): she steps to the back of the room before she places", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const close = { x: 0.5, y: 64, z: 1.15 };
  const inside = homeRig();
  inside.runtime.snapshot = { ...inside.runtime.snapshot, position: close };
  inside.dayAt(20);
  const shut = await run(clock, inside, homeShelterFlow(inside.context, HOME));
  assert.equal(shut.status, "done", said(shut));
  assert.deepEqual(inside.places(), [LOWER_KEY, UPPER_KEY]);

  const arrived = homeRig({ inventory: [], closed: true, outside: true, drops: "carried" });
  const walk = arrived.runtime.succeedEffects.navigate!;
  arrived.runtime.succeedEffects.navigate = (input) => {
    walk(input);
    if (cellKey({ x: Number(input.x), y: Number(input.y), z: Number(input.z) }) === cellKey(INNER)) arrived.runtime.snapshot = { ...arrived.runtime.snapshot, position: close };
  };
  arrived.dayAt(200);
  const done = await run(clock, arrived, homeShelterFlow(arrived.context, HOME));
  assert.equal(done.status, "done", said(done));
  assert.deepEqual(arrived.places(), [LOWER_KEY, UPPER_KEY]);
});

test("a reflex holding the body on a place: the place is retried until the body is free; at day a held dig fails naming the cell", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const busyPlace = homeRig();
  let busy = 1;
  intercept(busyPlace, (tool, input) => (tool === "raw_action" && input.operation === "place" && busy-- > 0 ? holding() : null));
  busyPlace.dayAt(200);
  assert.equal((await run(clock, busyPlace, homeShelterFlow(busyPlace.context, HOME))).status, "done");
  assert.deepEqual(busyPlace.places(), [LOWER_KEY, UPPER_KEY], "the held place went on once the body was free");
  assert.deepEqual(busyPlace.digs(), [UPPER_KEY, LOWER_KEY]);

  const busyDig = homeRig({ inventory: [], closed: true });
  intercept(busyDig, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? holding() : null));
  busyDig.dayAt(40);
  const held = await run(clock, busyDig, homeShelterFlow(busyDig.context, HOME));
  assert.equal(held.status, "failed");
  assert.ok((held.detail ?? "").startsWith(`the day came but I could not open my doorway at ${cellOf(UPPER)}: a reflex holds the body; it is still closed`), held.detail);
  assert.deepEqual(busyDig.digs(), [], "no dig went through while the reflex held the body");
});

test("the home step is refused with nothing sent: by day without minutes, with no home, and from another dimension", async () => {
  const day = { phase: "day", minutesUntilChange: 5, timeOfDay: 1_000 } as const;
  const night = { phase: "night", minutesUntilChange: 5, timeOfDay: 13_000 } as const;
  const refusals: ReadonlyArray<readonly [Partial<FakeRuntime["snapshot"]>, HomeRecord | null, readonly RegExp[]]> = [
    [{ clock: day }, RECORD, [/"home":true,"minutes":<1-15>/u]],
    [{ clock: day }, { ...RECORD, house: { ...HOUSE, hung: true } }, [/"home":true,"minutes":<1-15>/u]],
    [{}, null, [/no small home of mine to shut myself in/u, /\{"skill":"dig_shelter","minutes":<1-15>\}/u]],
    [{ clock: night, dimension: "minecraft:the_nether" }, RECORD, [/not in this dimension/u, PLAIN]],
  ];
  for (const [snapshot, home, words] of refusals) {
    const runtime = new FakeRuntime();
    runtime.snapshot = { ...runtime.snapshot, ...snapshot };
    // A home recorded hung whose door stands: the stay needs its minutes by day too.
    if (home?.house.hung === true) for (const key of ["0,64,0", "0,65,0"]) runtime.world.set(key, "oak_door");
    const result = await digShelter(contextFor(runtime, { home: () => home }), HOME_STEP);
    assert.equal(result.status, "failed");
    for (const word of words) assert.match(said(result), word);
    assert.deepEqual(runtime.submitted, []);
  }
});

test("the home's template is looked up in the step's templates, as the other house steps do", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const house: NonNullable<KnownPlace["house"]> = { ...HOUSE, template: "a-starter-of-the-test" };
  const record: HomeRecord = { ...RECORD, house };
  const templates = new Map([...TEMPLATES, ["a-starter-of-the-test", { ...templateFor("small-home-europe", TEMPLATES)!, id: "a-starter-of-the-test" }]]);
  const r = homeRig();
  // Asked to end at once: the doorway is shut, then opened again.
  const context = contextFor(r.runtime, { home: () => record, templates, shelterExitRequested: () => true, body: r.context.body });
  const result = await run(clock, r, digShelter(context, HOME_STEP), 120_000, 1_000);
  assert.equal(result.status, "done", result.status === "stopped" ? "" : result.detail);
  assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
});

test("each doorway drop is told right after its own dig, a cut on that dig included; a block dug by hand for want of the tool gives none", async () => {
  const answered = { status: "succeeded", error: null, code: null, preempted: false } as const;
  const cases = [
    { name: "both dug", equip: true, cutOnDig: 0, told: ["cobblestone after 1 digs", "cobblestone after 2 digs"] },
    { name: "cut as the first dig answers", equip: true, cutOnDig: 1, told: ["cobblestone after 1 digs"] },
    { name: "the pickaxe refused to the hand", equip: false, cutOnDig: 0, told: [] },
  ];
  for (const { name, equip, cutOnDig, told } of cases) {
    const r = homeRig({ closed: true, inventory: [{ name: "wooden_pickaxe", count: 1 }] });
    for (const key of [LOWER_KEY, UPPER_KEY]) r.runtime.world.set(key, "cobblestone");
    const stop = new AbortController();
    const heard: string[] = [];
    let digs = 0;
    await openDoorway({ runtime: r.runtime, signal: stop.signal, dugBack: (items) => heard.push(...items.map(({ item }) => `${item} after ${digs} digs`)) }, async (tool, input) => {
      if (tool === "equip") return equip ? answered : refused("cannot hold it");
      r.runtime.succeedEffects.raw_action!(input);
      digs += 1;
      if (digs === cutOnDig) stop.abort();
      return answered;
    }, homeLayout(HOME)!);
    assert.deepEqual(heard, told, name);
  }
});

test("the shut-in step tells what its dug doorway gives back, so no trade counts it as paid", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig({ inventory: [{ name: "cobblestone", count: 2 }, { name: "wooden_pickaxe", count: 1 }] });
  const back: string[] = [];
  const context = contextFor(r.runtime, { home: () => RECORD, shelterExitRequested: () => true, body: r.context.body, dugBack: (items) => back.push(...items.map(({ item, count }) => `${count} ${item}`)) });
  await run(clock, r, digShelter(context, HOME_STEP), 120_000, 1_000);
  assert.deepEqual(back, ["1 cobblestone", "1 cobblestone"]);
});

const HUNG_HOME = { ...HOME, house: { ...HOUSE, hung: true } };
const DIG_IN = 'dig in with {"skill":"dig_shelter"} instead';
const openWords = (dig: string) => `my door at 0 64 0 stands open and I have no step that shuts a door; ${dig}`;
/** A door in the doorway, shut unless `open` says otherwise; null: its state is not told. */
function hang(r: HomeRig, open: boolean | null = false): void {
  for (const key of [LOWER_KEY, UPPER_KEY]) {
    r.runtime.world.set(key, "oak_door");
    if (open === null) r.runtime.openCells.delete(key);
    else r.runtime.openCells.set(key, open);
  }
}
const unhang = (r: HomeRig) => { for (const key of [LOWER_KEY, UPPER_KEY]) { r.runtime.world.set(key, "air"); r.runtime.openCells.delete(key); } };
/** Her feet inside a hung home whose door is shut. */
function hungRig(): HomeRig {
  const r = homeRig();
  hang(r);
  return r;
}

test("a door open or of unknown state, on the way in or during the wait: failed naming the dig, the door left alone", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  for (const [name, open, after] of [["open at entry", true, 0], ["state unknown", null, 0], ["opened in the wait", true, 20]] as const) {
    const r = hungRig();
    if (after === 0) hang(r, open);
    else clock.after(after, () => hang(r, open));
    const result = await run(clock, r, homeShelterFlow(r.context, HUNG_HOME));
    assert.equal(result.status, "failed", name);
    assert.equal(said(result), `${openWords(DIG_IN)}; resumes: 0`, name);
    assert.deepEqual([r.places(), r.digs()], [[], []], name);
  }
});

test("an occupant or an open wall, before the walk in or during the wait: failed naming it, nothing dug or placed", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const zombied = (r: HomeRig) => { r.runtime.snapshot = { ...r.runtime.snapshot, hostiles: [{ name: "zombie", position: centre(INNER) }] }; };
  const breached = (r: HomeRig) => { r.runtime.world.set("-1,64,0", "air"); };
  const breach = 'the wall at -1 64 0 is open; dig in with {"skill":"dig_shelter"} for tonight; {"skill":"build","template":"small-home-europe","own":true,"x":0,"y":64,"z":0} fills the wall';
  for (const [name, trouble, detail, walkedFirst] of [["zombie", zombied, `hostile zombie is in my small home; ${DIG_IN}`, false], ["wall", breached, breach, true]] as const) {
    for (const after of [0, 20]) {
      const r = hungRig();
      if (after === 0) trouble(r);
      else clock.after(after, () => trouble(r));
      const result = await run(clock, r, homeShelterFlow(r.context, HUNG_HOME));
      assert.equal(said(result), `${detail}; resumes: 0`, `${name} at ${after}`);
      assert.deepEqual([r.places(), r.digs(), r.walks().length], [[], [], after > 0 || walkedFirst ? 1 : 0], `${name} at ${after}`);
    }
  }
});

test("a walk in the runtime refuses fails naming the dig; one the body is taken from stops the step", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  for (const answer of [refused("no path"), cut()]) {
    const r = hungRig();
    intercept(r, (tool) => (tool === "navigate" ? answer : null));
    const result = await run(clock, r, homeShelterFlow(r.context, HUNG_HOME));
    assert.equal(result.status, answer.status === "failed" ? "failed" : "stopped");
    if (result.status === "failed") assert.equal(result.detail, `could not walk into my small home: no path; ${DIG_IN}; resumes: 0`);
  }
});

test("moved out during the wait: she walks back in; past the resume bound it fails", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const once = hungRig();
  clock.after(20, () => once.moveOutside());
  once.dayAt(100);
  const back = await run(clock, once, homeShelterFlow(once.context, HUNG_HOME));
  assert.equal(said(back), "the day came; I stayed behind my shut door; resumes: 1 (moved out)");
  assert.deepEqual(once.walks(), [cellKey(INNER), cellKey(INNER)]);

  const always = hungRig();
  const stop = clock.every(() => always.moveOutside(), 3);
  const bounded = await run(clock, always, homeShelterFlow(always.context, HUNG_HOME));
  stop();
  assert.equal(bounded.status, "failed");
  assert.match(said(bounded), /moved out; gave up after 4 resumes; .*dig in with \{"skill":"dig_shelter"\} instead/u);
});

test("the end of a stay says the door is shut only after a read that says so", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const ended = "the time in my small home ended";
  const byDay = 'dig in with {"skill":"dig_shelter","minutes":<1-15>} instead';
  const asked = "; the shelter was ended early for another decision";
  // The asked words come only on a done exit: the door-opened one is a failure, which says its own step instead.
  for (const [name, atEnd, detail, gone, words] of [
    ["inside", () => {}, `${ended}; I am inside behind my shut door`, 0, asked],
    ["out", (r: HomeRig) => r.moveOutside(), `${ended} while I was out: my small home is left as it is`, 0, asked],
    ["the door opened", (r: HomeRig) => hang(r, true), openWords(byDay), 0, ""],
    ["the door gone", unhang, `${ended} and my doorway is open`, 1, asked],
  ] as const) {
    const r = hungRig();
    let doorsGone = 0;
    const finish = () => { atEnd(r); return true; };
    const flow = homeShelterFlow({ ...r.context, dayCame: async () => true }, HUNG_HOME, { minutes: 5, onDoorGone: () => { doorsGone += 1; } }, finish);
    assert.equal(said(await run(clock, r, flow)), `${detail}; resumes: 0${words}`, name);
    assert.equal(doorsGone, gone, name);
  }
});

for (const tps of [20, 10]) {
  test(`a hung home with a bed at ${tps} ticks a second: one sleep, then behind the door until day`, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    const r = hungRig();
    r.bedInRoom();
    const night = serverNight(clock, r, { tps, from: 13_000 });
    const started = clock.now();
    const result = await run(clock, r, homeShelterFlow(night.context, HUNG_HOME), 3_600_000, 1_000);
    night.stop();
    assert.equal(said(result), "the day came; I stayed behind my shut door; I slept till morning in my bed; resumes: 0");
    assert.equal(r.sleeps(), 1);
    assert.ok(clock.now() - started >= ((23_459 - 13_000) / tps) * 1_000, "the night lasts its ticks at this rate");
    assert.deepEqual([r.places(), r.digs()], [[], []]);
  });
}

// The roof cell over the door (plan 2027-01-01-small-home-door-roof Task 1): the room is closed without it, so a small home
// built before it, that cell empty, is shut in and stayed in as one with the cell filled.
const OVER_DOOR_KEY = "0,66,0";
for (const filled of [false, true]) {
  const which = filled ? "with the cell over its door filled" : "built before the cell over its door";
  test(`a home ${which}: a doorless night shuts the doorway and ends done; that cell is no wall of the layout`, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    const r = homeRig();
    if (filled) r.runtime.world.set(OVER_DOOR_KEY, "oak_planks");
    const home = HOME;
    assert.equal(homeLayout(home)!.walls.some((cell) => cellKey(cell) === OVER_DOOR_KEY), false);
    r.dayAt(20);
    const result = await run(clock, r, homeShelterFlow(r.context, home));
    assert.equal(result.status, "done", said(result));
    assert.deepEqual(r.places(), [LOWER_KEY, UPPER_KEY]);
    assert.deepEqual(r.digs(), [UPPER_KEY, LOWER_KEY]);
  });

  test(`a hung home ${which}: the stay behind its door ends with the day, nothing dug or placed`, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    const r = hungRig();
    if (filled) r.runtime.world.set(OVER_DOOR_KEY, "oak_planks");
    r.dayAt(20);
    const result = await run(clock, r, homeShelterFlow(r.context, HUNG_HOME));
    assert.equal(said(result), "the day came; I stayed behind my shut door; resumes: 0");
    assert.deepEqual([r.places(), r.digs()], [[], []]);
  });
}

test("a cancel while she waits on a stopped server: stopped, and nothing is sent after it", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = hungRig();
  const night = serverNight(clock, r, { tps: 20, from: 14_000 });
  const flow = homeShelterFlow(night.context, HUNG_HOME);
  night.stop();
  clock.after(20 * 60_000, () => r.controller.abort());
  assert.equal((await run(clock, r, flow, 3_600_000, 1_000)).status, "stopped");
  const sent = r.runtime.submitted.length;
  await clock.advance(60_000);
  assert.equal(r.runtime.submitted.length, sent);
  assert.equal(clock.pendingGlobalTimers(), 0);
});
