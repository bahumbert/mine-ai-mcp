// The claim run: a claim_house step makes the free house behind a door the bot's home, and finishes a claim cut anywhere
// (collaboration S3 D6).
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { temporaryBotData } from "../../../src/test-support/bot-data.js";
import { placeSignOutcomes } from "../../../src/actions/place-sign/contract.ts";
import { stepSchema } from "../actions.ts";
import { houseBox } from "../building/house-site.ts";
import { planTemplate } from "../building/plan.ts";
import { classicTemplate } from "../building/templates.ts";
import { claimOn, runtimeOver, type Box } from "../chest-claims-testing.ts";
import { FREE_PLOT_LABEL } from "../land/plots.ts";
import type { HomeRecord } from "../mind.ts";
import type { Position, ProtectedArea, SignReading } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult, type UnfinishedHouse } from "../skills.ts";
import { contextFor } from "../skills/skill-fixtures.test.ts";
import type { LandCard } from "./card.ts";
import { readClaimFacts } from "./claim-facts.ts";
import { claimOffered } from "./offer.ts";
import { describeClaimNote, type FreeHouseNote } from "./places-note.ts";
import { agreed, cardOf, DIM, homeAt, plotRow, villager, World } from "./village-fixtures.test.ts";

const SELF = "Ayla";
const at = (x: number, z: number): Position => ({ x, y: 64, z });
/** The host's home; home plots are 21 wide, so a door 21 blocks south or east stands beside it. */
const HOST_DOOR = at(100, 0);
const FREE_DOOR = at(100, 21);
const SECOND_DOOR = at(121, 0);
/** A mover's old home, far from the host's land. */
const OLD_DOOR = at(0, 0);
const SIGN: Position = { x: FREE_DOOR.x + 1, y: 65, z: FREE_DOOR.z + 1 };
const TEMPLATE = classicTemplate("medieval", "small")!;
const HOUSE = houseBox(planTemplate(TEMPLATE, { door: FREE_DOOR, facing: "south" }).batches.flat());

function freeHouse(fields: Partial<FreeHouseNote> = {}): FreeHouseNote {
  return { builder: "Dirk", door: FREE_DOOR, facing: "south", ...HOUSE, template: TEMPLATE.id, size: "small", style: "medieval", materials: {}, dimension: DIM, ...fields };
}

const signAt = (front: readonly [string, string, string, string], fields: Partial<SignReading> = {}): SignReading =>
  ({ position: SIGN, block: "oak_sign", known: true, front: [...front], back: ["", "", "", ""], ...fields });
const FREE_SIGN = signAt(["", "free for a newcomer", "", ""]);

/** A village row of Dirk: the host's home, or the plot of a free house it built. */
const dirkRow = (regionId: number, door: Position, label = "home"): ProtectedArea => ({ ...plotRow(regionId, "home", door, "Dirk", { village: true }), label, landId: 51 });

interface Scene {
  /** Ayla agreed to move beside Dirk and has its old home; else it is a member with no house. */
  readonly mover?: boolean;
  /** Ayla's home, with an own row at its door. */
  readonly home?: HomeRecord;
  /** The house behind the door is a player's: no bot built it, none holds a row there and none told of it. */
  readonly player?: boolean;
}

/** Ayla on Dirk's village land with the free house Dirk built, its sign by the door, and the context its step runs in. */
async function scene({ mover = false, home, player = false }: Scene = {}) {
  const world = new World([SELF, "Dirk"]);
  const ownDoor = mover ? OLD_DOOR : home?.door;
  const ayla = villager(world, SELF, { rates: { Dirk: 70 }, ...(ownDoor !== undefined && { door: ownDoor }), ...(home !== undefined && { home }) });
  const dirk = villager(world, "Dirk", { door: HOST_DOOR, rates: { Ayla: 70 } });
  if (mover) await agreed(world, ayla, dirk, "me");
  const rows = [dirkRow(51, HOST_DOOR), ...(player ? [] : [dirkRow(52, FREE_DOOR, FREE_PLOT_LABEL)])];
  ayla.memory.areas.push(...rows);
  ayla.runtime.areas.push(...rows);
  const memory = Object.assign(ayla.memory, {
    building: { unfinished: null as UnfinishedHouse | null },
    villageClaim: null as FreeHouseNote | null,
    villageFree: { houses: player ? [] : [freeHouse()], ended: [] } as typeof ayla.memory.villageFree,
  });
  const runtime = ayla.runtime;
  runtime.walkOnNavigate = true;
  runtime.signs = [FREE_SIGN];
  runtime.blockTags = { ...runtime.blockTags, oak_sign: ["standing_signs"] };
  /** The server writes the lines on the sign. */
  const write = (input: Readonly<Record<string, unknown>>) => {
    const lines = input.lines as string[];
    runtime.signs = runtime.signs.map((sign) => sign.position.x === input.x && sign.position.z === input.z
      ? { ...sign, front: [lines[0] ?? "", lines[1] ?? "", lines[2] ?? "", lines[3] ?? ""] } : sign);
  };
  runtime.succeedEffects.place_sign = write;
  const logs: string[] = [];
  const run = (door: Position = FREE_DOOR, extra: Partial<SkillContext> = {}): Promise<SkillResult> =>
    runStep(stepSchema.parse({ skill: "claim_house", ...door }), contextFor(runtime, {
      self: SELF, areas: memory.areas, claims: memory.claims, building: memory.building, villageMove: ayla.controller,
      home: () => memory.home, setHome: (next) => { memory.home = next; }, remember: (place) => { memory.places.push(place); },
      signLines: async () => ["my house"], houseClaim: { memory, log: (line) => logs.push(line) }, ...extra,
    }));
  const offered = async () => claimOffered(await readClaimFacts({ memory, self: SELF, dimension: DIM, pendingMover: ayla.controller.pendingMove() !== null, query: (sql) => runtime.queryBotData(sql), world: runtime, log: () => undefined }));
  return { world, ayla, dirk, memory, runtime, run, write, offered, logs };
}

type ClaimScene = Awaited<ReturnType<typeof scene>>;

const detailOf = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);
/** The calls that change the world or the store, in order. */
const changes = (s: ClaimScene) => s.runtime.submitted.map((call) => call.tool).filter((tool) => tool === "place_sign" || tool === "protect_region" || tool === "unprotect_region");
const claimNotes = (s: ClaimScene) => s.ayla.notes.flatMap((note) => note.kind === "claim" ? [note.claim?.door ?? null] : []);
const rowsAt = (s: ClaimScene, door: Position) => s.runtime.areas.filter((area) => area.plot !== undefined && area.plot.centre.x === door.x && area.plot.centre.z === door.z).map((area) => [area.owner, area.label, area.village === true]);
const toldTo = (s: ClaimScene) => s.world.board.cardOf("Dirk", SELF);

function assertHome(s: ClaimScene, door: Position = FREE_DOOR): HomeRecord {
  const home = s.memory.home;
  assert.ok(home !== null, "it has a home");
  assert.deepEqual([home.door, home.moved, home.house.owner, home.house.claim?.placed], [door, true, SELF, true]);
  return home;
}

test("a member with no house claims the free house: the sign names it, the plot is its own, the house is its home, the builder is told", async () => {
  const s = await scene();
  const result = await s.run();
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /this house is your home now/u);
  assert.deepEqual(changes(s), ["place_sign", "unprotect_region", "protect_region", "protect_region"]);
  const write = s.runtime.submitted.find((call) => call.tool === "place_sign")!.input;
  assert.deepEqual([write.x, write.y, write.z, write.claim_free, write.lines], [SIGN.x, SIGN.y, SIGN.z, true, [SELF, "my house"]]);
  assert.deepEqual(rowsAt(s, FREE_DOOR), [[SELF, TEMPLATE.kind, false]]);
  const home = assertHome(s);
  assert.deepEqual([home.min, home.max, home.facing, home.dimension, home.house.template, home.house.claim?.position], [HOUSE.min, HOUSE.max, "south", s.runtime.snapshot.dimension, TEMPLATE.id, SIGN]);
  assert.deepEqual(claimNotes(s), [FREE_DOOR, null]);
  assert.equal(s.memory.villageClaim, null);
  assert.deepEqual(s.memory.villageFree, { houses: [], ended: [{ ended: FREE_DOOR, builder: "Dirk" }] });
  assert.deepEqual(s.ayla.built.map((event) => event.event), ["claimed"]);
  assert.deepEqual(toldTo(s)?.claimed, { door: FREE_DOOR });
  s.ayla.controller.tellMembers();
  assert.deepEqual(toldTo(s)?.claimed, { door: FREE_DOOR }, "a later card does not lose the word");
  // The next action: store_items uses the claimed house.
  s.runtime.snapshot = { ...s.runtime.snapshot, inventory: [{ name: "cobblestone", count: 8 }], chestItem: "chest" };
  s.runtime.containers = [{ x: home.door.x, y: 64, z: home.door.z - 1, blockName: "chest", slotCount: 27, usedSlots: 0 }];
  s.runtime.succeedEffects.use_container = () => s.runtime.addItem("cobblestone", -8);
  const stored = await runStep(stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone", count: 8 }] }), contextFor(s.runtime, { self: SELF, home: () => s.memory.home }));
  assert.equal(stored.status, "done", detailOf(stored));
});

test("a house only a player's blank-first sign offers is claimed: its name written, the home moved, the door offered no more", async () => {
  const s = await scene({ player: true });
  for (const up of [0, 1]) s.runtime.world.set(`${FREE_DOOR.x},${FREE_DOOR.y + up},${FREE_DOOR.z}`, "oak_door");
  s.runtime.freeSignRows = [[SIGN.x, SIGN.y, SIGN.z, JSON.stringify(FREE_SIGN.front)]];
  const result = await s.run();
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(s.runtime.submitted.find((call) => call.tool === "place_sign")!.input.lines, [SELF, "my house"]);
  assert.deepEqual(s.memory.home?.door, FREE_DOOR);
  assert.deepEqual(claimNotes(s), [FREE_DOOR, null]);
  assert.deepEqual(rowsAt(s, FREE_DOOR), [[SELF, "house", false]]);
  assert.deepEqual(await s.offered(), []);
});

test("a player's house another takes ends no free house in this bot's name", async () => {
  const s = await scene({ player: true });
  s.memory.villageClaim = { builder: SELF, door: FREE_DOOR, facing: "south", min: FREE_DOOR, max: FREE_DOOR, materials: {}, dimension: DIM };
  s.runtime.signs = [signAt(["Theo", "", "", ""])];
  assert.match(detailOf(await s.run()), /"Theo" has taken it/u);
  assert.equal(s.memory.villageClaim, null);
  assert.deepEqual(s.memory.villageFree.ended, []);
});

test("a write the sign's cell is protected against ends the claim, and the other free doors are offered again", async () => {
  const s = await scene();
  s.memory.villageFree = { houses: [freeHouse(), freeHouse({ door: SECOND_DOOR })], ended: [] };
  s.runtime.failNext.place_sign = { error: "Placement cell (101, 65, 22) is inside protected region #2 'Mia's pen' (owner Mia): build elsewhere or ask its owner." };
  const result = await s.run();
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /your name cannot be written on the sign.*choose other work.*Mia's pen/su);
  assert.doesNotMatch(detailOf(result), /send claim_house again/u);
  assert.equal(s.memory.villageClaim, null);
  assert.deepEqual(await s.offered(), [FREE_DOOR, SECOND_DOOR]);
});

test("a pending mover's claim ends its move, remembers its old house and notes it for move_things", async () => {
  const s = await scene({ mover: true });
  const result = await s.run();
  assert.equal(result.status, "done", detailOf(result));
  assertHome(s);
  assert.equal(s.ayla.controller.pendingMove(), null);
  assert.equal(s.ayla.events.at(-1)?.event, "moved");
  assert.deepEqual(s.ayla.controller.haulNote()?.oldDoor, OLD_DOOR);
  assert.ok(s.memory.places.some((place) => place.own === true && place.house?.door.x === OLD_DOOR.x && place.house.door.z === OLD_DOOR.z), "the old house stays a place of its own");
  const haul = await runStep(stepSchema.parse({ skill: "move_things" }), contextFor(s.runtime, { self: SELF, home: () => s.memory.home, villageMove: s.ayla.controller }));
  assert.doesNotMatch(detailOf(haul), /no old house/u);
});

/** What the next brain starts with: the notes saved, not what the run held in memory. */
function restart(s: ClaimScene): void {
  const claim = s.ayla.notes.filter((note) => note.kind === "claim").at(-1);
  s.memory.villageClaim = claim?.claim ?? null;
}

/** Each place a claim can be cut at, armed to stop the step there. */
const CUTS: Readonly<Record<string, (s: ClaimScene, stop: AbortController) => void>> = {
  walk: (s, stop) => { s.runtime.succeedEffects.navigate = () => stop.abort(); },
  sign: (s, stop) => { s.runtime.succeedEffects.place_sign = (input) => { s.write(input); stop.abort(); }; },
  release: (s, stop) => {
    const release = s.runtime.unprotectRegion.bind(s.runtime);
    s.runtime.unprotectRegion = async (regionId) => { const answer = await release(regionId); stop.abort(); return answer; };
  },
  plot: (s, stop) => {
    const protect = s.runtime.protectPlot.bind(s.runtime);
    s.runtime.protectPlot = async (request) => { const answer = await protect(request); stop.abort(); return answer; };
  },
};

for (const [cut, arm] of Object.entries(CUTS)) {
  test(`a claim cut after the ${cut} is offered again and finished, also after a restart`, async () => {
    for (const restarted of [false, true]) {
      const s = await scene();
      const stop = new AbortController();
      arm(s, stop);
      assert.deepEqual(await s.run(FREE_DOOR, { signal: stop.signal }), { status: "stopped" });
      assert.equal(s.memory.home, null);
      if (restarted) restart(s);
      s.runtime.succeedEffects = { place_sign: s.write };
      assert.deepEqual(await s.offered(), [FREE_DOOR]);
      const result = await s.run();
      assert.equal(result.status, "done", detailOf(result));
      assertHome(s);
      assert.deepEqual(rowsAt(s, FREE_DOOR), [[SELF, TEMPLATE.kind, false]]);
      assert.equal(s.runtime.signs[0]!.front[0], SELF);
      assert.equal(s.runtime.submitted.filter((call) => call.tool === "place_sign").length, 1, "a sign already written is not written again");
      assert.equal(s.memory.villageClaim, null);
    }
  });
}

test("a house lost or gone leaves a claim begun in another dimension noted", async () => {
  for (const signs of [[signAt(["Theo", "", "", ""])], []]) {
    const s = await scene();
    const nether = freeHouse({ door: SECOND_DOOR, dimension: "minecraft:the_nether" });
    s.memory.villageClaim = nether;
    s.runtime.signs = signs;
    assert.equal((await s.run()).status, "failed");
    assert.equal(s.memory.villageClaim, nether);
    assert.deepEqual(claimNotes(s), []);
  }
});

test("a house another has, found on the sign or at the write, ends the claim: it is no longer known free", async () => {
  const taken = [
    { arm: (s: ClaimScene) => { s.memory.villageClaim = freeHouse(); s.runtime.signs = [signAt(["Theo", "", "", ""])]; }, detail: `"Theo" has taken it: choose other work`, sent: [] },
    // The name lands on the sign while the bot chooses its words: the write is refused, and the sign says whose.
    { arm: (s: ClaimScene) => { s.runtime.failNext.place_sign = { error: placeSignOutcomes.claimTaken }; }, detail: `"Theo" has taken it: choose other work`, sent: ["place_sign"], meanwhile: [signAt(["Theo", "", "", ""])] },
  ];
  for (const { arm, detail, sent, meanwhile } of taken) {
    const s = await scene();
    arm(s);
    const words = async () => { s.runtime.signs = meanwhile ?? s.runtime.signs; return ["my house"]; };
    assert.deepEqual(await s.run(FREE_DOOR, { signLines: words }), { status: "failed", detail });
    assert.deepEqual(changes(s), sent);
    assert.equal(s.memory.villageClaim, null);
    assert.deepEqual(s.memory.villageFree.houses, []);
    assert.equal(s.memory.home, null);
  }
});

test("no house is claimed without acceptance: neither a member nor a pending mover", async () => {
  const s = await scene();
  s.memory.areas.length = 0;
  s.runtime.areas = [];
  const result = await s.run();
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /you are no member of a village and agreed no move/u);
  assert.deepEqual(s.runtime.submitted, []);
});

test("a door that stopped being offered is refused before the bot walks: a house of its own on the land, an unknown door, another claim begun", async () => {
  const housed = await scene({ home: homeAt(SECOND_DOOR) });
  assert.equal(detailOf(await housed.run()), "you have a house of your own on the village land already: do something else");
  assert.deepEqual(housed.runtime.submitted, []);

  const gone = await scene();
  gone.memory.villageFree = { houses: [], ended: [] };
  assert.equal(detailOf(await gone.run()), "no house is offered to you at x=100 y=64 z=21: send a door the claim_house line names, or choose other work");
  assert.deepEqual(gone.runtime.submitted, []);

  const begun = await scene();
  begun.memory.villageClaim = freeHouse({ door: SECOND_DOOR });
  assert.match(detailOf(await begun.run()), /your claim of the house at x=121 y=64 z=0 is unfinished/u);
  assert.deepEqual(begun.runtime.submitted, []);
});

test("a walk, a sign write or a release that fails says so: the step is to be sent again, and a claim begun stays noted", async () => {
  const failures = [
    { arm: (s: ClaimScene) => { s.runtime.failNext.navigate = { error: "[NO_PATH] no way there" }; }, said: /could not reach the house at x=100 y=64 z=21: .*send claim_house again/su, noted: undefined, sent: [] },
    { arm: (s: ClaimScene) => { s.runtime.failNext.place_sign = { error: placeSignOutcomes.unconfirmed("oak_sign", "no answer"), status: "partial" }; }, said: /PLACE_SIGN_TEXT_UNCONFIRMED.*send claim_house again/su, noted: FREE_DOOR, sent: ["place_sign"] },
    { arm: (s: ClaimScene) => { s.runtime.unprotectRegion = async () => ({ status: "failed", error: "[REGION_NOT_OWNED] not yours" }); }, said: /REGION_NOT_OWNED.*send claim_house again/su, noted: FREE_DOOR, sent: ["place_sign"] },
    // A click that never went out has the same code as a sign that opens no editor, and keeps the claim.
    { arm: (s: ClaimScene) => { s.runtime.failNext.place_sign = { error: placeSignOutcomes.clickNotSent("socket closed") }; }, said: /click was not sent.*send claim_house again/su, noted: FREE_DOOR, sent: ["place_sign"] },
  ];
  for (const { arm, said, noted, sent } of failures) {
    const s = await scene();
    arm(s);
    const result = await s.run();
    assert.equal(result.status, "failed");
    assert.match(detailOf(result), said);
    assert.deepEqual(s.memory.villageClaim?.door, noted);
    assert.deepEqual(changes(s), sent);
    assert.equal(s.memory.home, null);
  }
});

test("a door with no sign ends a claim begun; a sign that cannot be read keeps it", async () => {
  const bare = await scene();
  bare.memory.villageClaim = freeHouse();
  // A sign two cells aside stands beside no door of this house.
  bare.runtime.signs = [signAt(["", "", "", ""], { position: { x: FREE_DOOR.x + 2, y: 65, z: FREE_DOOR.z } })];
  assert.equal(detailOf(await bare.run()), "no sign stands at the door at x=100 y=64 z=21: there is nothing to claim there; choose other work");
  assert.equal(bare.memory.villageClaim, null);
  assert.deepEqual(changes(bare), []);

  const unread = await scene();
  unread.memory.villageClaim = freeHouse();
  unread.runtime.signs = [signAt(["", "", "", ""], { known: false })];
  assert.equal(detailOf(await unread.run()), "the sign at the door could not be read: send claim_house again");
  assert.deepEqual(unread.memory.villageClaim?.door, FREE_DOOR);
});

test("with the home plot refused the house is still claimed and said so, and counts as its house on the village land", async () => {
  const s = await scene();
  const second = freeHouse({ door: SECOND_DOOR });
  s.memory.villageFree = { houses: [freeHouse(), second], ended: [] };
  // A neighbour's plot lies over the east side of the plot the door would take, so the store's rule refuses it.
  const neighbour = plotRow(60, "home", at(FREE_DOOR.x + 15, FREE_DOOR.z), "Mia", { village: true });
  s.memory.areas.push(neighbour);
  s.runtime.areas.push(neighbour);
  const result = await s.run();
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /no home plot was reserved: .*PLOT_OVERLAP.*nothing is to be chosen again/su);
  assert.doesNotMatch(detailOf(result), /move_things/u, "it had no home to leave");
  assertHome(s);
  assert.deepEqual(await s.offered(), [], "no second free house is offered to a bot that has one");
});

test("a claimed temporary house keeps its materials and plain roles for improve_house; an older temporary house and a half-built one stay", async () => {
  const s = await scene({ home: homeAt(SECOND_DOOR, { wall: "dirt" }) });
  s.memory.villageFree = { houses: [freeHouse({ materials: { wall: "dirt" }, plainRoles: ["roof"] })], ended: [] };
  const unfinished: UnfinishedHouse = { kind: "small medieval house", site: { door: at(79, 0), facing: "south" } } as UnfinishedHouse;
  s.memory.building.unfinished = unfinished;
  const ownRows = rowsAt(s, SECOND_DOOR);
  assert.equal((await s.run()).status, "done");
  const home = assertHome(s);
  assert.deepEqual([home.house.materials, home.house.plainRoles], [{ wall: "dirt" }, ["roof"]]);
  assert.deepEqual(rowsAt(s, SECOND_DOOR), ownRows);
  assert.equal(s.memory.building.unfinished, unfinished);
});

/** A player's house: its sign already names Ayla, and its claim is in the real store it queries. */
async function playersHouse(t: TestContext, kind: "structure" | "area", box: Box, sign: Position = SIGN) {
  const s = await scene();
  s.memory.villageFree = { houses: [], ended: [] };
  s.runtime.signs = [signAt([SELF, "yours now", "", ""], { position: sign })];
  const data = temporaryBotData({ botId: SELF, closeAfter: t });
  claimOn(data, SELF, box, FREE_DOOR, undefined, kind);
  const stored = runtimeOver(data, SELF);
  s.runtime.queryBotData = (sql) => stored.queryBotData(sql);
  return s;
}

const ROOM: Box = { min: { x: FREE_DOOR.x - 3, y: 63, z: FREE_DOOR.z - 6 }, max: { x: FREE_DOOR.x + 3, y: 68, z: FREE_DOOR.z } };

test("a player's house whose sign names the bot: its box is the claimed room, its door faces away from it, nothing is written", async (t) => {
  const s = await playersHouse(t, "structure", ROOM);
  const result = await s.run();
  assert.equal(result.status, "done", detailOf(result));
  const home = assertHome(s);
  assert.deepEqual([home.min, home.max, home.facing, home.house.template], [ROOM.min, ROOM.max, "south", undefined]);
  assert.deepEqual(changes(s), ["unprotect_region", "protect_region", "protect_region"]);
  // It has no template: store_items places no chest there, and says so.
  s.runtime.snapshot = { ...s.runtime.snapshot, inventory: [{ name: "cobblestone", count: 8 }, { name: "chest", count: 1, families: ["storage"] }], chestItem: "chest" };
  const stored = await runStep(stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone", count: 8 }] }), contextFor(s.runtime, { self: SELF, home: () => s.memory.home }));
  assert.equal(stored.status, "failed", detailOf(stored));
  assert.match(detailOf(stored), /no free cell/u);
});

test("a player's house whose claim is only an area gets its home plot alone, and the result says so", async (t) => {
  const s = await playersHouse(t, "area", ROOM);
  const result = await s.run();
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /only your home plot is reserved/u);
  const home = assertHome(s);
  // The sign stands south of the door.
  assert.deepEqual([home.min, home.max, home.facing], [FREE_DOOR, FREE_DOOR, "south"]);
  assert.deepEqual(changes(s), ["unprotect_region", "protect_region"]);
});

const off = (dx: number, dy: number, dz: number): Position => ({ x: FREE_DOOR.x + dx, y: FREE_DOOR.y + dy, z: FREE_DOOR.z + dz });
/** A room holding the door in the face named, and a sign whose side of the door alone would say another way. */
const FACES: Readonly<Record<string, { readonly room: Box; readonly sign: Position }>> = {
  south: { room: ROOM, sign: off(1, 1, 0) },
  north: { room: { min: off(-3, -1, 0), max: off(3, 4, 6) }, sign: off(1, 1, 0) },
  east: { room: { min: off(-6, -1, -3), max: off(0, 4, 3) }, sign: off(1, 1, 1) },
  west: { room: { min: off(0, -1, -3), max: off(6, 4, 3) }, sign: off(1, 1, 1) },
};

test("a player's house faces the face of its room the door is in, whatever side its sign is on", async (t) => {
  for (const [face, { room, sign }] of Object.entries(FACES)) {
    const s = await playersHouse(t, "structure", room, sign);
    const result = await s.run();
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(assertHome(s).facing, face);
  }
});

test("with no room read, a player's house faces the side of the door its sign stands on", async (t) => {
  for (const [face, sign] of Object.entries({ south: off(0, 1, 1), north: off(0, 1, -1), east: off(1, 1, 0), west: off(-1, 1, 0) })) {
    const s = await playersHouse(t, "area", ROOM, sign);
    const result = await s.run();
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(assertHome(s).facing, face);
  }
});

test("with no room read, a sign a block along the wall and a block out faces the house out through the wall the door stands in", async (t) => {
  const cases = [["east", off(1, 1, 1), "z"], ["west", off(-1, 1, -1), "z"], ["south", off(1, 1, 1), "x"], ["north", off(-1, 1, -1), "x"]] as const;
  for (const [face, sign, wall] of cases) {
    const s = await playersHouse(t, "area", ROOM, sign);
    for (const side of [-1, 1]) {
      const { x, y, z } = wall === "z" ? off(0, 0, side) : off(side, 0, 0);
      s.runtime.world.set(`${x},${y},${z}`, "stone");
    }
    const result = await s.run();
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(assertHome(s).facing, face);
  }
});

test("a claim stopped while the wall beside the door is read stops with nothing noted or written", async (t) => {
  const s = await playersHouse(t, "area", ROOM, off(1, 1, 1));
  const stop = new AbortController();
  const read = s.runtime.blocksIn.bind(s.runtime);
  s.runtime.blocksIn = async (min, max) => { stop.abort(); return read(min, max); };
  assert.deepEqual(await s.run(FREE_DOOR, { signal: stop.signal }), { status: "stopped" });
  assert.equal(s.runtime.viewReads.box, 1, "the scene: the stop came from the wall read");
  assert.equal(s.memory.villageClaim, null);
  assert.deepEqual(changes(s), []);
});

test("a sign the server opens no editor for ends the claim with its reason, and the other free doors are offered again", async () => {
  const s = await scene();
  s.memory.villageFree = { houses: [freeHouse(), freeHouse({ door: SECOND_DOOR })], ended: [] };
  s.runtime.failNext.place_sign = { error: placeSignOutcomes.noEditor };
  const result = await s.run();
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /your name cannot be written on the sign.*choose other work.*PLACE_SIGN_NO_EDITOR/su);
  assert.equal(s.memory.villageClaim, null);
  assert.deepEqual(await s.offered(), [FREE_DOOR, SECOND_DOOR]);
});

test("a free house with no sign yet says its builder has not written it, not that there is nothing to claim", async () => {
  const s = await scene();
  s.runtime.signs = [];
  assert.equal(detailOf(await s.run()), "Dirk has not written the sign of the house at x=100 y=64 z=21 yet: send claim_house there later, or choose other work");
  assert.equal(s.memory.villageClaim, null);
  assert.equal(s.memory.villageFree.houses.length, 1);
});

test("a sign changed or gone while the name was written is read again, and the house stays known free", async () => {
  const cases = [
    { signs: [signAt(["", "other words", "", ""])], said: /the sign changed while your name was written: send claim_house again/u, noted: FREE_DOOR },
    { signs: [], said: /no sign stands at the door/u, noted: null },
  ];
  for (const { signs, said, noted } of cases) {
    const s = await scene();
    s.runtime.failNext.place_sign = { error: placeSignOutcomes.taken("oak_sign") };
    const result = await s.run(FREE_DOOR, { signLines: async () => { s.runtime.signs = signs; return ["my house"]; } });
    assert.equal(result.status, "failed");
    assert.match(detailOf(result), said);
    assert.equal(s.memory.villageFree.houses.length, 1);
    assert.deepEqual(s.memory.villageClaim?.door ?? null, noted);
  }
});

test("a player's house with its home plot refused says that nothing of it is protected, and its claim note names no builder", async (t) => {
  const s = await playersHouse(t, "area", ROOM);
  const neighbour = plotRow(60, "home", at(FREE_DOOR.x + 15, FREE_DOOR.z), "Mia", { village: true });
  s.memory.areas.push(neighbour);
  s.runtime.areas.push(neighbour);
  const result = await s.run();
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /nothing of the house is protected/u);
  assert.doesNotMatch(detailOf(result), /only your home plot is reserved|move_things/u);
  const [begun] = s.ayla.notes.filter((note) => note.kind === "claim");
  assert.equal(describeClaimNote(begun!), "I am claiming the house with its door at x=100 y=64 z=21.");
});

test("a claim stopped while its words are asked for, or whose sign write is cancelled, stops with the note kept and nothing released", async () => {
  const asked = await scene();
  const stop = new AbortController();
  assert.deepEqual(await asked.run(FREE_DOOR, { signal: stop.signal, signLines: async () => { stop.abort(); return []; } }), { status: "stopped" });
  assert.deepEqual(changes(asked), []);
  assert.deepEqual(asked.memory.villageClaim?.door, FREE_DOOR);

  const cancelled = await scene();
  cancelled.runtime.failNext.place_sign = { error: "[CANCELLED] stopped", status: "cancelled" };
  assert.deepEqual(await cancelled.run(), { status: "stopped" });
  assert.deepEqual(changes(cancelled), ["place_sign"]);
  assert.deepEqual(cancelled.memory.villageClaim?.door, FREE_DOOR);
});

test("a mover whose home plot is refused is told that move_things cannot empty its old house", async () => {
  const s = await scene({ mover: true });
  const neighbour = { ...plotRow(60, "home", at(FREE_DOOR.x + 15, FREE_DOOR.z), "Mia", { village: true }), landId: 60 };
  s.memory.areas.push(neighbour);
  s.runtime.areas.push(neighbour);
  const result = await s.run();
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /move_things cannot empty your old house/u);
});

test("the builder's card told before the claim writes no row over the claimed home and brings the house back to no list", async () => {
  const s = await scene();
  assert.equal((await s.run()).status, "done");
  const before = s.runtime.plotRequests.length;
  const card: LandCard = cardOf("Dirk", { door: HOST_DOOR, houses: [{ owner: "Dirk", door: FREE_DOOR }], free: [freeHouse()] });
  s.world.board.tell("Dirk", SELF, card);
  await s.ayla.controller.atStatus(s.runtime.snapshot);
  assert.deepEqual(s.runtime.plotRequests.slice(before).filter((request) => request.centre.x === FREE_DOOR.x && request.centre.z === FREE_DOOR.z), []);
  assert.deepEqual(s.memory.villageFree.houses, []);
});
