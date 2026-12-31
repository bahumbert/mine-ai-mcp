// Never shut in (spec 2026-12-24-small-homes D2a "Getting out", plan 2026-12-24-small-homes-w2 Task 2f): which step opens
// the closed doorway of her own small home first, and from every state the shut-in can leave behind.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "../actions.ts";
import type { KnownPlace } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import type { FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { BED_CELL,centre, cellKey, cut, DOOR, HOUSE, homeRig, INNER, intercept, LOWER, LOWER_KEY, mocked, OUTER, RECORD, refused, run, said, UPPER, UPPER_KEY, WALLS, type HomeRig, type RigOptions } from "./home-shelter-fixtures.test.ts";

const PLACE: KnownPlace = { name: RECORD.name, detail: "door 0 64 0 facing north", own: true, house: { ...HOUSE, dimension: RECORD.dimension } };
const OPENED = /; I opened my small home's doorway first$/u;
const BOTH = [UPPER_KEY, LOWER_KEY];
const DAY = { phase: "day", minutesUntilChange: 5, timeOfDay: 1_000 } as const;
const HOME_STEP = { skill: "dig_shelter", home: true } as const;
/** A walk away from the home, twenty blocks east. */
const AWAY: Step = { skill: "go_to", x: 20, y: 64, z: 0 };
const EXPLORE = stepSchema.parse({ skill: "explore", toward: "north", chunks: 1 });
/** Cells in front of the door, out of a dig's reach: within 16 blocks, and beyond. */
const NEAR: Position = { x: 0, y: 64, z: -10 };
const FAR: Position = { x: 0, y: 64, z: -40 };

/** A new step's context over the rig's world, as after a restart: nothing kept but the records. */
function skills(r: HomeRig, extra: Partial<SkillContext> = {}): SkillContext {
  return contextFor(r.runtime, { body: r.context.body, ownHouses: () => [PLACE], home: () => RECORD, ...extra });
}

/** A rig whose doorway is shut, standing at `at`. */
function shut(at: Position = INNER, options: RigOptions = {}) {
  const r = homeRig({ closed: true, ...options });
  r.moveTo(at);
  return r;
}

const doStep = (clock: FakeClock,r: HomeRig, step: Step, context = skills(r)) => run(clock, r, runStep(step, context), 3_600_000, 1_000);

function wallsStand(r: HomeRig): void {
  for (const wall of WALLS) assert.notEqual(r.blockAt(wall), "air", `the ${wall.role} at ${cellKey(wall)} stands`);
}

test("cancelled between the two places, then a walk away: the lower block is dug and no wall", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  const controller = new AbortController();
  const place = r.runtime.succeedEffects.raw_action!;
  r.runtime.succeedEffects.raw_action = (input) => { place(input); if (input.operation === "place") controller.abort(); };
  assert.equal((await doStep(clock, r, HOME_STEP, skills(r, { signal: controller.signal }))).status, "stopped");
  assert.notEqual(r.blockAt(LOWER), "air", "one block is in place");

  r.runtime.succeedEffects.raw_action = place;
  const walked = await doStep(clock, r, AWAY);
  assert.deepEqual(r.digs(), [LOWER_KEY]);
  assert.match(said(walked), OPENED);
  wallsStand(r);
});

test("cancelled between the two digs at day, then a walk away: the lower block is dug too", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = shut(INNER, { clock: { phase: "night", minutesUntilChange: 5, timeOfDay: 13_000 } });
  const controller = new AbortController();
  const dig = r.runtime.succeedEffects.raw_action!;
  r.runtime.succeedEffects.raw_action = (input) => { dig(input); if (input.operation === "dig") controller.abort(); };
  // Asked to end at once: the two digs of the exit, cancelled after the first.
  assert.equal((await doStep(clock, r, HOME_STEP, skills(r, { signal: controller.signal, shelterExitRequested: () => true }))).status, "stopped");
  assert.deepEqual(r.digs(), [UPPER_KEY]);

  r.runtime.succeedEffects.raw_action = dig;
  await doStep(clock, r, AWAY);
  assert.deepEqual(r.digs(), [UPPER_KEY, LOWER_KEY]);
  wallsStand(r);
});

/** Each way the shut-in ends with a cell of the doorway closed, produced by the step itself. */
const ENDS: ReadonlyArray<readonly [string, (r: HomeRig) => void]> = [
  ["a place refused and its take-back refused", (r) => intercept(r, (tool, input) => {
    if (tool !== "raw_action") return null;
    if (input.operation === "place" && Number(input.y) === LOWER.y) return refused("the upper place was refused");
    return input.operation === "dig" ? refused("the dig was refused") : null;
  })],
  ["the day's dig refused", (r) => {
    r.runtime.snapshot = { ...r.runtime.snapshot, clock: DAY };
    intercept(r, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? refused("the server refused the dig") : null));
  }],
  ["a wall open and the doorway dig refused", (r) => {
    // The wall opens once the doorway is shut: an open one before the first block stops the step with nothing placed.
    const place = r.runtime.succeedEffects.raw_action!;
    r.runtime.succeedEffects.raw_action = (input) => {
      place(input);
      if (input.operation === "place" && r.places().length === 2) r.runtime.world.set(cellKey(WALLS.find((cell) => cell.role === "wall")!), "air");
    };
    intercept(r, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? refused("the server refused the dig") : null));
  }],
];

for (const [name, setUp] of ENDS) {
  test(`left closed by ${name}: the next walking step opens the doorway`, async () => {
    const { clock, installed } = mocked(); using _installed = installed;
    const r = homeRig();
    const act = r.context.body.act;
    setUp(r);
    // `minutes` of 0 by day cannot be sent: a day case ends at once on the day's exit.
    const day = r.runtime.snapshot.clock?.phase === "day";
    const ended = await run(clock, r, runStep(day ? { ...HOME_STEP, minutes: 1 } : HOME_STEP, skills(r)), 3_600_000, 1_000);
    assert.notEqual(ended.status, "done", said(ended));
    assert.notEqual(r.blockAt(LOWER), "air", "the lower doorway cell is left closed");
    r.context.body.act = act;

    const walked = await doStep(clock, r, AWAY);
    assert.equal(r.blockAt(LOWER), "air");
    assert.equal(r.blockAt(UPPER), "air");
    assert.match(said(walked), OPENED);
  });
}

test("both blocks in place after a restart: a walking step digs upper first, then walks", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = shut();
  const walked = await doStep(clock, r, AWAY);
  assert.deepEqual(r.digs(), BOTH);
  assert.deepEqual(r.runtime.submitted.map((call) => call.tool).slice(0, 3), ["raw_action", "raw_action", "navigate"]);
  assert.match(said(walked), OPENED);
});

test("outside by day within 16 blocks any walking step opens first, walking to the front cell; farther only a step that uses the home", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const near = shut(NEAR, { clock: DAY });
  await doStep(clock, near, EXPLORE);
  assert.deepEqual(near.digs().slice(0, 2), BOTH, "day, 10 blocks: explore opens");
  assert.equal(near.walks()[0], cellKey(OUTER), "out of reach: to the front cell first");

  const far = shut(FAR, { clock: DAY });
  await doStep(clock, far, EXPLORE);
  assert.deepEqual(far.digs(), [], "day, 40 blocks: explore does not");
  far.moveTo(FAR);
  await doStep(clock, far, { skill: "go_to", x: DOOR.x, z: DOOR.z });
  assert.deepEqual(far.digs().slice(0, 2), BOTH, "go_to its door does");

  const beside = shut(OUTER, { clock: DAY });
  await doStep(clock, beside, AWAY);
  assert.deepEqual(beside.walks(), ["20,64,0"], "in reach: no walk to the doorway");
  assert.deepEqual(beside.digs(), BOTH);
});

test("the guard's bounds: 16 blocks from the door by day, and no walk to a doorway within 4 of her eyes", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const standing = (z: number, x = 0) => {
    const r = shut(INNER, { clock: DAY });
    r.runtime.snapshot = { ...r.runtime.snapshot, position: { x, y: 64, z } };
    return r;
  };
  const at16 = standing(-16);
  await doStep(clock, at16, EXPLORE);
  assert.deepEqual(at16.digs().slice(0, 2), BOTH);
  const past16 = standing(-16.1);
  await doStep(clock, past16, EXPLORE);
  assert.deepEqual(past16.digs(), []);

  const inReach = standing(-3.3, 0.5);
  await doStep(clock, inReach, AWAY);
  assert.deepEqual(inReach.walks(), ["20,64,0"]);
  const outOfReach = standing(-3.4, 0.5);
  await doStep(clock, outOfReach, AWAY);
  assert.deepEqual(outOfReach.walks(), [cellKey(OUTER), "20,64,0"]);
});

test("outside at night, building or improving that home opens it; building another house, or this one from too far to go on with it, does not", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const beside: Position = { x: 0, y: 64, z: -6 };
  const own = { skill: "build", template: "small-home-europe", own: true };
  const uses: ReadonlyArray<readonly [Record<string, unknown>, Position, boolean]> = [
    [own, beside, true],
    [own, NEAR, false],
    [{ skill: "improve_house" }, NEAR, true],
    [{ skill: "build", template: "medieval-small", own: true }, beside, false],
  ];
  for (const [step, at, opens] of uses) {
    const r = shut(at);
    await doStep(clock, r, stepSchema.parse(step));
    assert.equal(r.digs().includes(LOWER_KEY), opens, `${JSON.stringify(step)} at z ${at.z}`);
  }
});

test("outside at night, a build that will not finish this home does not open it: one beside someone, or with a move pending and no x y z", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const beside: Position = { x: 0, y: 64, z: -6 };
  const own = { skill: "build", template: "small-home-europe", own: true };
  const moving = { pendingMove: () => ({ partner: "Bruno", door: { x: 100, y: 64, z: 100 }, partnerOnline: true, dimension: "overworld" }), moveDone: () => {} };
  const away = { ...moving, pendingMove: () => ({ ...moving.pendingMove(), partnerOnline: false }) };
  const uses: ReadonlyArray<readonly [Record<string, unknown>, Partial<SkillContext>, boolean]> = [
    [{ ...own, beside: "Bruno's home" }, {}, false],
    [{ ...own, side: "west" }, {}, false],
    // Refused at its start (a small home is no house for the village), so nothing of this home is finished.
    [{ ...own, own: undefined, as: "free" }, {}, false],
    [own, { villageMove: moving }, false],
    [{ ...own, x: DOOR.x, y: DOOR.y, z: DOOR.z }, { villageMove: moving }, true],
    [own, { villageMove: away }, true],
  ];
  for (const [step, extra, opens] of uses) {
    const r = shut(beside);
    await doStep(clock, r, stepSchema.parse(step), skills(r, extra));
    assert.equal(r.digs().includes(LOWER_KEY), opens, `${JSON.stringify(step)}, move ${extra.villageMove === undefined ? "none" : extra.villageMove.pendingMove()?.partnerOnline}`);
  }
});

test("the home shelter step itself is not opened for: its own run finds the doorway shut and waits", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = shut();
  const controller = new AbortController();
  clock.after(1_000, () => controller.abort());
  assert.equal((await doStep(clock, r, HOME_STEP, skills(r, { signal: controller.signal }))).status, "stopped");
  assert.deepEqual(r.digs(), []);
});

test("outside at night only a step that uses the home opens: store_items at the home, go_to it, not another walk", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const exploring = shut(NEAR);
  await doStep(clock, exploring, EXPLORE);
  assert.deepEqual(exploring.digs(), []);

  const storing = shut(NEAR);
  await doStep(clock, storing, stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone", count: 1 }] }));
  assert.deepEqual(storing.digs().slice(0, 2), BOTH);

  // A store into the village's shared warehouse walks there: it uses nothing of the home.
  const sharing = shut(NEAR);
  await doStep(clock, sharing, stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone", count: 1 }], to: "warehouse" }));
  assert.deepEqual(sharing.digs(), []);

  // Another house is the home: storing goes there, not here.
  const elsewhere = shut(NEAR);
  const away = { ...RECORD, door: { x: 100, y: 64, z: 100 } };
  await doStep(clock, elsewhere, stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone", count: 1 }] }), skills(elsewhere, { home: () => away }));
  assert.deepEqual(elsewhere.digs(), []);

  const plain = shut(NEAR);
  await doStep(clock, plain, AWAY);
  assert.deepEqual(plain.digs(), []);
});

test("a step that cannot walk never opens it, inside or out", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const stays = [
    { skill: "eat", food: "bread" }, { skill: "equip", best: true }, { skill: "wait", seconds: 5, for: "Tom" }, { skill: "combat_stance", stance: "guard" },
    { skill: "list_houses", family: "europe" }, { skill: "set_home" }, { skill: "release_area", area: 1 }, { skill: "abandon_house" }, { skill: "call_off_fight", player: "Tom" },
    // The two that only whisper.
    { skill: "ask_chest", owner: "Tom", op: "take", items: [{ item: "bread", count: 1 }], say: "may I take a bread?" },
    { skill: "ask_help", items: [{ item: "bread", count: 1 }], say: "who has bread for me?" },
  ].map((step) => stepSchema.parse(step));
  for (const step of stays) {
    for (const r of [shut(), shut(OUTER, { clock: DAY })]) {
      await doStep(clock, r, step);
      assert.deepEqual(r.digs(), [], step.skill);
    }
  }
});

test("the village's steps that walk open it from inside: move_things, claim_house, wall", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const village = [
    { skill: "move_things" }, { skill: "claim_house", x: 40, y: 64, z: 40 }, { skill: "wall", stretch: "w1", block: "cobblestone" },
  ].map((step) => stepSchema.parse(step));
  for (const step of village) {
    const r = shut();
    await doStep(clock, r, step);
    assert.deepEqual(r.digs().slice(0, 2), BOTH, step.skill);
  }
});

test("sleep opens from inside only with no bed there or carried; from outside, when its bed is inside", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const inBed = shut();
  inBed.bedInRoom();
  await doStep(clock, inBed, { skill: "sleep" });
  assert.deepEqual(inBed.digs(), [], "inside, a bed in the room");

  const carried = shut(INNER, { inventory: [{ name: "white_bed", count: 1, families: ["bed"] }] });
  await doStep(clock, carried, { skill: "sleep" });
  assert.deepEqual(carried.digs(), [], "inside, a bed carried");

  const bedless = shut();
  await doStep(clock, bedless, { skill: "sleep" });
  assert.deepEqual(bedless.digs(), BOTH, "inside with no bed: the sleep walks out to one");

  const outside = shut(NEAR);
  outside.bedInRoom();
  await doStep(clock, outside, { skill: "sleep" });
  assert.deepEqual(outside.digs().slice(0, 2), BOTH, "outside at night, its bed inside");
  assert.equal(outside.blockAt(BED_CELL), "red_bed");

  const noBed = shut(NEAR);
  await doStep(clock, noBed, { skill: "sleep" });
  assert.deepEqual(noBed.digs(), [], "outside at night, no bed there");
});

test("sleep at home opens a doorway shut with blocks from outside, at night close by and by day from 40 blocks", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const step = stepSchema.parse({ skill: "sleep", home: true });
  for (const r of [shut(NEAR), shut(FAR, { clock: DAY })]) {
    await doStep(clock, r, step);
    assert.deepEqual(r.digs().slice(0, 2), BOTH);
  }
  // A plain sleep there, with no bed in the room, is no use of the home.
  const plain = shut(FAR, { clock: DAY });
  await doStep(clock, plain, { skill: "sleep" });
  assert.deepEqual(plain.digs(), []);
});

test("from inside another shut small home with a bed carried, a sleep at home walks away: it opens the doorway first", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const bed = [{ name: "white_bed", count: 1, families: ["bed"] }];
  // Her home is another house, 40 blocks east; the shut room is her old small home, with no door.
  const elsewhere = { ...RECORD, door: { x: 40, y: 64, z: 0 } };
  const r = shut(INNER, { inventory: bed });
  await doStep(clock, r, { skill: "sleep", home: true }, skills(r, { home: () => elsewhere }));
  assert.deepEqual(r.digs().slice(0, 2), BOTH, "sleep: the doorway is opened before the walk");
});

test("from inside her own shut small home with a bed carried, a sleep at home keeps its bed and opens nothing", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = shut(INNER, { inventory: [{ name: "white_bed", count: 1, families: ["bed"] }] });
  await doStep(clock, r, { skill: "sleep", home: true });
  assert.deepEqual(r.digs(), [], "her own home: the bed carried stays for the sleep");
});

test("a plain dig_shelter from inside digs the doorway first", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = shut();
  const controller = new AbortController();
  const dig = r.runtime.succeedEffects.raw_action!;
  r.runtime.succeedEffects.raw_action = (input) => { dig(input); if (r.digs().length === 2) controller.abort(); };
  await doStep(clock, r, { skill: "dig_shelter" }, skills(r, { signal: controller.signal }));
  assert.deepEqual(r.digs().slice(0, 2), BOTH);
});

test("building its small home with a door carried: the doorway is opened, then the door hung", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = shut(INNER, { inventory: [{ name: "oak_door", count: 1 }, { name: "cobblestone", count: 4 }] });
  r.runtime.placesBuiltBlocks();
  r.runtime.blockKindOverrides = { ...r.runtime.blockKindOverrides, oak_door: { fullCube: false } };
  r.runtime.blockTags = { oak_door: ["doors", "mob_interactable_doors"], oak_planks: ["planks"] };
  const result = await doStep(clock, r, stepSchema.parse({ skill: "build", template: "small-home-europe", own: true }));
  assert.equal(result.status, "done", said(result));
  assert.match(said(result), /^your small home at .*; I opened my small home's doorway first$/u);
  assert.equal(r.blockAt(LOWER), "oak_door");
});

test("another dimension, a door standing (the home written hung), a hung house or an unloaded doorway: nothing is dug", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const nether = shut();
  nether.runtime.snapshot = { ...nether.runtime.snapshot, dimension: "minecraft:the_nether" };
  await doStep(clock, nether, AWAY);
  assert.deepEqual(nether.digs(), []);

  const door = shut();
  door.runtime.blockKindOverrides = { ...door.runtime.blockKindOverrides, oak_door: { fullCube: false } };
  for (const cell of [LOWER, UPPER]) door.runtime.world.set(cellKey(cell), "oak_door");
  const written: (boolean | undefined)[] = [];
  await doStep(clock, door, AWAY, skills(door, { setHome: (home) => { written.push(home.house.hung); } }));
  assert.deepEqual(door.digs(), []);
  assert.deepEqual(written, [true], "a door found there is written: the home is hung");

  const hung = shut();
  await doStep(clock, hung, AWAY, skills(hung, { ownHouses: () => [{ ...PLACE, house: { ...PLACE.house!, hung: true } }] }));
  assert.deepEqual(hung.digs(), []);

  const unloaded = shut(NEAR, { clock: DAY });
  for (const cell of [LOWER, UPPER]) unloaded.runtime.unloadedCells.add(cellKey(cell));
  await doStep(clock, unloaded, AWAY);
  assert.deepEqual(unloaded.digs(), []);
});

test("a refused dig or walk to the doorway leaves the step to run; a cancel or a death in the dig ends it", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const stubborn = shut();
  intercept(stubborn, (tool, input) => (tool === "raw_action" && input.operation === "dig" ? refused("the server refused the dig") : null));
  const walked = await doStep(clock, stubborn, AWAY);
  assert.deepEqual(stubborn.walks(), ["20,64,0"]);
  assert.doesNotMatch(said(walked), /I opened/u);

  const unreached = shut(NEAR, { clock: DAY });
  intercept(unreached, (tool, input) => (tool === "navigate" && Number(input.z) === OUTER.z ? refused("no path") : null));
  await doStep(clock, unreached, AWAY);
  assert.deepEqual(unreached.digs(), []);
  assert.deepEqual(unreached.walks(), ["20,64,0"]);

  for (const [at, tool] of [[INNER, "raw_action"], [NEAR, "navigate"]] as const) {
    const died = shut(at, { clock: DAY });
    intercept(died, (name) => (name === tool ? cut() : null));
    assert.equal((await doStep(clock, died, AWAY)).status, "stopped", `taken on the ${tool}`);
    assert.deepEqual(died.runtime.submitted, [], "the step itself did not run");
  }
});

test("a fight stopped while the doorway is dug says it landed no hit: no first strike is counted for it", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = shut();
  intercept(r, (tool) => (tool === "raw_action" ? cut() : null));
  assert.deepEqual(await doStep(clock, r, stepSchema.parse({ skill: "fight_player", player: "Bob" })), { status: "stopped", hitsLanded: 0 });
  assert.deepEqual(r.runtime.submitted, [], "the fight did not run");
});

test("standing in the doorway with the upper cell closed: the step opens it", async () => {
  const { clock, installed } = mocked(); using _installed = installed;
  const r = homeRig();
  r.runtime.world.set(cellKey(UPPER), "cobblestone");
  r.runtime.snapshot = { ...r.runtime.snapshot, position: centre(LOWER) };
  await doStep(clock, r, AWAY);
  assert.deepEqual(r.digs(), [UPPER_KEY]);
});
