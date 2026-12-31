// Tests of the pen skill (plan 2026-12-14-animal-farm-pen Task a6): the build, its refusals, its durable note and its resume.
import assert from "node:assert/strict";
import test from "node:test";
import { buildStructureOutcomes } from "#src/actions/build-structure/contract.ts";
import { cullEvidenceSchema } from "#src/actions/hunt-mob/contract.ts";
import { leadAnimalsOutcomes } from "#src/actions/lead-animals/contract.ts";
import { useGateOutcomes } from "#src/actions/use-gate/contract.ts";
import { stepSchema } from "../actions.ts";
import { PenReadRuntime, cowsRead } from "../agent/pen-census-fixtures.test.ts";
import { censusNow } from "../agent/pen-census.ts";
import { planPen, type PenPlan } from "../building/pen.ts";
import { areaGrid } from "./light-plan.ts";
import type { KnownPen } from "../memory.ts";
import type { HomeRecord, KnownPlace } from "../mind.ts";
import { personaSkills } from "../persona.ts";
import type { AnimalsRead, CarriedStack, Position, ProtectedArea } from "../runtime-client.ts";
import { runStep, type SkillContext, type SkillResult } from "../skills.ts";
import type { FakeRuntime } from "../testing.ts";
import { PEN_LABEL } from "./pen.ts";
import { cellText } from "./pen-note.ts";
import { ownHousesOf } from "./set-home.ts";
import { contextFor, NO_OTHER_PEN, penWhole } from "./skill-fixtures.test.ts";

const at = (x: number, y: number, z: number): Position => ({ x, y, z });
const keyOf = ({ x, y, z }: Position): string => `${x},${y},${z}`;
const HOME: HomeRecord = {
  name: "home", door: at(0, 64, 0), facing: "north", dimension: "overworld",
  min: at(-2, 63, 0), max: at(2, 68, 4),
  house: { size: "small", style: "medieval", door: at(0, 64, 0), facing: "north", materials: {} },
};
/** The site flat grass beside HOME chooses for a size 5 pen (pen-site.test.ts `flat ground beside the home`): the gate north of the door, the pen pointing north. SIZE_5 is the one-gate pen an older note has; PAIR is the two-gate pen a new one is built as. SIZE_3_KEPT is the one-gate size 3 pen of a pen built before plan a6, kept as it is (the size-mismatch rows). */
const SIZE_5 = planPen(at(0, 64, -1), "north", 5, 1);
const SIZE_3_KEPT = planPen(at(0, 64, -1), "north", 3, 1);
const PAIR = planPen(at(0, 64, -1), "north", 5, 2);
/**
 * The pen a new build makes with no place named: a pen plot touching HOME's plot (21 x 21 on the door), the spot nearest
 * the bot and then the lowest x, its middle at -18 64 0, pointing west away from the land, its gates on the home's side.
 */
const NEW_PAIR = planPen(at(-15, 64, 0), "west", 5, 2);
/** NEW_PAIR's gate in words, and the pen built there as the answer names it. */
const NEW_GATE = "x=-15 y=64 z=0";
const NEW_BUILT = `pen of size 5 built at gate ${NEW_GATE}`;
const FENCES = (count: number, name = "oak_fence"): CarriedStack => ({ name, count });
const GATE = (count = 1, name = "oak_fence_gate"): CarriedStack => ({ name, count });
const penStep = (size: number) => stepSchema.parse({ skill: "pen", do: "build", size });
const releaseStep = stepSchema.parse({ skill: "pen", do: "release" });
const detailOf = (result: SkillResult): string => (result.status === "stopped" ? "" : result.detail);
/** The clause a build of another size gets on a known size-3 pen when it is `done` (`knownPen`, plan 2026-12-14 animal-farm-pen-a5 Task g4). */
const KEPT_SIZE_CLAUSE_3 = '; your pen is size 3 and build does not change it: pen do:"release" frees it, then build another size';
/** The clause a build of another size gets on a known size-4 pen (the rule of `KEPT_SIZE_CLAUSE_3`, for the size the pen keeps). */
const KEPT_SIZE_CLAUSE_4 = '; your pen is size 4 and build does not change it: pen do:"release" frees it, then build another size';
const SIZE_4_KEPT = planPen(at(0, 64, -1), "north", 4, 1);
/** An old one-gate size 3 pen standing where the new build's first place is. */
const OLD_WEST = planPen(at(-15, 64, 0), "west", 3, 1);
/** The refusal cause of a site (`choosePenSite`): no place with room has flat ground; regions are kept out before, by the places. */
const GROUND_CAUSE = "the ground at the places tried is not flat, dry, clear and loaded";
/** A ground refusal of `size`: its cause and the sizes that fit, then the room line of the places (`findPlot`). */
const groundRefusal = (size: number, fits: string) => `size ${size} does not fit here: ${GROUND_CAUSE}; sizes that fit: ${fits}`;

interface Rig {
  readonly runtime: PenReadRuntime;
  readonly controller: AbortController;
  /** The pen note as the agent keeps it now (what the skill's `pen` reads). */
  readonly kept: { pen: KnownPen | null };
  /** Every save the skill asked for, with the foreground tools submitted when it asked. */
  readonly saves: { readonly pen: KnownPen | null; readonly after: readonly string[] }[];
  readonly failSave: { when: ((pen: KnownPen | null) => boolean) | null };
  run(step: ReturnType<typeof penStep>, extra?: Partial<SkillContext>): Promise<SkillResult>;
}

/** A bot beside HOME on flat ground carrying `inventory`; a build puts each block into the fake world and takes it from the inventory, as the game does. */
function rig(inventory: CarriedStack[] = [FENCES(23), GATE(2)], options: { home?: HomeRecord | null; position?: Position; pen?: KnownPen | null } = {}): Rig {
  const runtime = new PenReadRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: options.position ?? at(0, 64, 0), inventory };
  runtime.blockTags = { ...runtime.blockTags, oak_fence: ["fences"], spruce_fence: ["fences"], oak_fence_gate: ["fence_gates"], spruce_fence_gate: ["fence_gates"] };
  runtime.placesBuiltBlocks();
  const controller = new AbortController();
  const kept: { pen: KnownPen | null } = { pen: options.pen ?? null };
  const saves: Rig["saves"] = [];
  const failSave: Rig["failSave"] = { when: null };
  const home = options.home === undefined ? HOME : options.home;
  const rememberPen = async (pen: KnownPen | null): Promise<boolean> => {
    saves.push({ pen, after: runtime.submitted.map((call) => call.tool) });
    if (failSave.when?.(pen) === true) return false;
    kept.pen = pen;
    return true;
  };
  // The agent's memory as the census reader sees it: the note read and written through the same `kept` and `rememberPen` the skill uses.
  // A census is kept in memory at once and its note is queued: this holder keeps it in `kept` and takes no note (no body here).
  const keepSeen = (pen: KnownPen): void => { kept.pen = pen; };
  const holder = { get pens() { return kept.pen === null ? [] : [kept.pen]; }, penSaves: 0, saveCensus: keepSeen, keepSeen };
  const penCensus = () => censusNow(holder, runtime, () => undefined);
  return {
    runtime, controller, kept, saves, failSave,
    run: (step, extra = {}) => runStep(step, contextFor(runtime, { self: "self", signal: controller.signal, home: () => home, pen: () => kept.pen, pens: () => (kept.pen === null ? [] : [kept.pen]), rememberPen, penCensus, ...extra })),
  };
}

/** How many reads of the pen's gates (a `cellsAt` of exactly the two gate cells; the ring read is of the ring) the step made. */
const gateReads = (runtime: FakeRuntime) => runtime.cellsRead.filter((cells) => cells.length === PAIR.gates.length && cells.every((cell, index) => keyOf(cell) === keyOf(PAIR.gates[index]!))).length;
const calls = (runtime: FakeRuntime, tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
/** The boxes protected, the plots (`protect_region` with a kind) left out. */
const boxProtects = (runtime: FakeRuntime) => calls(runtime, "protect_region").filter((input) => input.kind === undefined);
/** A new pen's fence box as it is protected, under the bot's name: in its pen plot, region 2 (after the home plot). */
const fenceBox = (box: { min: Position; max: Position }) => ({ min: box.min, max: box.max, label: "pen", reason: "Keep digging out of my animal pen.", land: 2, owner: "self" });
/** The refusal before the room line, and that a room line follows it. */
function beforeRoomLine(result: SkillResult): string {
  const [head, line] = detailOf(result).split("; room for a pen: ");
  assert.ok(line !== undefined, `a room line follows: ${detailOf(result)}`);
  return head!;
}
const builtCells = (runtime: FakeRuntime) => calls(runtime, "build_structure").flatMap((input) => (input.blocks as { x: number; y: number; z: number; block_name: string; facing?: string }[]));
const lastSave = (rigged: Rig) => rigged.saves[rigged.saves.length - 1]?.pen;

/** A note as a skill that died after protecting would have left it. */
function noteOf(plan: PenPlan, state: KnownPen["state"], regionId?: number): KnownPen {
  return { state, box: plan.box, gate: plan.gate, facing: plan.facing, size: plan.inside.max.x - plan.inside.min.x + 1, dimension: "minecraft:overworld", madeAt: "t0", homeDoor: HOME.door, ...(regionId !== undefined && { regionId }) };
}

/** A note of a pen built with two gates, as `newPen` saves it. */
function pairOf(state: KnownPen["state"], regionId?: number): KnownPen {
  return { ...noteOf(PAIR, state, regionId), gates: 2 };
}

/** Puts the ring's cells (fences, the gates in their cells) into the world, but for `skip` of them. */
function standRing(runtime: FakeRuntime, plan: PenPlan, skip: (cell: Position, index: number) => boolean = () => false): void {
  plan.ring.forEach((cell, index) => {
    if (!skip(cell, index)) runtime.world.set(keyOf(cell), plan.gates.some((gate) => keyOf(gate) === keyOf(cell)) ? "oak_fence_gate" : "oak_fence");
  });
}

const ownRegion = (regionId: number, plan: PenPlan, label = PEN_LABEL, owner = "self"): ProtectedArea => ({ regionId, label, owner, min: plan.box.min, max: plan.box.max });

test("the pen step takes build with a size 5 to 9, or release with none", () => {
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "build", size: 5 }), { skill: "pen", do: "build", size: 5 });
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "release" }), { skill: "pen", do: "release" });
  for (const bad of [{ do: "build", size: 2 }, { do: "build", size: 3 }, { do: "build", size: 4 }, { do: "build", size: 10 }, { do: "build", size: 5.5 }, { do: "build" }, { do: "release", size: 5 }, { do: "mend", size: 5 }, { do: "build", size: 5, x: 1 }]) {
    assert.equal(stepSchema.safeParse({ skill: "pen", ...bad }).success, false, JSON.stringify(bad));
  }
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 9 }).success, true);
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "build", size: 5 }).success, true);
});

test("a build step of a size outside the offer, built by hand past the schema, is refused before any read, note or region (plan a6 p2)", async () => {
  for (const size of [4, 10]) {
    const rigged = rig();
    const handMade = { skill: "pen", do: "build", size } as ReturnType<typeof penStep>;
    assert.deepEqual(await rigged.run(handMade), { status: "failed", detail: "pen build takes a size, 5 to 9 (the insides a bring leads animals into)" }, `size ${size}`);
    assert.deepEqual(rigged.runtime.submitted, [], `size ${size}`);
    assert.deepEqual(rigged.saves, [], `size ${size}`);
  }
});

test("builds a size 5 pen with two gates: its plot and box reserved, then the note, then the ring and its two gates, then the note ready", async () => {
  const rigged = rig();
  const result = await rigged.run(penStep(5));
  assert.deepEqual(result, { status: "done", partly: true, built: true, detail: `${NEW_BUILT}; the gates were not read` });
  assert.deepEqual(boxProtects(rigged.runtime), [fenceBox(NEW_PAIR.box)]);
  const cells = builtCells(rigged.runtime);
  assert.equal(cells.length, 24);
  assert.equal(cells.filter((cell) => cell.block_name === "oak_fence").length, 22);
  const gateCells = cells.filter((cell) => cell.block_name === "oak_fence_gate");
  assert.deepEqual(gateCells.map(keyOf).sort(), NEW_PAIR.gates.map(keyOf).sort());
  assert.ok(gateCells.every((cell) => cell.facing === "west"));
  assert.deepEqual(calls(rigged.runtime, "build_structure").map((input) => input.remove_wrong_blocks), [false]);
  assert.deepEqual(rigged.saves.map((save) => [save.pen?.state, save.after]), [["building", SIZE_5_TOOLS.slice(0, 3)], ["ready", SIZE_5_TOOLS]]);
  const { madeAt, ...ready } = rigged.saves[1]!.pen!;
  assert.ok(Number.isFinite(Date.parse(madeAt)));
  assert.deepEqual(ready, { state: "ready", box: NEW_PAIR.box, gate: NEW_PAIR.gate, gates: 2, facing: "west", size: 5, dimension: "minecraft:overworld", homeDoor: HOME.door, regionId: 3 });
  assert.equal(rigged.saves[0]!.pen!.regionId, 3);
});

/** The fresh build's gate read and walk (plan 2026-12-20-ranching-r1-fixes Task R3) is written on NEW_PAIR. */
/** The home plot an old home gets first, then the pen's plot and box, then its ring. */
const SIZE_5_TOOLS = ["protect_region", "protect_region", "protect_region", "build_structure"];

/** Each row: the gates' read after the build, the bot's start, what the walk does, and the answer and tools it must give. */
const FRESH_BUILD_ROWS: {
  name: string;
  gatesRead: boolean | "unread";
  position?: ReturnType<typeof at>;
  walkOpensGate0?: boolean;
  detail: string; partly?: true;
  tools: readonly string[];
}[] = [
  {
    name: "gates read open after the build: walked out to, both shut, the answer says gate shut",
    gatesRead: true,
    detail: `${NEW_BUILT}; gate shut`,
    tools: [...SIZE_5_TOOLS, "navigate", "use_gate", "use_gate"],
  },
  {
    name: "gates read shut with the bot outside: no walk, the answer says gate shut",
    gatesRead: false,
    detail: `${NEW_BUILT}; gate shut`,
    tools: SIZE_5_TOOLS,
  },
  {
    name: "gates not read after the build: no walk, no use_gate, the answer says the gates were not read",
    gatesRead: "unread",
    detail: `${NEW_BUILT}; the gates were not read`, partly: true,
    tools: SIZE_5_TOOLS,
  },
  {
    name: "built with the bot inside its box: walks out first, the walk opens gate 0, the read after it sees and shuts",
    gatesRead: false,
    position: at(-18, 64, 0),
    walkOpensGate0: true,
    detail: `${NEW_BUILT}; gate shut`,
    tools: [...SIZE_5_TOOLS, "navigate", "use_gate"],
  },
  {
    name: "built with the bot on the box's last cell (x -21, the box's west edge, inclusive): walks out, the walk opens gate 0, the answer says gate shut",
    gatesRead: false,
    position: at(-21, 64, 0),
    walkOpensGate0: true,
    detail: `${NEW_BUILT}; gate shut`,
    tools: [...SIZE_5_TOOLS, "navigate", "use_gate"],
  },
  {
    name: "built with the bot one block past the box's west edge (x -22): no walk, the answer says gate shut",
    gatesRead: false,
    position: at(-22, 64, 0),
    detail: `${NEW_BUILT}; gate shut`,
    tools: SIZE_5_TOOLS,
  },
];

for (const row of FRESH_BUILD_ROWS) {
  test(`a new pen, ${row.name}`, async () => {
    const rigged = row.position === undefined ? rig([FENCES(30), GATE(2)]) : rig([FENCES(30), GATE(2)], { position: row.position });
    if (row.gatesRead !== "unread") for (const gate of NEW_PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), row.gatesRead);
    if (row.walkOpensGate0) rigged.runtime.succeedEffects.navigate = () => rigged.runtime.openCells.set(keyOf(NEW_PAIR.gates[0]!), true);
    assert.deepEqual(await rigged.run(penStep(5)), { status: "done", ...(row.partly === true ? { partly: true as const } : { whole: true as const }), built: true, detail: row.detail });
    assert.deepEqual(rigged.runtime.submitted.map((call) => call.tool), row.tools);
  });
}

test("a new pen whose use_gate is refused is failed with the built detail and the refusal, and its ready note is shut by the next pen step", async () => {
  const rigged = rig([FENCES(30), GATE(2)]);
  for (const gate of NEW_PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), true);
  const refusal = useGateOutcomes.outOfReach(NEW_PAIR.gate, 1);
  rigged.runtime.failNext.use_gate = { error: refusal };
  assert.deepEqual(await rigged.run(penStep(5)), { status: "failed", detail: `${NEW_BUILT}; the gates of your pen could not be shut: ${refusal}` });
  assert.equal(lastSave(rigged)?.state, "ready");
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `${penWhole(NEW_GATE)}; gate shut${NO_OTHER_PEN}` });
});

test("a new pen built with the bot inside its box, both gates shut, whose walk out is refused: done, the gates shut and the bot still inside, with the walk's error", async () => {
  const rigged = rig([FENCES(30), GATE(2)], { position: at(-18, 64, 0) });
  for (const gate of NEW_PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), false);
  rigged.runtime.failNext.navigate = { error: "[NAVIGATION_STOPPED] An entity occupies the doorway" };
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", built: true, detail: `${NEW_BUILT}; gate shut; you are still inside your pen: [NAVIGATION_STOPPED] An entity occupies the doorway` });
  assert.deepEqual(rigged.runtime.submitted.map((call) => call.tool), [...SIZE_5_TOOLS, "navigate"]);
});

test("a new pen whose gate walk is stopped is stopped with its ready note, and the next pen step shuts the gates", async () => {
  const rigged = rig([FENCES(30), GATE(2)]);
  for (const gate of NEW_PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), true);
  rigged.runtime.succeedEffects.navigate = () => rigged.controller.abort();
  assert.deepEqual(await rigged.run(penStep(5)), { status: "stopped" });
  assert.equal(lastSave(rigged)?.state, "ready");
  assert.deepEqual(await rigged.run(penStep(5), { signal: new AbortController().signal }), { status: "done", whole: true, detail: `${penWhole(NEW_GATE)}; gate shut${NO_OTHER_PEN}` });
});

test("the bill is one fence kind (the larger stack) and both gates, counted before anything is protected, written or built", async () => {
  const rows: { name: string; inventory: CarriedStack[]; size: number; takes: string; carries: string }[] = [
    { name: "size 9 needs 38 fences", inventory: [FENCES(37), GATE(2)], size: 9, takes: "38 fences and 2 fence gates", carries: "37 fences and 2 fence gates" },
    { name: "size 5 needs 22 fences", inventory: [FENCES(21), GATE(2)], size: 5, takes: "22 fences and 2 fence gates", carries: "21 fences and 2 fence gates" },
    { name: "no gate", inventory: [FENCES(23)], size: 5, takes: "22 fences and 2 fence gates", carries: "23 fences and 0 fence gates" },
    { name: "a gate but no fence", inventory: [GATE(2)], size: 5, takes: "22 fences and 2 fence gates", carries: "0 fences and 2 fence gates" },
    { name: "one gate of two", inventory: [FENCES(23), GATE(1)], size: 5, takes: "22 fences and 2 fence gates", carries: "23 fences and 1 fence gates" },
    { name: "two kinds are not added up", inventory: [FENCES(10), FENCES(10, "spruce_fence"), GATE(2)], size: 5, takes: "22 fences and 2 fence gates", carries: "10 fences and 2 fence gates" },
  ];
  for (const row of rows) {
    const rigged = rig(row.inventory);
    assert.deepEqual(await rigged.run(penStep(row.size)), { status: "failed", detail: `a size ${row.size} pen takes ${row.takes}; you carry ${row.carries}: fetch the miss` }, row.name);
    assert.deepEqual(rigged.runtime.submitted, [], row.name);
    assert.deepEqual(rigged.saves, [], row.name);
  }
});

test("a size 5 pen with 21 fences is refused, and with exactly 22 fences and 2 gates it is built", async () => {
  const short = rig([FENCES(21), GATE(2)]);
  assert.deepEqual(await short.run(penStep(5)), { status: "failed", detail: "a size 5 pen takes 22 fences and 2 fence gates; you carry 21 fences and 2 fence gates: fetch the miss" });
  assert.deepEqual(short.runtime.submitted, []);
  assert.equal((await rig([FENCES(22), GATE(2)]).run(penStep(5))).status, "done");
});

test("two fence kinds: the larger stack is the one built with", async () => {
  const rigged = rig([FENCES(12), FENCES(23, "spruce_fence"), GATE(2)]);
  assert.equal((await rigged.run(penStep(5))).status, "done");
  assert.deepEqual([...new Set(builtCells(rigged.runtime).filter((cell) => cell.block_name !== "oak_fence_gate").map((cell) => cell.block_name))], ["spruce_fence"]);
});

test("the home's texts: none, another dimension, 49 blocks away; 48 is in reach", async () => {
  const rows: { name: string; options: { home?: HomeRecord | null; position?: Position }; dimension?: string; detail: string | null }[] = [
    { name: "no home", options: { home: null }, detail: "you have no home: build one or set_home first" },
    { name: "49 away", options: { position: at(49, 64, 0) }, detail: "your home is 49 blocks away (door x=0 y=64 z=0): a pen is built close to your home, never elsewhere; go there and send it there" },
    { name: "another dimension", options: {}, dimension: "minecraft:the_nether", detail: "your home is in another dimension (door x=0 y=64 z=0): a pen is built close to your home, never elsewhere; go there and send it there" },
    { name: "48 away", options: { position: at(48, 64, 0) }, detail: null },
  ];
  for (const row of rows) {
    const rigged = rig([FENCES(23), GATE(2)], row.options);
    if (row.dimension !== undefined) rigged.runtime.snapshot = { ...rigged.runtime.snapshot, dimension: row.dimension };
    const result = await rigged.run(penStep(5));
    if (row.detail === null) assert.equal(result.status, "done", row.name);
    else {
      assert.deepEqual(result, { status: "failed", detail: row.detail }, row.name);
      assert.deepEqual(rigged.runtime.submitted, [], row.name);
    }
  }
});

test("no site: flat ground nowhere, or a foreign region over every place, is refused and no pen box, note or block follows", async () => {
  const noGround = rig();
  noGround.runtime.groundTop = 0;
  const refused = await noGround.run(penStep(5));
  assert.equal(refused.status, "failed");
  assert.equal(beforeRoomLine(refused), groundRefusal(5, "none"));
  const foreign = rig();
  foreign.runtime.seedLand({ home: HOME.door });
  foreign.runtime.areas.push({ regionId: 5, label: "someone's field", owner: "Tom", min: at(-60, 0, -60), max: at(60, 120, 60) });
  assert.deepEqual(await foreign.run(penStep(5)), { status: "failed", detail: "no room for a pen touching your land: build a house on open ground and set_home it, a pen goes beside your home's land, then send this again" });
  for (const rigged of [noGround, foreign]) {
    assert.deepEqual(boxProtects(rigged.runtime), []);
    assert.deepEqual(rigged.saves, []);
  }
});

/** An own protected cube around the home (plan 2026-12-14 animal-farm-pen-a6 Task p3): it holds HOME's plot and every pen place beside it. */
const OWN_CUBE: ProtectedArea = { regionId: 41, label: "protect area", owner: "self", min: at(-30, 50, -30), max: at(30, 90, 30) };
const inside = (outer: { min: Position; max: Position }, box: { min: Position; max: Position }): boolean =>
  outer.min.x <= box.min.x && outer.min.y <= box.min.y && outer.min.z <= box.min.z && box.max.x <= outer.max.x && box.max.y <= outer.max.y && box.max.z <= outer.max.z;

test("a new pen inside the bot's own home area is built and protected; the area then holds the pen's box (own cube over the home)", async () => {
  const rigged = rig();
  rigged.runtime.areas.push(OWN_CUBE);
  const result = await rigged.run(penStep(5));
  assert.deepEqual(result, { status: "done", partly: true, built: true, detail: `${NEW_BUILT}; the gates were not read` });
  assert.deepEqual(boxProtects(rigged.runtime), [fenceBox(NEW_PAIR.box)]);
  assert.equal(lastSave(rigged)?.state, "ready");
  const penArea = rigged.runtime.areas.find((area) => area.label === PEN_LABEL && area.plot === undefined)!;
  // The home's land plot: a home reads its ring only when it has no land plot.
  const homePlot: ProtectedArea = { regionId: 42, label: "home plot", owner: "self", min: at(-10, 50, -10), max: at(10, 80, 10), plot: { kind: "home", centre: HOME.door }, landId: 1 };
  assert.ok(areaGrid(HOME, [OWN_CUBE, homePlot, penArea], "self", HOME.door).some((box) => inside(box, NEW_PAIR.box)), "the home's area holds the pen's box");
});

/** The ground of a size 8 pen on the home's west side, and the outside cells of its two gates: a 10 by 10 patch. */
const PATCH_OF_SIZE_8 = { minX: -23, maxX: -14, minZ: -5, maxZ: 4 };
const OUTSIDE_SIZE_8 = [at(-13, 63, 0), at(-13, 63, 1)];

/** Grass laid over the box x `minX..maxX`, z `minZ..maxZ` at the floor under y 64, and under the outside cells: the ground of a patch. */
function grassPatch(rigged: Rig, bounds: { minX: number; maxX: number; minZ: number; maxZ: number }, outsides: readonly Position[]): void {
  rigged.runtime.groundTop = 0;
  for (let x = bounds.minX; x <= bounds.maxX; x++) for (let z = bounds.minZ; z <= bounds.maxZ; z++) rigged.runtime.world.set(keyOf(at(x, 63, z)), "grass_block");
  for (const outside of outsides) rigged.runtime.world.set(keyOf(outside), "grass_block");
}

for (const { name, own } of [{ name: "bare", own: [] }, { name: "under the own cube, which blocks no size", own: [OWN_CUBE] }]) {
  test(`a size 9 refusal on a 10 by 10 patch (the size 8 ring's ground), ${name}: the new pen sizes that fit, 5 and 7, within the 160-character prompt cut`, async () => {
    const rigged = rig([FENCES(40), GATE(2)]);
    rigged.runtime.areas.push(...own);
    grassPatch(rigged, PATCH_OF_SIZE_8, OUTSIDE_SIZE_8);
    const head = beforeRoomLine(await rigged.run(penStep(9)));
    assert.equal(head, groundRefusal(9, "5, 7"));
    assert.ok(head.length <= 160, `${head.length} characters`);
    assert.deepEqual(boxProtects(rigged.runtime), []);
    assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
  });
}

test("a patch that holds size 5 only: size 7 is refused naming 5, size 5 is built", async () => {
  const rigged = rig([FENCES(30), GATE(2)]);
  grassPatch(rigged, { minX: NEW_PAIR.box.min.x, maxX: NEW_PAIR.box.max.x, minZ: NEW_PAIR.box.min.z, maxZ: NEW_PAIR.box.max.z }, [at(-14, 63, 0), at(-14, 63, 1)]);
  assert.equal(beforeRoomLine(await rigged.run(penStep(7))), groundRefusal(7, "5"));
  assert.deepEqual(boxProtects(rigged.runtime), []);
  assert.equal((await rigged.run(penStep(5))).status, "done");
});

test("a new pen reads the ground of the place it takes: its box and its gates' outside cells", async () => {
  const rigged = rig([FENCES(30), GATE(2)]);
  const reads: { min: Position; max: Position }[] = [];
  const blocksIn = rigged.runtime.blocksIn.bind(rigged.runtime);
  rigged.runtime.blocksIn = async (min: Position, max: Position) => {
    reads.push({ min, max });
    return blocksIn(min, max);
  };
  assert.equal((await rigged.run(penStep(5))).status, "done");
  const needed = [NEW_PAIR.box.min, NEW_PAIR.box.max, at(-14, 63, 0), at(-14, 65, 1)];
  const [ground] = reads;
  assert.ok(needed.every((cell) => inside(ground!, { min: cell, max: cell })), `the first read ${JSON.stringify(ground)} holds ${JSON.stringify(needed)}`);
});

test("a failed build gives the region back and drops the note", async () => {
  const rigged = rig();
  rigged.runtime.failNext.build_structure = { error: buildStructureOutcomes.stopped("no way to the first cell") };
  const result = await rigged.run(penStep(5));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /\[BUILD_STOPPED\] The build stopped: no way to the first cell\./u);
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), [{ region_id: 3 }, { region_id: 2 }]);
  assert.deepEqual(rigged.runtime.areas.map((area) => area.plot?.kind), ["home"]);
  assert.equal(lastSave(rigged), null);
  assert.equal(rigged.kept.pen, null);
});

test("a protect that is refused leaves nothing: the note is dropped, nothing is built", async () => {
  const rigged = rig();
  rigged.runtime.protectRegion = async () => ({ status: "failed", error: "[REGION_OVERLAP] overlaps #3" });
  const result = await rigged.run(penStep(5));
  assert.deepEqual(result, { status: "failed", detail: "could not protect the site of a size 5 pen: [REGION_OVERLAP] overlaps #3" });
  assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
  assert.deepEqual(rigged.runtime.areas.map((area) => area.plot?.kind), ["home"], "the pen's plot is given back");
  assert.equal(rigged.kept.pen, null);
});

test("the first note cannot be saved: the plot and box are given back and nothing is built", async () => {
  const rigged = rig();
  rigged.failSave.when = () => true;
  const result = await rigged.run(penStep(5));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /could not save the note of your pen/u);
  assert.deepEqual(rigged.runtime.areas.map((area) => area.plot?.kind), ["home"]);
  assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
});

test("a partial build is not ready: the region and the building note stay, and the answer says how far it got", async () => {
  const rigged = rig();
  rigged.runtime.failNext.build_structure = {
    error: buildStructureOutcomes.incomplete(8, "8 cells of the ring", ""),
    effect: () => { for (const cell of NEW_PAIR.ring.slice(0, 8)) rigged.runtime.world.set(keyOf(cell), NEW_PAIR.gates.some((gate) => keyOf(gate) === keyOf(cell)) ? "oak_fence_gate" : "oak_fence"); },
  };
  const result = await rigged.run(penStep(5));
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /8 of 24 ring cells stand.*send pen build again to finish it/u);
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), []);
  assert.deepEqual(rigged.saves.map((save) => save.pen?.state), ["building"]);
});

test("crash after a partial build mends it: the next pen step (whatever size it says: the note's size counts, and the answer names it) builds only the cells that are gone, in the same region", async () => {
  const rigged = rig();
  const stood = new Set<string>();
  standRing(rigged.runtime, SIZE_3_KEPT, (cell, index) => { const gone = index % 3 === 0; if (!gone) stood.add(keyOf(cell)); return gone; });
  const gone = SIZE_3_KEPT.ring.filter((cell) => !stood.has(keyOf(cell)));
  rigged.runtime.areas.push(ownRegion(7, SIZE_3_KEPT));
  rigged.kept.pen = noteOf(SIZE_3_KEPT, "building");
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, inventory: [FENCES(23), GATE()] };
  const result = await rigged.run(penStep(9));
  assert.deepEqual(result, { status: "done", partly: true, built: true, detail: `pen of size 3 built at gate x=0 y=64 z=-1; the gates were not read${KEPT_SIZE_CLAUSE_3}` });
  assert.deepEqual(calls(rigged.runtime, "protect_region"), [], "no second region");
  assert.deepEqual(builtCells(rigged.runtime).map(keyOf).sort(), gone.map(keyOf).sort());
  assert.equal(lastSave(rigged)?.state, "ready");
  assert.equal(lastSave(rigged)?.regionId, 7);
});

test("a building note with no region id: after protect it adopts the bot's own pen region on the box (never a second one), before protect it protects once", async () => {
  const rows: { name: string; regions: ProtectedArea[]; protects: number; regionId: number }[] = [
    { name: "crash after protect", regions: [ownRegion(7, SIZE_5), ownRegion(8, SIZE_5, "farm wheat_seeds"), ownRegion(9, SIZE_5, PEN_LABEL, "Tom")], protects: 0, regionId: 7 },
    { name: "crash before protect", regions: [], protects: 1, regionId: 1 },
  ];
  for (const row of rows) {
    const rigged = rig();
    rigged.runtime.areas.push(...row.regions);
    rigged.kept.pen = noteOf(SIZE_5, "building");
    assert.equal((await rigged.run(penStep(5))).status, "done", row.name);
    assert.equal(calls(rigged.runtime, "protect_region").length, row.protects, row.name);
    assert.equal(builtCells(rigged.runtime).length, 24, row.name);
    assert.equal(lastSave(rigged)?.regionId, row.regionId, row.name);
  }
});

test("a whole ring with a note still building only saves it ready: the next step after a save that failed", async () => {
  const rigged = rig();
  rigged.failSave.when = (pen) => pen?.state === "ready";
  const first = await rigged.run(penStep(5));
  assert.equal(first.status, "done", "a failed save leaves the step done");
  assert.ok(detailOf(first).startsWith(`${NEW_BUILT}; the note of your pen could not be saved`), detailOf(first));
  assert.equal(rigged.kept.pen?.state, "building");
  rigged.failSave.when = null;
  const builds = calls(rigged.runtime, "build_structure").length;
  const second = await rigged.run(penStep(5));
  assert.deepEqual(second, { status: "done", partly: true, built: true, detail: `${NEW_BUILT}; the gates were not read` });
  assert.equal(calls(rigged.runtime, "build_structure").length, builds, "no second build");
  assert.equal(boxProtects(rigged.runtime).length, 1, "no second region");
  assert.equal(rigged.kept.pen?.state, "ready");
  assert.equal(rigged.kept.pen?.regionId, 3);
});

test("a cancel in the middle of the build keeps the region and the building note, and the next step builds the rest", async () => {
  const rigged = rig();
  const place = rigged.runtime.succeedEffects.build_structure!;
  rigged.runtime.succeedEffects.build_structure = (input) => {
    place({ blocks: (input.blocks as unknown[]).slice(0, 8) });
    rigged.controller.abort();
  };
  assert.deepEqual(await rigged.run(penStep(5)), { status: "stopped" });
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), []);
  assert.deepEqual(rigged.saves.map((save) => save.pen?.state), ["building"]);
  rigged.runtime.placesBuiltBlocks();
  const next = new AbortController();
  assert.deepEqual(await rigged.run(penStep(5), { signal: next.signal }), { status: "done", partly: true, built: true, detail: `${NEW_BUILT}; the gates were not read` });
  assert.equal(boxProtects(rigged.runtime).length, 1, "the same region");
  assert.equal((calls(rigged.runtime, "build_structure")[1]!.blocks as unknown[]).length, 16, "only the cells that were not placed");
  assert.equal(lastSave(rigged)?.state, "ready");
});

test("a cancel inside the protect leaves a building note and one region the next step goes on with", async () => {
  const rigged = rig();
  const protect = rigged.runtime.protectRegion.bind(rigged.runtime);
  rigged.runtime.protectRegion = async (request) => {
    const outcome = await protect(request);
    rigged.controller.abort();
    return outcome;
  };
  assert.deepEqual(await rigged.run(penStep(5)), { status: "stopped" });
  assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
  assert.deepEqual(rigged.saves.map((save) => save.pen?.state), ["building"]);
  assert.equal((await rigged.run(penStep(5), { signal: new AbortController().signal })).status, "done");
  assert.equal(rigged.runtime.areas.filter((area) => area.label === PEN_LABEL && area.plot === undefined).length, 1, "the same region");
  assert.equal(lastSave(rigged)?.regionId, 3);
});

test("an unloaded ring is not guessed: the resume says to go there, named by the pen's kind (a sheep row is B10, s12 S2)", async () => {
  for (const animal of [undefined, "sheep"] as const) {
    const rigged = rig();
    rigged.runtime.areas.push(ownRegion(7, SIZE_5));
    rigged.kept.pen = animal === undefined ? noteOf(SIZE_5, "building", 7) : { ...noteOf(SIZE_5, "building", 7), animal };
    rigged.runtime.world.set(keyOf(SIZE_5.ring[2]!), "unloaded");
    const result = await rigged.run(animal === undefined ? penStep(5) : stepSchema.parse({ skill: "pen", do: "build", size: 5, animal }));
    assert.equal(result.status, "failed");
    const named = animal === undefined ? "your pen" : `your ${animal} pen`;
    assert.equal(detailOf(result), `the ring of ${named} at x=0 y=64 z=-1 is not loaded: go there first`);
    assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
  }
});

test("a pen of another dimension is answered, never replaced: release frees it, then a pen is built here", async () => {
  const rigged = rig();
  rigged.kept.pen = { ...noteOf(SIZE_5, "ready", 4), dimension: "minecraft:the_nether" };
  rigged.runtime.areas.push(ownRegion(4, SIZE_5));
  assert.deepEqual(await rigged.run(penStep(5)), { status: "failed", detail: 'your pen at x=0 y=64 z=-1 is in minecraft:the_nether; pen do:"release" frees it' });
  assert.deepEqual(rigged.runtime.submitted, []);
  assert.deepEqual(rigged.saves, []);
  assert.equal((await rigged.run(releaseStep)).status, "done");
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), [{ region_id: 4 }]);
  assert.equal((await rigged.run(penStep(5))).status, "done");
  assert.equal(rigged.kept.pen?.dimension, "minecraft:overworld");
});

test("a ready pen whose ring is gone is mended: the note says building while the fences go in, then ready, in the same region", async () => {
  const rigged = rig();
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", partly: true, detail: `pen mended: 23 fences and the gate put back; the gates were not read` });
  assert.deepEqual(rigged.saves.map((save) => save.pen?.state), ["building", "ready"]);
  assert.deepEqual(calls(rigged.runtime, "protect_region"), [], "the same region, no second one");
  assert.equal(builtCells(rigged.runtime).length, 24);
  assert.equal(lastSave(rigged)?.regionId, 7);
});

test("a ready pen inside the own cube is mended, then released: the pen's own region (42) is the one touched, the cube (41) is never protected, freed or dropped (plan a6 p3 next action)", async () => {
  const rigged = rig();
  rigged.runtime.areas.push(OWN_CUBE, ownRegion(42, PAIR));
  rigged.kept.pen = noteOf(PAIR, "ready", 42);
  assert.equal((await rigged.run(penStep(5))).status, "done");
  assert.deepEqual(calls(rigged.runtime, "protect_region"), [], "mend keeps the pen's region, no second one");
  assert.equal(lastSave(rigged)?.regionId, 42);
  assert.deepEqual(await rigged.run(releaseStep), { status: "done", detail: "released your pen at gate x=0 y=64 z=-1: its fences stay where they are, and you may build another pen" });
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), [{ region_id: 42 }]);
  assert.equal(rigged.kept.pen, null);
  assert.deepEqual(rigged.runtime.areas.map((area) => area.regionId), [41], "the own cube is still there and no other region is left");
});

test("a whole open ready pen only shuts its gate: no build, the note stays ready", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_5);
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  rigged.runtime.openCells.set(keyOf(SIZE_5.gate), true);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `${penWhole()}; gate shut${NO_OTHER_PEN}` });
  assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
  assert.deepEqual(rigged.saves, []);
  assert.equal(rigged.kept.pen?.state, "ready");
});

test("a short of fences names the exact miss and builds nothing; a stone in the ring is named and never dug: from a building or a ready note, the note keeps its state", async () => {
  const gone = SIZE_5.ring.filter((cell, index) => keyOf(cell) !== keyOf(SIZE_5.gate) && index < 8 && index !== 4);
  const stone = SIZE_5.ring.find((cell) => keyOf(cell) !== keyOf(SIZE_5.gate) && !gone.includes(cell))!;
  for (const state of ["building", "ready"] as const) {
    const short = rig([FENCES(3), GATE()]);
    standRing(short.runtime, SIZE_5, (cell) => gone.some((other) => keyOf(other) === keyOf(cell)));
    short.runtime.areas.push(ownRegion(7, SIZE_5));
    short.kept.pen = noteOf(SIZE_5, state, 7);
    assert.deepEqual(await short.run(penStep(5)), { status: "failed", detail: `finishing your size 5 pen takes ${gone.length} fences; you carry 3 fences and 1 fence gates: fetch the miss` }, `${state}: short`);
    assert.deepEqual(calls(short.runtime, "build_structure"), [], `${state}: short`);
    assert.equal(short.kept.pen?.state, state, `${state}: short`);

    const walled = rig();
    standRing(walled.runtime, SIZE_5, (cell) => keyOf(cell) === keyOf(stone));
    walled.runtime.world.set(keyOf(stone), "stone");
    walled.runtime.areas.push(ownRegion(7, SIZE_5));
    walled.kept.pen = noteOf(SIZE_5, state, 7);
    const result = await walled.run(penStep(5));
    assert.equal(result.status, "failed", `${state}: stone`);
    assert.match(detailOf(result), new RegExp(`ring cell x=${stone.x} y=${stone.y} z=${stone.z} holds stone`, "u"), `${state}: stone named by its coordinates`);
    assert.equal(walled.runtime.world.get(keyOf(stone)), "stone", `${state}: never dug`);
    assert.ok(!builtCells(walled.runtime).some((cell) => keyOf(cell) === keyOf(stone)), `${state}: stone not built over`);
    assert.equal(walled.kept.pen?.state, state, `${state}: stone`);
  }
});

test("pen again at a half pen mends it: the six gone cells are built, then the gate is shut from outside", async () => {
  const rigged = rig();
  const gone = SIZE_5.ring.filter((cell, index) => index < 6 && keyOf(cell) !== keyOf(SIZE_5.gate));
  standRing(rigged.runtime, SIZE_5, (cell) => gone.some((other) => keyOf(other) === keyOf(cell)));
  rigged.runtime.openCells.set(keyOf(SIZE_5.gate), true);
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `pen mended: ${gone.length} fences put back; gate shut` });
  assert.deepEqual(builtCells(rigged.runtime).map(keyOf).sort(), gone.map(keyOf).sort());
  assert.deepEqual(rigged.runtime.submitted.map((call) => call.tool), ["build_structure", "navigate", "use_gate"]);
  assert.deepEqual(calls(rigged.runtime, "use_gate"), [{ x: 0, y: 64, z: -1, open: false }]);
  assert.equal(rigged.kept.pen?.state, "ready");
});

test("a refused use_gate fails the step with its text, and is not retried", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_5);
  rigged.runtime.openCells.set(keyOf(SIZE_5.gate), true);
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  const refusal = useGateOutcomes.outOfReach(SIZE_5.gate, 7);
  rigged.runtime.failNext.use_gate = { error: refusal };
  assert.deepEqual(await rigged.run(penStep(5)), { status: "failed", detail: `${penWhole()}; the gates of your pen could not be shut: ${refusal}` });
  assert.equal(calls(rigged.runtime, "use_gate").length, 1, "no retry");
});

test("a closed gate on a whole ready pen is said shut, with nothing done", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_5);
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  rigged.runtime.openCells.set(keyOf(SIZE_5.gate), false);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `${penWhole()}; gate shut${NO_OTHER_PEN}` });
  assert.deepEqual(rigged.runtime.submitted, []);
});

test("a ready pen with its gate cell empty gets the gate back and nothing else", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_5, (cell) => keyOf(cell) === keyOf(SIZE_5.gate));
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", partly: true, detail: `pen mended: the gate put back; the gates were not read` });
  assert.deepEqual(builtCells(rigged.runtime), [{ x: 0, y: 64, z: -1, block_name: "oak_fence_gate", facing: "north" }]);
});

test("a mend with the gate cell empty and short of fences names the fences without the gate in their count", async () => {
  const rigged = rig([FENCES(1), GATE(1)]);
  const gone = SIZE_5.ring.filter((cell, index) => keyOf(cell) !== keyOf(SIZE_5.gate) && index < 4);
  standRing(rigged.runtime, SIZE_5, (cell) => keyOf(cell) === keyOf(SIZE_5.gate) || gone.some((other) => keyOf(other) === keyOf(cell)));
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "failed", detail: `finishing your size 5 pen takes ${gone.length} fences and 1 fence gate; you carry 1 fences and 1 fence gates: fetch the miss` });
  assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
  assert.equal(rigged.kept.pen?.state, "ready");
});

test("a mend is in reach at 48 blocks and refused at 49, for a ready and a building note: nothing is done when refused", async () => {
  for (const state of ["ready", "building"] as const) {
    const near = rig([FENCES(23), GATE()], { position: at(0, 64, 47) });
    standRing(near.runtime, SIZE_5);
    near.runtime.areas.push(ownRegion(7, SIZE_5));
    near.kept.pen = noteOf(SIZE_5, state, 7);
    assert.doesNotMatch(detailOf(await near.run(penStep(5))), /blocks away/, `${state} at 48`);

    const far = rig([FENCES(23), GATE()], { position: at(0, 64, 48) });
    standRing(far.runtime, SIZE_5);
    far.runtime.areas.push(ownRegion(7, SIZE_5));
    far.kept.pen = noteOf(SIZE_5, state, 7);
    assert.deepEqual(await far.run(penStep(5)), { status: "failed", detail: "your pen at x=0 y=64 z=-1 is 49 blocks away: go there first" }, `${state} at 49`);
    assert.deepEqual(far.runtime.submitted, [], `${state} at 49`);
    assert.deepEqual(far.saves, [], `${state} at 49`);
  }
});

test("a build of another size on a known pen that is refused for its distance keeps the refusal, with no clause and nothing done", async () => {
  const far = rig([FENCES(23), GATE()], { position: at(0, 64, 48) });
  standRing(far.runtime, SIZE_3_KEPT);
  far.runtime.areas.push(ownRegion(7, SIZE_3_KEPT));
  far.kept.pen = noteOf(SIZE_3_KEPT, "ready", 7);
  assert.deepEqual(await far.run(penStep(5)), { status: "failed", detail: "your pen at x=0 y=64 z=-1 is 49 blocks away: go there first" });
  assert.deepEqual(far.runtime.submitted, []);
  assert.deepEqual(far.saves, []);
});

test("an abort inside the mend of another size stops it: the answer is stopped, with no clause and no use_gate", async () => {
  const rigged = rig([FENCES(23), GATE()], { position: SIZE_3_KEPT.gate });
  standRing(rigged.runtime, SIZE_3_KEPT);
  rigged.runtime.openCells.set(keyOf(SIZE_3_KEPT.gate), true);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3_KEPT));
  rigged.kept.pen = noteOf(SIZE_3_KEPT, "ready", 7);
  rigged.runtime.succeedEffects.navigate = () => rigged.controller.abort();
  assert.deepEqual(await rigged.run(penStep(5)), { status: "stopped" });
  assert.deepEqual(calls(rigged.runtime, "use_gate"), []);
});

test("an abort inside the walk to the gate stops the mend: no use_gate follows", async () => {
  const rigged = rig([FENCES(23), GATE()], { position: SIZE_5.gate });
  standRing(rigged.runtime, SIZE_5);
  rigged.runtime.openCells.set(keyOf(SIZE_5.gate), true);
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  rigged.runtime.succeedEffects.navigate = () => rigged.controller.abort();
  assert.equal((await rigged.run(penStep(5))).status, "stopped");
  assert.deepEqual(calls(rigged.runtime, "use_gate"), []);
});

test("the bot in the gate's cell steps out first: the walk to the cell behind the gate comes before use_gate", async () => {
  const rigged = rig([FENCES(23), GATE()], { position: SIZE_5.gate });
  standRing(rigged.runtime, SIZE_5);
  rigged.runtime.openCells.set(keyOf(SIZE_5.gate), true);
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `${penWhole()}; gate shut${NO_OTHER_PEN}` });
  assert.deepEqual(rigged.runtime.submitted.map((call) => call.tool), ["navigate", "use_gate"]);
  assert.deepEqual(calls(rigged.runtime, "navigate")[0], { x: 0, y: 64, z: 0, range: 0 }, "the cell behind the gate, facing north");
});

test("an older runtime's ring read: no open on the gate is not shut by a guess, and the whole pen is said whole", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_5);
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", partly: true, detail: `${penWhole()}; the gates were not read${NO_OTHER_PEN}` });
  assert.deepEqual(rigged.runtime.submitted, []);
});

test("a build of another size on a ready pen says the size the pen keeps: a whole pen with its gate shut", async () => {
  const rigged = rig([FENCES(23), GATE()], { position: SIZE_3_KEPT.gate });
  standRing(rigged.runtime, SIZE_3_KEPT);
  rigged.runtime.openCells.set(keyOf(SIZE_3_KEPT.gate), true);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3_KEPT));
  rigged.kept.pen = noteOf(SIZE_3_KEPT, "ready", 7);
  // The size asked does not stand and the clause names the step to it: not whole (the pen's own size is, below).
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", detail: `${penWhole()}; gate shut${NO_OTHER_PEN}${KEPT_SIZE_CLAUSE_3}` });
  assert.equal(rigged.kept.pen?.size, 3, "the note keeps its size 3");
});

test("a build of the pen's own size on a ready pen keeps the old answer: no clause", async () => {
  const rigged = rig([FENCES(23), GATE()], { position: SIZE_5.gate });
  standRing(rigged.runtime, SIZE_5);
  rigged.runtime.openCells.set(keyOf(SIZE_5.gate), true);
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `${penWhole()}; gate shut${NO_OTHER_PEN}` });
});

test("a build of another size on a ready pen whose ring is gone says the size the pen keeps, after the mend, and the note keeps its size", async () => {
  const rows = [
    { plan: SIZE_3_KEPT, kept: 3, build: 5, fences: 15, clause: KEPT_SIZE_CLAUSE_3 },
    { plan: SIZE_4_KEPT, kept: 4, build: 6, fences: 19, clause: KEPT_SIZE_CLAUSE_4 },
  ];
  for (const row of rows) {
    const rigged = rig();
    rigged.runtime.areas.push(ownRegion(7, row.plan));
    rigged.kept.pen = noteOf(row.plan, "ready", 7);
    assert.deepEqual(await rigged.run(penStep(row.build)), { status: "done", partly: true, detail: `pen mended: ${row.fences} fences and the gate put back; the gates were not read${row.clause}` }, `size ${row.kept} kept`);
    assert.equal(lastSave(rigged)?.size, row.kept, `size ${row.kept} kept`);
    assert.equal(lastSave(rigged)?.regionId, 7, `size ${row.kept} kept`);
  }
});

test("a build of another size on a ready pen whose gate is unread says the size the pen keeps", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_3_KEPT);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3_KEPT));
  rigged.kept.pen = noteOf(SIZE_3_KEPT, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", partly: true, detail: `${penWhole()}; the gates were not read${NO_OTHER_PEN}${KEPT_SIZE_CLAUSE_3}` });
});

test("L2: a bring from a size 3 note gets the lead rule's own refusal text, and the note keeps nothing", async () => {
  const rigged = rig();
  standRing(rigged.runtime, SIZE_3_KEPT);
  rigged.runtime.areas.push(ownRegion(7, SIZE_3_KEPT));
  rigged.kept.pen = noteOf(SIZE_3_KEPT, "ready", 7);
  const tooSmall = leadAnimalsOutcomes.penTooSmall(3, 3);
  rigged.runtime.failNext.lead_animals = { error: tooSmall, result: refusedLead(tooSmall, null) };
  assert.deepEqual(await rigged.run(bringStep()), { status: "failed", detail: tooSmall });
  assert.equal(calls(rigged.runtime, "lead_animals").length, 1, "the lead was tried once");
  assert.deepEqual(rigged.saves, []);
});

test("release_area refuses the pen's own plot, and pen do:release then frees that plot (plan 2026-12-21-land-plots-w2 Task 12)", async () => {
  const rigged = rig();
  rigged.kept.pen = noteOf(SIZE_5, "ready", 4);
  rigged.runtime.areas.push({ ...ownRegion(4, SIZE_5), plot: { kind: "pen", centre: { x: 0, y: 64, z: 0 } }, landId: 5 });
  assert.deepEqual(await rigged.run(stepSchema.parse({ skill: "release_area", area: 4 })), { status: "failed", detail: `area #4 is part of your land: it is given back with its build, your pen for any kind at gate ${cellText(rigged.kept.pen!.gate)}: pen do:"release"` });
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), []);
  assert.equal(rigged.runtime.areas.length, 1, "the pen's plot is still protected");
  assert.equal((await rigged.run(releaseStep)).status, "done");
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), [{ region_id: 4 }]);
  assert.equal(rigged.runtime.areas.length, 0);
});

test("L3: release frees a size 3 note, its old ring stays, and the next build makes a size 5 pen at the gate the chooser picks with that ring standing", async () => {
  const rigged = rig();
  standRing(rigged.runtime, OLD_WEST);
  rigged.runtime.areas.push(ownRegion(7, OLD_WEST));
  rigged.kept.pen = noteOf(OLD_WEST, "ready", 7);
  assert.deepEqual(await rigged.run(releaseStep), { status: "done", detail: "released your pen at gate x=-15 y=64 z=0: its fences stay where they are, and you may build another pen" });
  assert.equal(rigged.kept.pen, null);
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), [{ region_id: 7 }]);
  for (const cell of OLD_WEST.ring) assert.equal(rigged.runtime.world.get(keyOf(cell)), OLD_WEST.gates.some((gate) => keyOf(gate) === keyOf(cell)) ? "oak_fence_gate" : "oak_fence", `old ring cell ${keyOf(cell)} stays`);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", partly: true, built: true, detail: `pen of size 5 built at gate x=0 y=64 z=-15; the gates were not read` });
  assert.deepEqual(boxProtects(rigged.runtime), [fenceBox({ min: at(-3, 63, -21), max: at(3, 65, -15) })]);
  const oldRing = new Set(OLD_WEST.ring.map(keyOf));
  assert.deepEqual(builtCells(rigged.runtime).filter((cell) => oldRing.has(keyOf(cell))), [], "the new pen builds on no cell of the old ring");
  assert.equal(lastSave(rigged)?.size, 5);
  assert.equal(lastSave(rigged)?.state, "ready");
});

test("L5: release of a size 3 pen whose old ring takes the only room: a size 5 build is refused with the fit text, and nothing is protected, saved or placed", async () => {
  const westGround = { minX: -22, maxX: -14, minZ: -4, maxZ: 4 };
  const rigged = rig();
  grassPatch(rigged, westGround, []);
  standRing(rigged.runtime, OLD_WEST);
  rigged.runtime.areas.push(ownRegion(7, OLD_WEST));
  rigged.kept.pen = noteOf(OLD_WEST, "ready", 7);
  assert.equal((await rigged.run(releaseStep)).status, "done");
  assert.equal(beforeRoomLine(await rigged.run(penStep(5))), groundRefusal(5, "none"));
  assert.deepEqual(boxProtects(rigged.runtime), []);
  assert.deepEqual(calls(rigged.runtime, "build_structure"), []);
  assert.equal(rigged.kept.pen, null);
  assert.deepEqual(rigged.runtime.areas.map((area) => area.plot?.kind), ["home"]);
  const freed = rig();
  grassPatch(freed, westGround, []);
  freed.runtime.areas.push(ownRegion(7, OLD_WEST));
  freed.kept.pen = noteOf(OLD_WEST, "ready", 7);
  assert.equal((await freed.run(releaseStep)).status, "done", "control: the same ground, the old ring gone");
  assert.deepEqual(await freed.run(penStep(5)), { status: "done", partly: true, built: true, detail: `${NEW_BUILT}; the gates were not read` }, "control: with no ring the size 5 site is the ground");
});

test("a moved home is answered, with the way out", async () => {
  const moved: HomeRecord = { ...HOME, door: at(30, 64, -1), min: at(28, 63, -1), max: at(32, 68, 3), house: { ...HOME.house, door: at(30, 64, -1) } };
  const rigged = rig([FENCES(23), GATE()], { home: moved, position: at(30, 64, -1) });
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "failed", detail: 'your pen at x=0 y=64 z=-1 is 30 blocks from your home; pen do:"release" frees it' });
  rigged.kept.pen = noteOf(SIZE_5, "building", 7);
  assert.equal(detailOf(await rigged.run(penStep(5))), 'your pen at x=0 y=64 z=-1 is 30 blocks from your home; pen do:"release" frees it');
  assert.deepEqual(calls(rigged.runtime, "protect_region"), []);
});

test("release then build anew: the region goes, the note goes, a new pen gets a new region", async () => {
  const rigged = rig([FENCES(44), GATE(4)]);
  assert.equal((await rigged.run(penStep(5))).status, "done");
  assert.deepEqual(await rigged.run(releaseStep), { status: "done", detail: "released your pen at gate x=-15 y=64 z=0: its fences stay where they are, and you may build another pen" });
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), [{ region_id: 3 }, { region_id: 2 }]);
  assert.equal(rigged.kept.pen, null);
  assert.equal((await rigged.run(penStep(5))).status, "done");
  assert.equal(lastSave(rigged)?.regionId, 5);
  assert.deepEqual(rigged.runtime.areas.map((area) => [area.regionId, area.plot?.kind]), [[1, "home"], [4, "pen"], [5, undefined]]);
});

test("release: no pen is refused; a region already gone, and a building pen with no region id (freed on its box), both drop the note", async () => {
  const none = rig();
  assert.deepEqual(await none.run(releaseStep), { status: "failed", detail: "you have no pen for any kind to release" });
  const rows: { name: string; pen: KnownPen; regions: ProtectedArea[]; freed: number[] }[] = [
    { name: "region already gone", pen: noteOf(SIZE_5, "ready", 9), regions: [], freed: [] },
    { name: "building, no region id", pen: noteOf(SIZE_5, "building"), regions: [ownRegion(7, SIZE_5)], freed: [7] },
  ];
  for (const row of rows) {
    const rigged = rig();
    rigged.runtime.areas.push(...row.regions);
    rigged.kept.pen = row.pen;
    assert.equal((await rigged.run(releaseStep)).status, "done", row.name);
    assert.deepEqual(calls(rigged.runtime, "unprotect_region").map((input) => input.region_id), row.freed, row.name);
    assert.equal(rigged.kept.pen, null, row.name);
  }
});

test("a stale region id is never released: another region, or the bot's own on another box, keeps its protection", async () => {
  const rigged = rig();
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  rigged.runtime.areas.push({ regionId: 7, label: "house", owner: "Tom", min: at(100, 0, 100), max: at(110, 120, 110) });
  assert.equal((await rigged.run(releaseStep)).status, "done");
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), []);
  assert.deepEqual(rigged.runtime.areas.map((area) => area.regionId), [7]);
  assert.equal(rigged.kept.pen, null);
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  rigged.runtime.areas.splice(0, 1, { regionId: 7, label: "farm wheat_seeds", owner: "self", min: at(100, 0, 100), max: at(110, 120, 110) });
  assert.equal((await rigged.run(releaseStep)).status, "done");
  assert.deepEqual(calls(rigged.runtime, "unprotect_region"), []);
});

test("release whose note cannot be dropped says so and works again on the next try", async () => {
  const rigged = rig();
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.failSave.when = () => true;
  const first = await rigged.run(releaseStep);
  assert.equal(first.status, "failed");
  assert.match(detailOf(first), /could not save.*pen do:"release" again/u);
  rigged.failSave.when = null;
  assert.equal((await rigged.run(releaseStep)).status, "done");
  assert.equal(rigged.kept.pen, null);
});

const house: KnownPlace = { name: "hut", detail: "a temporary house", own: true, house: { size: "small", style: "medieval", door: at(20, 64, 2), facing: "north", materials: { wall: "dirt", roof: "dirt" } } };
const NO_HOUSE = "you have no house; a pen is built by a house";

/** The own houses the agent lists for these places and this home: the home's house is always among them (`step-runner.ts` `ownHouses`), so no home and no house go together. */
const houses = (places: KnownPlace[], home: HomeRecord | null) => ({ home: () => home, ownHouses: () => ownHousesOf(places, home) });

test("no house: build refused with no protect_area, before the home's own text", async () => {
  const rigged = rig([FENCES(23), GATE()], { home: null });
  assert.deepEqual(await rigged.run(penStep(5), houses([], null)), { status: "failed", detail: NO_HOUSE });
  assert.deepEqual(rigged.runtime.submitted, []);
  assert.deepEqual(rigged.saves, []);
});

test("a shelter only: refused with the house text", async () => {
  const rigged = rig([FENCES(23), GATE()], { home: null });
  assert.equal(detailOf(await rigged.run(penStep(5), houses([{ name: "shelter", detail: "dug shelter" }], null))), NO_HOUSE);
  assert.deepEqual(rigged.runtime.submitted, []);
});

test("an own house but no home yet: the home's text, then a house of dirt with a home builds", async () => {
  const noHome = rig([FENCES(23), GATE()], { home: null });
  assert.equal(detailOf(await noHome.run(penStep(5), houses([house], null))), "you have no home: build one or set_home first");
  const rigged = rig();
  assert.equal((await rigged.run(penStep(5), houses([house], HOME))).status, "done");
});

test("the house lost after the pen: the ready pen is still answered, a building one is refused, release runs", async () => {
  const rigged = rig([FENCES(23), GATE()], { home: null });
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  assert.equal(detailOf(await rigged.run(penStep(5), houses([], null))), "you have no home: build one or set_home first");
  rigged.kept.pen = noteOf(SIZE_5, "building", 7);
  assert.equal(detailOf(await rigged.run(penStep(5), houses([], null))), NO_HOUSE);
  assert.deepEqual(rigged.runtime.submitted, []);
  assert.equal((await rigged.run(releaseStep, houses([], null))).status, "done");
  const mend = rig();
  mend.runtime.areas.push(ownRegion(7, SIZE_5));
  mend.kept.pen = noteOf(SIZE_5, "ready", 7);
  assert.equal(detailOf(await mend.run(penStep(5), { ownHouses: () => [] })), `pen mended: 23 fences and the gate put back; the gates were not read`, "a ready pen needs no house check");
});

test("a whole open two-gate pen shuts both gates, each from the cell outside it", async () => {
  const rigged = rig();
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  for (const gate of PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), true);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `${penWhole()}; gate shut${NO_OTHER_PEN}` });
  const [first] = PAIR.gates;
  assert.deepEqual(calls(rigged.runtime, "navigate"), [{ x: first!.x, y: first!.y, z: first!.z + 1, range: 0 }], "one walk, to the cell behind the first gate");
  assert.deepEqual(calls(rigged.runtime, "use_gate"), PAIR.gates.map((gate) => ({ x: gate.x, y: gate.y, z: gate.z, open: false })));
});

test("a whole two-gate pen with one gate shut shuts only the open gate", async () => {
  const rigged = rig();
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  rigged.runtime.openCells.set(keyOf(PAIR.gates[0]!), false);
  rigged.runtime.openCells.set(keyOf(PAIR.gates[1]!), true);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `${penWhole()}; gate shut${NO_OTHER_PEN}` });
  assert.deepEqual(calls(rigged.runtime, "use_gate"), [{ x: PAIR.gates[1]!.x, y: PAIR.gates[1]!.y, z: PAIR.gates[1]!.z, open: false }]);
});

test("a gate the walk out left open (read shut before the walk) is read again after it and shut too", async () => {
  // A route opens a gate it passes and does not walk back to close it when the bot is out of reach (`opened-passages.ts`),
  // so the read taken before the walk is stale for that gate (review M1).
  const rigged = rig();
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  rigged.runtime.openCells.set(keyOf(PAIR.gates[0]!), true);
  rigged.runtime.openCells.set(keyOf(PAIR.gates[1]!), false);
  rigged.runtime.succeedEffects.navigate = () => rigged.runtime.openCells.set(keyOf(PAIR.gates[1]!), true);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `${penWhole()}; gate shut${NO_OTHER_PEN}` });
  assert.deepEqual(calls(rigged.runtime, "use_gate"), PAIR.gates.map((gate) => ({ x: gate.x, y: gate.y, z: gate.z, open: false })));
});

test("a pen whose gates all read shut walks nowhere and reads the gates once", async () => {
  const rigged = rig();
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  for (const gate of PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), false);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `${penWhole()}; gate shut${NO_OTHER_PEN}` });
  assert.deepEqual(rigged.runtime.submitted.map((call) => call.tool), []);
  assert.equal(gateReads(rigged.runtime), 1, "the second read is for after a walk only");
});

test("a walk out of the pen that is refused fails the step with its text: one read after the refusal, no use_gate", async () => {
  const rigged = rig([FENCES(23), GATE(2)], { position: at(0, 64, -4) });
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  for (const gate of PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), true);
  rigged.runtime.failNext.navigate = { error: "no route to the cell behind the gate" };
  assert.deepEqual(await rigged.run(penStep(5)), { status: "failed", detail: `${penWhole()}; the gates of your pen could not be shut: no route to the cell behind the gate` });
  assert.deepEqual(calls(rigged.runtime, "use_gate"), []);
  assert.equal(gateReads(rigged.runtime), 2, "one read after the refused walk: the gates say whether the pen is shut (plan 2026-12-21-level6-c-review-fixes Task 3, S1)");
});

test("a gate that reads unknown after the walk is left as it is and the pen is not said shut", async () => {
  const rigged = rig();
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  for (const gate of PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), true);
  rigged.runtime.succeedEffects.navigate = () => rigged.runtime.openCells.delete(keyOf(PAIR.gates[1]!));
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", partly: true, detail: `${penWhole()}; the gates were not read${NO_OTHER_PEN}` });
  assert.deepEqual(calls(rigged.runtime, "use_gate"), [{ x: PAIR.gates[0]!.x, y: PAIR.gates[0]!.y, z: PAIR.gates[0]!.z, open: false }]);
});

test("a gate that reads shut after the walk (shut meanwhile) is not used again", async () => {
  const rigged = rig();
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  for (const gate of PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), true);
  rigged.runtime.succeedEffects.navigate = () => rigged.runtime.openCells.set(keyOf(PAIR.gates[0]!), false);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `${penWhole()}; gate shut${NO_OTHER_PEN}` });
  assert.deepEqual(calls(rigged.runtime, "use_gate"), [{ x: PAIR.gates[1]!.x, y: PAIR.gates[1]!.y, z: PAIR.gates[1]!.z, open: false }]);
});

test("a second gate that refuses the shut is named by its refusal, and the step is not retried", async () => {
  const rigged = rig();
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  rigged.runtime.openCells.set(keyOf(PAIR.gates[0]!), false);
  rigged.runtime.openCells.set(keyOf(PAIR.gates[1]!), true);
  const refusal = useGateOutcomes.outOfReach(PAIR.gates[1]!, 7);
  rigged.runtime.failNext.use_gate = { error: refusal };
  assert.deepEqual(await rigged.run(penStep(5)), { status: "failed", detail: `${penWhole()}; the gates of your pen could not be shut: ${refusal}` });
  assert.equal(calls(rigged.runtime, "use_gate").length, 1, "no retry");
});

test("a pen half shut by a refused second shut is shut by the next pen step", async () => {
  const rigged = rig();
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  rigged.runtime.openCells.set(keyOf(PAIR.gates[0]!), false);
  rigged.runtime.openCells.set(keyOf(PAIR.gates[1]!), true);
  rigged.runtime.failNext.use_gate = { error: useGateOutcomes.outOfReach(PAIR.gates[1]!, 7) };
  assert.equal((await rigged.run(penStep(5))).status, "failed", "the half-shut state");
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, detail: `${penWhole()}; gate shut${NO_OTHER_PEN}` }, "the next step finishes the shut");
});

test("a building two-gate note resumed: the build finishes, then both gates are shut from outside", async () => {
  const rigged = rig();
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("building", 7);
  for (const gate of PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), true);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", whole: true, built: true, detail: `pen of size 5 built at gate x=0 y=64 z=-1; gate shut` });
  assert.deepEqual(rigged.runtime.submitted.map((call) => call.tool), ["build_structure", "navigate", "use_gate", "use_gate"]);
  assert.equal(builtCells(rigged.runtime).length, 24);
});

test("a ready two-gate pen whose second gate is gone gets that gate back and nothing else", async () => {
  const rigged = rig();
  standRing(rigged.runtime, PAIR, (cell) => keyOf(cell) === keyOf(PAIR.gates[1]!));
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", partly: true, detail: `pen mended: the gate put back; the gates were not read` });
  assert.deepEqual(builtCells(rigged.runtime), [{ ...PAIR.gates[1]!, block_name: "oak_fence_gate", facing: "north" }]);
  assert.equal(lastSave(rigged)?.state, "ready");
});

test("a ready two-gate pen that lost both gates and some fences: the mend names the fences and the gates", async () => {
  const rigged = rig();
  const isGate = (cell: Position) => PAIR.gates.some((gate) => keyOf(gate) === keyOf(cell));
  const lost = PAIR.ring.filter((cell, index) => index < 3 || isGate(cell));
  const fences = lost.filter((cell) => !isGate(cell)).length;
  standRing(rigged.runtime, PAIR, (cell) => lost.some((other) => keyOf(other) === keyOf(cell)));
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", partly: true, detail: `pen mended: ${fences} fences and the gates put back; the gates were not read` });
  assert.equal(builtCells(rigged.runtime).length, lost.length);
});

test("an old one-gate note mends with one gate: its second gate cell gets a fence, and the bill is one gate", async () => {
  const rigged = rig([FENCES(23), GATE(1)]);
  rigged.runtime.areas.push(ownRegion(7, SIZE_5));
  rigged.kept.pen = noteOf(SIZE_5, "ready", 7);
  assert.deepEqual(await rigged.run(penStep(5)), { status: "done", partly: true, detail: `pen mended: 23 fences and the gate put back; the gates were not read` });
  assert.deepEqual(builtCells(rigged.runtime).filter((cell) => keyOf(cell) === keyOf(PAIR.gates[1]!)), [{ ...PAIR.gates[1]!, block_name: "oak_fence" }]);
});

const cullStep = (animal: string, keep?: number) => stepSchema.parse({ skill: "pen", do: "cull", animal, ...(keep !== undefined && { keep }) });

/**
 * A ready two-gate pen of the bot's own, its ring standing, both gates reading shut, with `adults` grown cows and `young` young inside,
 * the bot at its gate. A `use_gate` that succeeds leaves the gate asked in the asked state (facts `animal-pen-and-gate.md`, "Gate answer": the use
 * toggles and the call settles `succeeded` once the block update arrives; a refusal is `failNext`, not this hook).
 */
function culling(adults: number, young = 0): Rig {
  const rigged = rig();
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  rigged.runtime.animalsRead = cowsRead(adults, young);
  for (const gate of PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), false);
  rigged.runtime.succeedEffects.use_gate = (input) => rigged.runtime.openCells.set(keyOf(input as unknown as Position), input.open === true);
  return rigged;
}

const GATES_SHUT = "the gates of your pen read shut";
const GATES_NOT_CHECKED = "the gates of your pen were not checked: stopped; pen build checks and shuts them";

/**
 * The hunt leaves `gates` of the pen open, added to what `huntLeaves` armed: a route opens a gate it passes and does not walk back to close it
 * (`src/navigation/execution/opened-passages.ts`, facts `animal-pen-and-gate.md` "Walking in is the weak moment"). `also` runs after, in the same hunt.
 */
function huntOpensGates(rigged: Rig, gates: readonly Position[] = PAIR.gates, also: () => void = () => undefined): void {
  const armed = rigged.runtime.succeedNext.collect_mob_drop!;
  rigged.runtime.succeedNext.collect_mob_drop = { ...armed, effect: () => {
    armed.effect?.();
    for (const gate of gates) rigged.runtime.openCells.set(keyOf(gate), true);
    also();
  } };
}

/**
 * The hunt's answer as the runtime gives it (`HuntMobResult.hunt`, its `cull` built by the runtime's own `cullEvidenceSchema`,
 * `src/actions/hunt-mob/contract.ts`): the call's `asked` kills and `keep`, the kills made, the end (a done hunt ends on one
 * of the three words, a failed one on none) and the gains; the animals it leaves are what the next read shows.
 */
function huntLeaves(rigged: Rig, hunt: { kills: number; gains: readonly { item: string; count: number }[]; keep: number; asked: number; end?: "max_kills" | "keep_adults" | "inventory_full" }, left: AnimalsRead, status: "succeeded" | "partial" | "failed" = "succeeded", error = ""): void {
  const grownLeft = left.groups.filter((group) => group.name === "cow" && group.age === "adult").reduce((sum, group) => sum + group.inside, 0);
  const cull = cullEvidenceSchema.parse({ maxKills: hunt.asked, regionId: 7, keepAdults: hunt.keep, end: status === "succeeded" ? hunt.end ?? "max_kills" : null, grownLeft, gains: hunt.gains });
  const result = { status, hunt: { mob: "cow", kills: hunt.kills, cull } };
  const effect = () => { rigged.runtime.animalsRead = left; };
  if (status === "succeeded") rigged.runtime.succeedNext.collect_mob_drop = { result, effect };
  else rigged.runtime.failNext.collect_mob_drop = { error, result, effect, ...(status === "partial" && { status }) };
}

test("the cull step takes an animal and a keep of 0 to 64; build and release take no keep", () => {
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "cull", animal: "cow", keep: 2 }), { skill: "pen", do: "cull", animal: "cow", keep: 2 });
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "cull", animal: "cow", keep: 0 }), { skill: "pen", do: "cull", animal: "cow", keep: 0 });
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "cull", animal: "cow", keep: 64 }), { skill: "pen", do: "cull", animal: "cow", keep: 64 });
  assert.equal(stepSchema.safeParse({ skill: "pen", do: "cull", animal: "cow" }).success, true, "no keep parses: the step answers it, the number is the model's");
  for (const bad of [{ keep: 65 }, { keep: -1 }, { keep: 2.5 }, { animal: undefined, keep: 2 }, { animal: "Cow", keep: 2 }, { animal: "minecraft:cow", keep: 2 }, { keep: 2, size: 3 }]) {
    assert.equal(stepSchema.safeParse({ skill: "pen", do: "cull", animal: "cow", ...bad }).success, false, JSON.stringify(bad));
  }
  for (const bad of [{ do: "build", size: 5, keep: 1 }, { do: "release", keep: 1 }]) {
    assert.equal(stepSchema.safeParse({ skill: "pen", ...bad }).success, false, JSON.stringify(bad));
  }
});

test("cull 5 keep 2 kills 3: one hunt of the kind in the pen's own region, no drop, the answer from a fresh census", async () => {
  const rigged = culling(5, 1);
  huntLeaves(rigged, { kills: 3, gains: [{ item: "beef", count: 5 }, { item: "leather", count: 2 }], keep: 2, asked: 3 }, cowsRead(2, 1));
  const progress: string[] = [];
  const result = await rigged.run(cullStep("cow", 2), { progress: (fact) => progress.push(fact) });
  assert.deepEqual(result, { status: "done", detail: `culled 3 cow, got 5 beef, 2 leather; 2 grown and 1 young left; ${GATES_SHUT}` });
  assert.deepEqual(progress, ["culling my cow in my pen down to 2"], "the progress is the bot's own voice: its pen is `my`, never `your`");
  assert.deepEqual(calls(rigged.runtime, "collect_mob_drop"), [{ mob_name: "cow", region_id: 7, max_kills: 3, keep_adults: 2 }], "the exact input: no drop_name, no count, no within");
});

test("keep 0 culls all grown: every grown one is the kill bound and the floor is 0", async () => {
  const rigged = culling(4, 2);
  huntLeaves(rigged, { kills: 4, gains: [{ item: "beef", count: 4 }], keep: 0, asked: 4 }, cowsRead(0, 2));
  assert.deepEqual(await rigged.run(cullStep("cow", 0)), { status: "done", detail: `culled 4 cow, got 4 beef; 0 grown and 2 young left; ${GATES_SHUT}` });
  assert.deepEqual(calls(rigged.runtime, "collect_mob_drop"), [{ mob_name: "cow", region_id: 7, max_kills: 4, keep_adults: 0 }]);
});

test("nothing to cull is answered and nothing is hunted: a keep at or above the grown count, only young, or grown ones of another kind (young are left)", async () => {
  const sheep: AnimalsRead = { loaded: true, groups: [{ name: "sheep", age: "adult", inside: 4, near: 0 }] };
  const cases: { adults: number; young: number; keep: number; read?: AnimalsRead }[] = [
    { adults: 2, young: 1, keep: 2 }, { adults: 2, young: 1, keep: 3 }, { adults: 2, young: 1, keep: 64 },
    { adults: 0, young: 3, keep: 0 }, { adults: 0, young: 0, keep: 0, read: sheep },
  ];
  for (const { adults, young, keep, read } of cases) {
    const rigged = culling(adults, young);
    if (read !== undefined) rigged.runtime.animalsRead = read;
    assert.deepEqual(await rigged.run(cullStep("cow", keep)), { status: "done", detail: `you have ${adults} grown cow in your pen; keep ${keep} leaves none to cull` }, JSON.stringify({ adults, young, keep, other: read !== undefined }));
    assert.deepEqual(calls(rigged.runtime, "collect_mob_drop"), [], "no hunt");
  }
});

test("one grown above keep is one kill", async () => {
  const one = culling(2, 1);
  huntLeaves(one, { kills: 1, gains: [], keep: 1, asked: 1 }, cowsRead(1, 1));
  assert.deepEqual(await one.run(cullStep("cow", 1)), { status: "done", detail: `culled 1 cow, got nothing; 1 grown and 1 young left; ${GATES_SHUT}` });
  assert.deepEqual(calls(one.runtime, "collect_mob_drop"), [{ mob_name: "cow", region_id: 7, max_kills: 1, keep_adults: 1 }], "2 grown, keep 1: one kill");
});

test("more than 64 to cull: one hunt of 64 kills, the census after says what stands", async () => {
  const rigged = culling(70);
  huntLeaves(rigged, { kills: 64, gains: [{ item: "beef", count: 64 }], keep: 0, asked: 64 }, cowsRead(6));
  assert.deepEqual(await rigged.run(cullStep("cow", 0)), { status: "done", detail: `culled 64 cow, got 64 beef; 6 grown and 0 young left; ${GATES_SHUT}` });
  assert.deepEqual(calls(rigged.runtime, "collect_mob_drop"), [{ mob_name: "cow", region_id: 7, max_kills: 64, keep_adults: 0 }]);
  const exact = culling(64);
  huntLeaves(exact, { kills: 64, gains: [], keep: 0, asked: 64 }, cowsRead(0));
  await exact.run(cullStep("cow", 0));
  assert.deepEqual(calls(exact.runtime, "collect_mob_drop").map((input) => input.max_kills), [64], "exactly 64 to cull: the bound is 64, the tool's own limit");
});

test("a failed hunt returns its text, the census after and the gates shut: it keeps its failed status and its kills", async () => {
  const rigged = culling(5, 1);
  huntLeaves(rigged, { kills: 1, gains: [{ item: "beef", count: 2 }], keep: 2, asked: 3 }, cowsRead(4, 1), "failed", "[HUNT_STOPPED] a zombie attacked");
  const armed = rigged.runtime.failNext.collect_mob_drop!;
  rigged.runtime.failNext.collect_mob_drop = { ...armed, effect: () => { armed.effect?.(); for (const gate of PAIR.gates) rigged.runtime.openCells.set(keyOf(gate), true); } };
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "failed", detail: `[HUNT_STOPPED] a zombie attacked; 1 killed; 4 grown and 1 young left; ${GATES_SHUT}` });
  assert.deepEqual(calls(rigged.runtime, "use_gate"), gateInputs(PAIR.gates));
});

test("the hunt's kills and gains in the answer: a hunt ended by a full inventory says so, the kills it made are what it says", async () => {
  const rigged = culling(6);
  huntLeaves(rigged, { kills: 2, gains: [{ item: "beef", count: 2 }], keep: 1, asked: 5, end: "inventory_full" }, cowsRead(4));
  assert.deepEqual(await rigged.run(cullStep("cow", 1)), { status: "done", detail: `culled 2 cow, got 2 beef; your inventory is full, which ended the hunt: make room, then cull again; 4 grown and 0 young left; ${GATES_SHUT}` });
  assert.deepEqual(calls(rigged.runtime, "collect_mob_drop").map((input) => input.max_kills), [5], "the bound asked was 5");
});

test("a hunt with no result of its own is told by the census: the grown ones fewer than before", async () => {
  const rigged = culling(5);
  rigged.runtime.succeedNext.collect_mob_drop = { result: {}, effect: () => { rigged.runtime.animalsRead = cowsRead(3); } };
  assert.deepEqual(await rigged.run(cullStep("cow", 3)), { status: "done", detail: `culled 2 cow, got nothing; 3 grown and 0 young left; ${GATES_SHUT}` });
});

test("cull: a pen not in view says go to its gate, named by its kind (a sheep row is B10, s12 S2)", async () => {
  for (const animal of [undefined, "sheep"] as const) {
    const unloaded = culling(5);
    if (animal !== undefined) unloaded.kept.pen = { ...unloaded.kept.pen!, animal };
    unloaded.runtime.animalsRead = { loaded: false, groups: [] };
    const named = animal === undefined ? "your pen" : `your ${animal} pen`;
    assert.deepEqual(await unloaded.run(cullStep(animal ?? "cow", 2)), { status: "failed", detail: `${named} is not in view now: go to its gate` });
    assert.deepEqual(calls(unloaded.runtime, "collect_mob_drop"), [], "no hunt before a fresh census");
  }
});

test("cull: a failed read says it failed and names the error", async () => {
  const broken = culling(5);
  broken.runtime.failAnimals = "boom";
  const answered = await broken.run(cullStep("cow", 2));
  assert.equal(answered.status, "failed");
  assert.ok(detailOf(answered).startsWith("the animals of your pen could not be read: "), "the failure is named");
  assert.ok(detailOf(answered).includes("boom"), "the error is in the text");
  assert.deepEqual(calls(broken.runtime, "collect_mob_drop"), [], "no hunt before a fresh census");
});

test("the census after the hunt not loaded or failed: the hunt's answer stands, the animals left are not claimed", async () => {
  const rigged = culling(5);
  huntLeaves(rigged, { kills: 3, gains: [{ item: "beef", count: 3 }], keep: 2, asked: 3 }, { loaded: false, groups: [] });
  const answered = await rigged.run(cullStep("cow", 2));
  assert.deepEqual(answered, { status: "done", detail: `culled 3 cow, got 3 beef; the animals left could not be counted; ${GATES_SHUT}; your pen could not be counted after the visit` });
  assert.ok(!detailOf(answered).includes("left your pen"), "no number is taken from the one side that was read");
});

test("no pen, a pen of another dimension, a pen too far, no keep and a pen with no region of its own are answered before any read of the pen", async () => {
  const noKeep = culling(5);
  assert.deepEqual(await noKeep.run(cullStep("cow")), { status: "failed", detail: 'cull needs "keep": how many grown cow to leave' });
  assert.deepEqual(noKeep.runtime.submitted, [], "nothing submitted");
  const none = culling(5);
  none.kept.pen = null;
  assert.deepEqual(await none.run(cullStep("cow")), { status: "failed", detail: "you have no pen: pen build first" });
  const nether = culling(5);
  nether.kept.pen = { ...pairOf("ready", 7), dimension: "minecraft:the_nether" };
  assert.deepEqual(await nether.run(cullStep("cow", 2)), { status: "failed", detail: "you have no pen: pen build first" });
  const far = culling(5);
  far.runtime.snapshot = { ...far.runtime.snapshot, position: at(60, 64, -1) };
  assert.deepEqual(await far.run(cullStep("cow", 2)), { status: "failed", detail: "your pen is 60 blocks away (gate x=0 y=64 z=-1): go there first" });
  const edge = culling(5);
  edge.runtime.snapshot = { ...edge.runtime.snapshot, position: at(48, 64, -1) };
  assert.deepEqual(await edge.run(cullStep("cow", 2)), { status: "failed", detail: "your pen is not in view now: go to its gate" }, "48 blocks away is not too far: the read is made, and the tool's own reach says not loaded");
  assert.equal(edge.runtime.animalCalls.length, 1);
  const past = culling(5);
  past.runtime.snapshot = { ...past.runtime.snapshot, position: at(49, 64, -1) };
  assert.deepEqual(await past.run(cullStep("cow", 2)), { status: "failed", detail: "your pen is 49 blocks away (gate x=0 y=64 z=-1): go there first" });
  assert.equal(past.runtime.animalCalls.length, 0, "49 blocks: no read");
  const regionless = culling(5);
  regionless.runtime.areas.length = 0;
  assert.deepEqual(await regionless.run(cullStep("cow", 2)), { status: "failed", detail: "your pen has no protected region of its own: pen build mends it first" });
  for (const rigged of [noKeep, none, nether, far, regionless]) {
    assert.deepEqual(calls(rigged.runtime, "collect_mob_drop"), []);
    assert.equal(rigged.runtime.animalCalls.length, 0, "no census read");
  }
});

test("a cancel while the pen is read is stopped: no hunt, and no 'nothing to cull' answer for a step the user cancelled", async () => {
  for (const keep of [2, 9]) {
    const rigged = culling(5);
    const read = rigged.runtime.viewAnimals.bind(rigged.runtime);
    rigged.runtime.viewAnimals = async (min, max, margin) => {
      const answer = await read(min, max, margin);
      rigged.controller.abort();
      return answer;
    };
    assert.deepEqual(await rigged.run(cullStep("cow", keep)), { status: "stopped" }, `keep ${keep}`);
    assert.deepEqual(calls(rigged.runtime, "collect_mob_drop"), [], `keep ${keep}: nothing is hunted after the cancel`);
  }
});

test("a cancel before the hunt answers is stopped: a hunt cancelled by the stop reads no answer, so no census and no gate follow", async () => {
  const rigged = culling(5);
  rigged.runtime.durations.collect_mob_drop = 5;
  const running = rigged.run(cullStep("cow", 2));
  rigged.controller.abort();
  assert.deepEqual(await running, { status: "stopped" });
  assert.equal(rigged.runtime.animalCalls.length, 1, "only the census before the hunt");
  assert.deepEqual(calls(rigged.runtime, "use_gate"), []);
});

test("a stop after the hunt answered: the cull is done with its kills, no census and no gate after, and the next step reads the pen afresh and finishes", async () => {
  const rigged = culling(5);
  huntLeaves(rigged, { kills: 1, gains: [], keep: 2, asked: 3 }, cowsRead(4));
  const first = rigged.runtime.succeedNext.collect_mob_drop!;
  rigged.runtime.succeedNext.collect_mob_drop = { ...first, effect: () => { first.effect?.(); rigged.controller.abort(); } };
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "done", detail: `culled 1 cow, got nothing; the animals left were not counted; ${GATES_NOT_CHECKED}` });
  assert.equal(rigged.runtime.animalCalls.length, 1, "only the census before the hunt");
  huntLeaves(rigged, { kills: 2, gains: [{ item: "beef", count: 2 }], keep: 2, asked: 2 }, cowsRead(2));
  assert.deepEqual(await rigged.run(cullStep("cow", 2), { signal: new AbortController().signal }), { status: "done", detail: `culled 2 cow, got 2 beef; 2 grown and 0 young left; ${GATES_SHUT}` });
  assert.deepEqual(calls(rigged.runtime, "collect_mob_drop").map((input) => input.max_kills), [3, 2], "the second step counted the 4 grown left, not the 5 of the first");
});

/** A cull of 5 grown (1 young) cows down to 2 whose hunt leaves `open` of the gates open (both, unless said): the visit the tests below end in. */
function cullLeavingGatesOpen(open: readonly Position[] = PAIR.gates): Rig {
  const rigged = culling(5, 1);
  huntLeaves(rigged, { kills: 3, gains: [{ item: "beef", count: 3 }], keep: 2, asked: 3 }, cowsRead(2, 1));
  huntOpensGates(rigged, open);
  return rigged;
}
const gateInputs = (gates: readonly Position[], open = false) => gates.map((gate) => ({ x: gate.x, y: gate.y, z: gate.z, open }));
const DETAIL_SHUT = `culled 3 cow, got 3 beef; 2 grown and 1 young left; ${GATES_SHUT}`;

test("cull: a gate that reads open after the hunt is walked out to and shut, the answer says the gates read shut", async () => {
  const both = cullLeavingGatesOpen();
  assert.deepEqual(await both.run(cullStep("cow", 2)), { status: "done", detail: DETAIL_SHUT });
  assert.deepEqual(both.runtime.submitted.map((call) => call.tool), ["collect_mob_drop", "navigate", "use_gate", "use_gate"]);
  assert.deepEqual(calls(both.runtime, "navigate"), [{ x: PAIR.gates[0]!.x, y: PAIR.gates[0]!.y, z: PAIR.gates[0]!.z + 1, range: 0 }], "one walk, to the cell behind the first gate");
  assert.deepEqual(calls(both.runtime, "use_gate"), gateInputs(PAIR.gates), "one use_gate per open gate");
  // Only the second gate left open (the route opened the one it passed): the one walk and one use_gate, the first gate is left alone.
  const second = cullLeavingGatesOpen([PAIR.gates[1]!]);
  assert.deepEqual(await second.run(cullStep("cow", 2)), { status: "done", detail: DETAIL_SHUT });
  assert.deepEqual(second.runtime.submitted.map((call) => call.tool), ["collect_mob_drop", "navigate", "use_gate"]);
  assert.deepEqual(calls(second.runtime, "use_gate"), gateInputs([PAIR.gates[1]!]));
  assert.equal(both.kept.pen?.census?.gateOpen, false, "the census after the visit is read once the gates are shut: the note the step ends with does not say 'gate open'");
});

test("cull: every gate reads shut after the hunt: no walk, no use_gate, the answer says shut", async () => {
  const rigged = culling(5, 1);
  huntLeaves(rigged, { kills: 3, gains: [{ item: "beef", count: 3 }], keep: 2, asked: 3 }, cowsRead(2, 1));
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "done", detail: DETAIL_SHUT });
  assert.deepEqual(rigged.runtime.submitted.map((call) => call.tool), ["collect_mob_drop"]);
});

test("cull: a refused use_gate: its text in the answer, the kills kept", async () => {
  const rigged = cullLeavingGatesOpen();
  const refusal = useGateOutcomes.outOfReach(PAIR.gates[0]!, 7);
  rigged.runtime.failNext.use_gate = { error: refusal };
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "done", detail: `culled 3 cow, got 3 beef; 2 grown and 1 young left; the gates of your pen could not be shut: ${refusal}` });
  assert.deepEqual(calls(rigged.runtime, "use_gate"), gateInputs(PAIR.gates), "one use per open gate: the refused one is not tried twice, the other is still shut");
  assert.deepEqual(PAIR.gates.map((gate) => rigged.runtime.openCells.get(keyOf(gate))), [true, false], "the refused gate stays open, the other is shut");
});

test("cull: a failed walk out names the gate left open and the bot still inside", async () => {
  const rigged = cullLeavingGatesOpen();
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, position: at(0, 64, -3) };
  rigged.runtime.failNext.navigate = { error: "no route to the cell behind the gate" };
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "done", detail: "culled 3 cow, got 3 beef; 2 grown and 1 young left; the gates of your pen could not be shut: no route to the cell behind the gate" });
  assert.deepEqual(calls(rigged.runtime, "use_gate"), [], "no use_gate after a walk that did not happen");
  assert.deepEqual(PAIR.gates.map((gate) => rigged.runtime.openCells.get(keyOf(gate))), [true, true], "both gates still open");
  assert.deepEqual(rigged.runtime.snapshot.position, at(0, 64, -3), "the bot stays where the walk began: inside");
});

test("cull: animals past the kills are named", async () => {
  const rigged = culling(3);
  huntLeaves(rigged, { kills: 1, gains: [], keep: 2, asked: 1 }, cowsRead(1));
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "done", detail: `culled 1 cow, got nothing; 1 grown and 0 young left; ${GATES_SHUT}; 1 cow left your pen` });
});

test("cull: a part-done hunt (1 of 3 killed) is a done step part way: part done, its error, the kills and the pen's gates read", async () => {
  const rigged = culling(5, 1);
  huntLeaves(rigged, { kills: 1, gains: [{ item: "beef", count: 2 }], keep: 2, asked: 3 }, cowsRead(4, 1), "partial", "[HUNT_STOPPED] a zombie attacked");
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "done", partly: true, detail: `part done: [HUNT_STOPPED] a zombie attacked; culled 1 cow, got 2 beef; 4 grown and 1 young left; ${GATES_SHUT}` });
});

test("cull: a hunt that met its count and says what came after it: done, the afterGoal in the answer", async () => {
  const rigged = culling(5, 1);
  huntLeaves(rigged, { kills: 3, gains: [{ item: "beef", count: 3 }], keep: 2, asked: 3 }, cowsRead(2, 1));
  const armed = rigged.runtime.succeedNext.collect_mob_drop!;
  rigged.runtime.succeedNext.collect_mob_drop = { ...armed, result: { ...armed.result, afterGoal: "[HUNT_UNSAFE_HANDOFF] a zombie is near" } };
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "done", detail: `culled 3 cow, got 3 beef; after it: [HUNT_UNSAFE_HANDOFF] a zombie is near; 2 grown and 1 young left; ${GATES_SHUT}` });
});

test("cull: the last gate shut and then a stop reads shut (a stop is read before the next gate's act, never after the last)", async () => {
  const rigged = cullLeavingGatesOpen([PAIR.gates[1]!]);
  const shutsGate = rigged.runtime.succeedEffects.use_gate!;
  rigged.runtime.succeedEffects.use_gate = (input) => { shutsGate(input); rigged.controller.abort(); };
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "done", detail: DETAIL_SHUT });
  assert.deepEqual(calls(rigged.runtime, "use_gate"), gateInputs([PAIR.gates[1]!]));
});

test("cull: a stop after the hunt answered leaves the gates and submits no use_gate: the answer says the gates were not checked", async () => {
  const rigged = cullLeavingGatesOpen();
  huntOpensGates(rigged, PAIR.gates, () => rigged.controller.abort());
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "done", detail: `culled 3 cow, got 3 beef; the animals left were not counted; ${GATES_NOT_CHECKED}` });
  assert.deepEqual(rigged.runtime.submitted.map((call) => call.tool), ["collect_mob_drop"]);
  // The one read of the gates is the census before the hunt: the planted mutant (no stop check before the shut) reads them again and fails here, and a stopped body.act submits nothing, so `submitted` alone cannot tell it.
  assert.equal(gateReads(rigged.runtime), 1, "the gates are read once, by the census before the hunt, and not again after a stop");
  assert.deepEqual(PAIR.gates.map((gate) => rigged.runtime.openCells.get(keyOf(gate))), [true, true], "the gates stay as the hunt left them");
});

/** A cull whose second `use_gate` never comes: the first gate is shut and the signal aborts (the cancel lands between the two). */
async function cullStoppedBetweenGates(): Promise<Rig> {
  const rigged = cullLeavingGatesOpen();
  const shutsGate = rigged.runtime.succeedEffects.use_gate!;
  rigged.runtime.succeedEffects.use_gate = (input) => { shutsGate(input); rigged.controller.abort(); };
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "stopped" });
  rigged.runtime.succeedEffects.use_gate = shutsGate;
  return rigged;
}

test("cull: a stop between the two use_gate calls is stopped with one gate open", async () => {
  const rigged = await cullStoppedBetweenGates();
  assert.deepEqual(calls(rigged.runtime, "use_gate"), gateInputs([PAIR.gates[0]!]), "the second gate was not asked");
  assert.deepEqual(PAIR.gates.map((gate) => rigged.runtime.openCells.get(keyOf(gate))), [false, true]);
});

test("next action: pen build after a cull stopped between the gates shuts the open gate", async () => {
  const rigged = await cullStoppedBetweenGates();
  assert.deepEqual(await rigged.run(penStep(5), { signal: new AbortController().signal }), { status: "done", whole: true, detail: `${penWhole()}; gate shut${NO_OTHER_PEN}` });
  assert.deepEqual(calls(rigged.runtime, "use_gate").slice(1), gateInputs([PAIR.gates[1]!]), "only the gate still open is shut");
  assert.deepEqual(PAIR.gates.map((gate) => rigged.runtime.openCells.get(keyOf(gate))), [false, false]);
});

test("next action: pen bring after a cull that walked out runs from outside the pen", async () => {
  const rigged = cullLeavingGatesOpen();
  rigged.runtime.walkOnNavigate = true;
  rigged.runtime.snapshot = { ...rigged.runtime.snapshot, position: at(0, 64, -3) };
  assert.deepEqual(await rigged.run(cullStep("cow", 2)), { status: "done", detail: DETAIL_SHUT });
  const startedAt: Position[] = [];
  rigged.runtime.succeedNext.lead_animals = { result: THREE_LED, effect: () => { startedAt.push(rigged.runtime.snapshot.position); } };
  assert.equal((await rigged.run(bringStep())).status, "done");
  assert.deepEqual(startedAt, [at(0, 64, 0)], "the bring started at the cell behind the first gate, outside the pen");
});

const bringStep = (animal = "cow") => stepSchema.parse({ skill: "pen", do: "bring", animal });

/** What `lead_animals` settles with after leading three cows to a pen (`LeadAnimalsReceipt`, `src/actions/lead-animals/contract.ts`): two inside, one lost, the gates read shut. */
const THREE_LED = { animal: "cow", food: "wheat", followed: 2, inside: 2, lost: 1, gateOpen: false, at: at(0, 64, -4) };
const LEAD_TO_CENTRE = { animal: "cow", to: at(0, 64, -4), gates: PAIR.gates, box: PAIR.inside };
/** A census a pen read would have saved while the lead ran: two cows in. */
const CENSUS_TWO: NonNullable<KnownPen["census"]> = { seenAt: "t1", changedAt: "t1", animals: [{ name: "cow", adults: 2, young: 0 }], gateOpen: false, gateMissing: 0, gone: 0 };

/** A ready two-gate pen of the bot's own with its ring standing, the bot at the home door beside it. */
function bringing(): Rig {
  const rigged = rig();
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = pairOf("ready", 7);
  return rigged;
}

test("the bring step takes an animal and nothing else", () => {
  assert.deepEqual(stepSchema.parse({ skill: "pen", do: "bring", animal: "cow" }), { skill: "pen", do: "bring", animal: "cow" });
  for (const bad of [{ animal: undefined }, { animal: "Cow" }, { animal: "cow", size: 3 }, { animal: "cow", keep: 1 }, { animal: "cow", x: 1 }]) {
    assert.equal(stepSchema.safeParse({ skill: "pen", do: "bring", ...bad }).success, false, JSON.stringify(bad));
  }
});

test("bring runs lead_animals with the pen: the animal, the inside centre, both gates and the inside as the box; the answer says the counts and the gate", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: THREE_LED };
  const result = await rigged.run(bringStep());
  assert.deepEqual(result, { status: "done", detail: "led 2 cow into the pen (1 lost); the gates read shut" });
  assert.deepEqual(calls(rigged.runtime, "lead_animals"), [LEAD_TO_CENTRE], "the exact input: no food, the runtime picks it");
});

test("a size 4 pen's centre is the cell below the middle on each axis; an old one-gate note passes its one gate", async () => {
  const wide = planPen(at(0, 64, -1), "north", 4, 1);
  const rigged = rig();
  standRing(rigged.runtime, wide);
  rigged.kept.pen = { ...noteOf(wide, "ready", 7) };
  rigged.runtime.succeedNext.lead_animals = { result: THREE_LED };
  await rigged.run(bringStep());
  assert.deepEqual(calls(rigged.runtime, "lead_animals"), [{ animal: "cow", to: at(-1, 64, -4), gates: [wide.gate], box: wide.inside }]);
});

test("lastBrought is saved on the note: the animal, the counts and a time, the note kept as it is now (a census read while the call ran stays)", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: THREE_LED, effect: () => { rigged.kept.pen = { ...rigged.kept.pen!, census: CENSUS_TWO }; } };
  await rigged.run(bringStep());
  const saved = lastSave(rigged)!;
  assert.deepEqual(saved.census, CENSUS_TWO, "the note the call ended with, not the one it started with");
  assert.deepEqual({ ...saved.lastBrought, at: undefined }, { animal: "cow", inside: 2, lost: 1, at: undefined });
  assert.ok(Number.isFinite(Date.parse(saved.lastBrought!.at)));
  assert.equal(rigged.saves.length, 1);
  assert.deepEqual({ ...saved, lastBrought: undefined, census: undefined }, { ...pairOf("ready", 7), lastBrought: undefined, census: undefined }, "every other field of the note is as it was");
});

test("bring: gates read open", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: { ...THREE_LED, gateOpen: true } };
  assert.deepEqual(await rigged.run(bringStep()), { status: "done", detail: "led 2 cow into the pen (1 lost); a gate of the pen reads open: shut it with use_gate" });
});

// A pin, not a red: `lead_animals` answers `partial` in its schema only, no game answer shows it, and the old code read it the same way through `resultOf` (Task 5).
test("bring: a part-done lead is a done step part way with its error", async () => {
  const part = bringing();
  part.runtime.failNext.lead_animals = { status: "partial", error: "[LEAD_FOLLOWERS_LOST] 2 of 3 cow followed you in", result: THREE_LED };
  assert.deepEqual(await part.run(bringStep()), { status: "done", partly: true, detail: "part done: [LEAD_FOLLOWERS_LOST] 2 of 3 cow followed you in" });
});

test("bring: gates not read", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: { ...THREE_LED, gateOpen: null } };
  assert.deepEqual(await rigged.run(bringStep()), { status: "done", detail: "led 2 cow into the pen (1 lost); the gates were not read" });
});

test("bring: the followers still outside are counted in the text; a note that cannot be saved is said", async () => {
  const outside = bringing();
  outside.runtime.succeedNext.lead_animals = { result: { ...THREE_LED, followed: 3 } };
  assert.deepEqual(await outside.run(bringStep()), { status: "done", detail: "led 2 cow into the pen (1 lost, 1 outside); the gates read shut" });
  const unsaved = bringing();
  unsaved.failSave.when = () => true;
  unsaved.runtime.succeedNext.lead_animals = { result: THREE_LED };
  const result = await unsaved.run(bringStep());
  assert.ok(result.status === "done" && result.detail.endsWith("; the note of your pen could not be saved"), JSON.stringify(result));
});

/** What a lead that brought nothing in settles with: one sheep followed, none inside (plan 2026-12-20-ranching-r1-fixes-a2 Task B2). */
const NONE_IN = { animal: "sheep", food: "wheat", followed: 1, inside: 0, lost: 0, gateOpen: false, at: at(0, 64, -4) };

test("bring: a lead with no animal inside is failed, not done (the gates read shut)", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: NONE_IN };
  assert.deepEqual(await rigged.run(bringStep("sheep")), { status: "failed", detail: "none of the 1 sheep came into your pen (1 outside, 0 lost); the gates read shut" });
  assert.equal(rigged.saves.length, 0, "a failed bring saves no lastBrought");
});

test("bring: a lead with no animal inside and the gates not read is failed too", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: { ...NONE_IN, gateOpen: null } };
  assert.deepEqual(await rigged.run(bringStep("sheep")), { status: "failed", detail: "none of the 1 sheep came into your pen (1 outside, 0 lost); the gates were not read" });
});

test("bring: one animal inside of three followed is done, the two outside counted", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: { ...THREE_LED, followed: 3, inside: 1, lost: 0 } };
  assert.deepEqual(await rigged.run(bringStep()), { status: "done", detail: "led 1 cow into the pen (0 lost, 2 outside); the gates read shut" });
});

test("bring: two of two inside is done and lastBrought is saved", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: { ...THREE_LED, followed: 2, inside: 2, lost: 0 } };
  assert.deepEqual(await rigged.run(bringStep()), { status: "done", detail: "led 2 cow into the pen (0 lost); the gates read shut" });
  assert.deepEqual({ ...lastSave(rigged)!.lastBrought, at: undefined }, { animal: "cow", inside: 2, lost: 0, at: undefined });
});

test("next action after a bring that put nothing in: the note stays ready and the next bring ends done", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: NONE_IN };
  assert.equal((await rigged.run(bringStep("sheep"))).status, "failed");
  assert.equal(rigged.kept.pen?.state, "ready");
  rigged.runtime.succeedNext.lead_animals = { result: { ...NONE_IN, inside: 1, lost: 0, followed: 1, gateOpen: false } };
  assert.deepEqual(await rigged.run(bringStep("sheep")), { status: "done", detail: "led 1 sheep into the pen (0 lost); the gates read shut" });
});

/** A size 5 two-gate pen (PAIR), its ring standing and its note saved as ready (plan 2026-12-20-ranching-r1-fixes Task R4). */
function bringing5(): Rig {
  const rigged = rig();
  standRing(rigged.runtime, PAIR);
  rigged.runtime.areas.push(ownRegion(7, PAIR));
  rigged.kept.pen = { ...noteOf(PAIR, "ready", 7), gates: 2 };
  return rigged;
}

/** The answer a refused lead settles with, as `leadAnimalsResultSchema` reads it: the receipt on a failed call, with its error and the nearest cell (null when none is loaded). */
const refusedLead = (error: string, nearest: Position | null, group: { size: number; at: Position } | null = null) => ({ status: "failed", error, animal: "cow", food: "wheat", followed: 0, inside: 0, lost: 0, gateOpen: null, at: at(0, 64, 0), nearest, group });

test("bring refused for no animal near: the text says where the nearest is and whether a bring from this pen reaches it", async () => {
  const cases = [
    [at(30, 74, -1), leadAnimalsOutcomes.noneNear("cow", { distance: 30.2, at: { x: 30, y: 74, z: -1 } }, 0), "; the nearest stands 30 blocks from your pen's gate (gate x=0 y=64 z=-1): a bring needs them within 10.05 blocks of you and you within 48 of the gate"],
    [at(95, 64, -1), leadAnimalsOutcomes.noneNear("cow", { distance: 95, at: { x: 95, y: 64, z: -1 } }, 0), "; the nearest stands 95 blocks from your pen's gate (gate x=0 y=64 z=-1), beyond the 58 a bring from this pen reaches"],
    [at(58, 64, -1), leadAnimalsOutcomes.noneNear("cow", { distance: 58, at: { x: 58, y: 64, z: -1 } }, 0), "; the nearest stands 58 blocks from your pen's gate (gate x=0 y=64 z=-1): a bring needs them within 10.05 blocks of you and you within 48 of the gate"],
    [at(59, 64, -1), leadAnimalsOutcomes.noneNear("cow", { distance: 59, at: { x: 59, y: 64, z: -1 } }, 0), "; the nearest stands 59 blocks from your pen's gate (gate x=0 y=64 z=-1), beyond the 58 a bring from this pen reaches"],
  ] as const;
  for (const [nearest, error, clause] of cases) {
    const rigged = bringing5();
    rigged.runtime.failNext.lead_animals = { error, result: refusedLead(error, nearest) };
    assert.deepEqual(await rigged.run(bringStep()), { status: "failed", detail: `${error}${clause}` }, error);
    assert.deepEqual(rigged.saves, [], error);
  }
});

test("bring refused for no animal near: a herd is named with its own distance and reach, never the nearest's (plan 2026-12-22-level6-d-fixes-brain B10, s7 S1)", async () => {
  const nearest = at(30, 74, -1);
  const gate = "(gate x=0 y=64 z=-1)";
  // The herd at the nearest's own cell adds no second clause (its `atNearest` is set, as `runLead` sets it).
  const cases = [
    [at(90, 64, -1), false, `; the herd of 3 stands 90 blocks from your pen's gate ${gate}, beyond the 58 a bring from this pen reaches`],
    [at(53, 64, -1), false, `; the herd of 3 stands 53 blocks from your pen's gate ${gate}: a bring needs them within 10.05 blocks of you and you within 48 of the gate`],
    [nearest, true, ""],
  ] as const;
  for (const [herd, atNearest, herdClause] of cases) {
    const rigged = bringing5();
    const error = leadAnimalsOutcomes.noneNear("cow", { distance: 30.2, at: nearest }, 0, { size: 3, at: herd, atNearest });
    rigged.runtime.failNext.lead_animals = { error, result: refusedLead(error, nearest, { size: 3, at: herd }) };
    assert.deepEqual(await rigged.run(bringStep()), { status: "failed", detail: `${error}; the nearest stands 30 blocks from your pen's gate ${gate}: a bring needs them within 10.05 blocks of you and you within 48 of the gate${herdClause}` }, herdClause);
  }
});

test("bring: a refusal with no nearest, or another refusal, keeps the runtime's text", async () => {
  const noNearest = bringing5();
  const noneLoaded = leadAnimalsOutcomes.noneNear("cow", null, 0);
  noNearest.runtime.failNext.lead_animals = { error: noneLoaded, result: refusedLead(noneLoaded, null) };
  assert.deepEqual(await noNearest.run(bringStep()), { status: "failed", detail: "[LEAD_NONE_NEAR] no cow within 10.05 blocks; none loaded" });
  const otherError = bringing5();
  const tooLarge = "[LEAD_PEN_TOO_LARGE] the pen's inside is 9 by 9; leading animals into a pen is measured up to 5 by 5";
  otherError.runtime.failNext.lead_animals = { error: tooLarge, result: refusedLead(tooLarge, at(30, 64, -1)) };
  assert.deepEqual(await otherError.run(bringStep()), { status: "failed", detail: tooLarge });
});

test("a done answer that does not read as a receipt is a done step with no counts and no note", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: { followed: "two" } };
  assert.deepEqual(await rigged.run(bringStep()), { status: "done", detail: "led cow; the runtime gave no counts" });
  assert.deepEqual(rigged.saves, []);
});

test("no pen, a pen of another dimension and a pen still being built are answered before anything is sent", async () => {
  const none = bringing();
  none.kept.pen = null;
  assert.deepEqual(await none.run(bringStep()), { status: "failed", detail: "you have no pen: pen build first" });
  const nether = bringing();
  nether.kept.pen = { ...pairOf("ready", 7), dimension: "minecraft:the_nether" };
  assert.deepEqual(await nether.run(bringStep()), { status: "failed", detail: "you have no pen: pen build first" });
  const building = bringing();
  building.kept.pen = pairOf("building", 7);
  assert.deepEqual(await building.run(bringStep()), { status: "failed", detail: "your pen at x=0 y=64 z=-1 is still being built: pen build finishes it" });
  for (const rigged of [none, nether, building]) assert.deepEqual(rigged.runtime.submitted, [], "nothing submitted");
});

test("a pen 48 blocks away is in reach and one 49 away is answered with its gate, named by its kind, nothing sent (B10, s12 S2)", async () => {
  const edge = bringing();
  edge.runtime.snapshot = { ...edge.runtime.snapshot, position: at(48, 64, -1) };
  edge.runtime.succeedNext.lead_animals = { result: THREE_LED };
  assert.equal((await edge.run(bringStep())).status, "done", "48 blocks away is not too far");
  for (const animal of [undefined, "sheep"] as const) {
    const past = bringing();
    if (animal !== undefined) past.kept.pen = { ...pairOf("ready", 7), animal };
    past.runtime.snapshot = { ...past.runtime.snapshot, position: at(49, 64, -1) };
    const named = animal === undefined ? "your pen" : `your ${animal} pen`;
    assert.deepEqual(await past.run(bringStep(animal ?? "cow")), { status: "failed", detail: `${named} is 49 blocks away (gate x=0 y=64 z=-1): go there first` });
    assert.deepEqual(past.runtime.submitted, []);
  }
});

test("a refused lead returns the runtime's text untouched and saves nothing: a pen too small, too large, no animals near", async () => {
  // The first two are the plan's wording of b5b's refusals (-a2 "LEAD_PEN_TOO_SMALL", -a3 "LEAD_PEN_TOO_LARGE"), not in `src/` until b5b merges: its worker checks them against this fixture. The third is b4's own text.
  for (const text of [
    "[LEAD_PEN_TOO_SMALL] the pen's inside is 3 by 3; leading animals in and out of a pen needs at least 5 by 5 with the gate in the middle of a side (in a narrower one the way out passes the animals)",
    "[LEAD_PEN_TOO_LARGE] the pen's inside is 9 by 9; leading animals into a pen is measured up to 5 by 5",
    leadAnimalsOutcomes.noneNear("cow", { distance: 14.2, at: { x: 14, y: 64, z: 0 } }, 0),
  ]) {
    const rigged = bringing();
    rigged.runtime.failures.lead_animals = text;
    assert.deepEqual(await rigged.run(bringStep()), { status: "failed", detail: text });
    assert.deepEqual(rigged.saves, [], text);
  }
});

test("a lead that ends partial or failed with a receipt (a reflex took the body, the followers all lost) is a step with the runtime's text and no note: part done, or failed", async () => {
  // `failNext` has no `cancelled` status; `partial` is the nearest the fake settles with a result (the tool ends "with what it has" under a reflex, its description).
  // Plan 2026-12-20-goal-met-reads-done Task 5: `resultOf` is the shared `stepOf`, so a partial lead reads part done (it read failed before); Task 6a words the bring itself.
  for (const status of ["partial", "failed"] as const) {
    const rigged = bringing();
    const error = leadAnimalsOutcomes.allLost("cow", at(0, 64, -3), 2, null);
    rigged.runtime.failNext.lead_animals = { error, status, result: { ...THREE_LED, status } };
    assert.deepEqual(await rigged.run(bringStep()), status === "partial" ? { status: "done", partly: true, detail: `part done: ${error}` } : { status: "failed", detail: error }, status);
    assert.deepEqual(rigged.saves, [], status);
  }
});

test("an older runtime without lead_animals: the client's own error reaches the caller untouched, as breed's does (the step runner makes it a failed step)", async () => {
  const rigged = bringing();
  rigged.runtime.throwNext.lead_animals = "[MCP_CALL_FAILED] lead_animals: Tool lead_animals not found";
  await assert.rejects(rigged.run(bringStep()), /\[MCP_CALL_FAILED\] lead_animals: Tool lead_animals not found/u);
  assert.deepEqual(rigged.saves, []);
});

test("a cancel while the lead runs is stopped: no note", async () => {
  const rigged = bringing();
  rigged.runtime.durations.lead_animals = 5;
  const running = rigged.run(bringStep());
  rigged.controller.abort();
  assert.deepEqual(await running, { status: "stopped" });
  assert.deepEqual(rigged.saves, []);
});

test("a stop after the lead answered is done with its counts and the note saved; the next bring leads again from where the bot stands", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: THREE_LED, effect: () => rigged.controller.abort() };
  assert.deepEqual(await rigged.run(bringStep()), { status: "done", detail: "led 2 cow into the pen (1 lost); the gates read shut" });
  assert.equal(rigged.saves.length, 1, "the led animals are on the note");
  rigged.runtime.succeedNext.lead_animals = { result: THREE_LED };
  assert.equal((await rigged.run(bringStep(), { signal: new AbortController().signal })).status, "done");
  assert.equal(calls(rigged.runtime, "lead_animals").length, 2);
});

test("after a bring the next pen step works: a pen build mends from the note with lastBrought on it and keeps it", async () => {
  const rigged = bringing();
  rigged.runtime.succeedNext.lead_animals = { result: THREE_LED };
  await rigged.run(bringStep());
  rigged.runtime.world.delete(keyOf(PAIR.ring[0]!));
  const result = await rigged.run(penStep(5));
  assert.ok(result.status === "done" && result.detail.startsWith("pen mended: 1 fences put back"), JSON.stringify(result));
  assert.equal(lastSave(rigged)?.lastBrought?.inside, 2, "a mend keeps what the last bring said");
});

test("a persona with its own skill list has no pen unless it lists it; without a list it has", () => {
  assert.ok(!personaSkills({ skills: ["go_to", "build"] }).includes("pen"));
  assert.ok(personaSkills({}).includes("pen"));
});
