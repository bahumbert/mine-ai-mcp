import { HORIZONTAL_TICKS_PER_BLOCK, exactBlockGoal } from "../goals/index.js";
import { IncrementalSearch } from "../search/search.js";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { loadNamedBlock } from "../../test-support/layered-world.js";
import { MemoryWorld } from "../world/memory-world.js";
import { blockKey, packKey } from "../world/world.js";
import { type GeneratedMovement, type GenerationContext, createMovementCatalogue } from "./catalogue.js";
import { type DigContext, createMovementPolicy } from "./policy.js";
import { eyesWetStandingAt } from "../search/dig-context.js";
import type { StepField } from "../step-field.js";
import assert from "node:assert/strict";
import test from "node:test";
import { WELL_FED, flatWorld, observation, planningStart } from "../../test-support/navigation.js";
import { type Cell, type GenerateOptions, generateFrom } from "../../test-support/generate-movements.js";


const ORIGIN: Cell = { x: 0, y: 63, z: 0 };
const to = (x: number, y: number, z: number) => (movement: GeneratedMovement) =>
  movement.step.to.x === x && movement.step.to.y === y && movement.step.to.z === z;
const breaksAt = (movement: GeneratedMovement, x: number, y: number) =>
  movement.step.operations.some(
    (operation) => operation.kind === "break" && operation.position.x === x && operation.position.y === y,
  );

const SOLID = { stateId: 1 } as const;
const AIR = { stateId: 0 } as const;

test("an armed search offers a six-block dry landing", () => {
  const world = new MemoryWorld();
  for (let x = -1; x <= 2; x += 1) for (let z = -1; z <= 1; z += 1) {
    for (let y = 55; y <= 65; y += 1) world.load({ x, y, z }, AIR);
    world.load({ x, y: x <= 0 ? 62 : 56, z }, SOLID);
  }
  const target = to(1, 57, 0);
  assert.equal(generateFrom(world, ORIGIN).some(target), false);
  const drop = generateFrom(world, ORIGIN, { policy: {
    hurtingDrop: { budget: 12, rule: { safe: 3, multiplier: 1 } },
  } }).find(target);
  assert.ok(drop);
  assert.deepEqual(drop.step.hurtingDrop, { blocks: 6, damage: 3 });
  assert.equal(drop.step.cost.hazardPenalty, 306);
  assert.equal(generateFrom(world, ORIGIN, { hurtDrops: 1, policy: {
    hurtingDrop: { budget: 12, rule: { safe: 3, multiplier: 1 } },
  } }).some(target), false);
});

test("unsafe dry falls report their damage and stop at support", () => {
  for (const [blocks, budget, damage] of [[6, 2, 3], [37, 12, 34]] as const) {
    const world = new MemoryWorld();
    for (let x = -1; x <= 2; x += 1) for (let z = -1; z <= 1; z += 1) {
      for (let y = 62 - blocks; y <= 65; y += 1) world.load({ x, y, z }, AIR);
      world.load({ x, y: x <= 0 ? 62 : 62 - blocks, z }, SOLID);
    }
    const refused: Parameters<NonNullable<GenerationContext["refusedDrop"]>>[0][] = [];
    const movements = generateFrom(world, ORIGIN, { policy: { hurtingDrop: { budget, rule: { safe: 3, multiplier: 1 } } },
      refusedDrop: (drop) => refused.push(drop) });
    assert.equal(movements.some(to(1, 63 - blocks, 0)), false);
    assert.deepEqual(refused.find((drop) => drop.landing.x === 1 && drop.landing.z === 0),
      { blocks, damage, landing: { x: 1, y: 63 - blocks, z: 0 }, into: "ground" });
    const prohibited: typeof refused = [];
    generateFrom(world, ORIGIN, { policy: { hurtingDrop: { budget, rule: { safe: 3, multiplier: 1 } },
      decideStep: () => ({ kind: "prohibited", reason: "closed" }) }, refusedDrop: (drop) => prohibited.push(drop) });
    assert.deepEqual(prohibited, []);
  }
});

test("ordinary successors preserve a spent drop allowance", () => {
  const movements = generateFrom(flatWorld(), ORIGIN, { hurtDrops: 1 });
  assert.ok(movements.length > 0);
  assert.ok(movements.every((movement) => movement.state.node.hurtDrops === 1));
});

test("armed dry reach includes its boundary and spends even zero damage", () => {
  for (const [blocks, expected] of [[3, "ordinary"], [4, "hurt"], [320, "hurt"], [321, "absent"]] as const) {
    const world = new MemoryWorld();
    for (let x = -1; x <= 2; x++) for (let z = -1; z <= 1; z++) {
      for (let y = -260; y <= 65; y++) world.load({ x, y, z }, AIR);
      world.load({ x, y: x <= 0 ? 62 : 62 - blocks, z }, SOLID);
    }
    const movement = generateFrom(world, ORIGIN, { policy: { hurtingDrop: { budget: 1, rule: { safe: 3, multiplier: 0 } } } })
      .find(to(1, 63 - blocks, 0));
    if (expected === "absent") { assert.equal(movement, undefined); continue; }
    assert.ok(movement);
    assert.deepEqual(movement.step.hurtingDrop, expected === "hurt" ? { blocks, damage: 0 } : undefined);
    assert.equal(movement.state.node.hurtDrops ?? 0, expected === "hurt" ? 1 : 0);
    assert.equal(movement.step.cost.hazardPenalty, blocks);
  }
});

test("transition hazards can refuse a jump without excluding level walking or changing other routes", () => {
  const world = flat([{ x: 1, y: 63, z: 0 }, SOLID]);
  const baseline = generateFrom(world, ORIGIN);
  assert.ok(baseline.some(m => m.step.kind === "step_up"));
  const movements = generateFrom(world, ORIGIN, { policy: {
    allowSprinting: false,
    decideMovement: (kind, from, destination) => {
      assert.deepEqual(from, ORIGIN);
      return kind === "step_up" && destination.y > from.y
        ? { kind: "prohibited", reason: "overhead hazard" }
        : { kind: "allowed" };
    },
  } });
  assert.ok(movements.some(m => m.step.kind === "walk"));
  assert.equal(movements.some(m => m.step.kind === "step_up"), false);
});

const descentPrices = {
  scaffold: { itemType: 35, stateId: 14, reserve: 0 }, placementPenalty: 20, allowDownward: false,
  evaluateBreak: (block: import("../world/world.js").BlockObservation) => ({
    decision: block.kind === "loaded" && block.traits.safeToBreak
      ? { kind: "penalized" as const, reason: "preserve terrain", cost: 25 }
      : { kind: "prohibited" as const, reason: "unsafe" },
    tool: { itemType: null, expectedTicks: block.kind === "loaded" && block.stateId === 2 ? 100 : 11 },
  }),
};

function descentCost(world: MemoryWorld, feet: Cell, destination: Cell, options: GenerateOptions = {}): number {
  const row = generateFrom(world, feet, { ...options, policy: { ...descentPrices, ...options.policy } })
    .find(m => m.step.kind === "drop" && to(destination.x, destination.y, destination.z)(m));
  assert.ok(row); return row.cost;
}

test("a head dig under a planned or executed tread pays the climb back", () => {
  const world = flat([{ x: 0, y: 61, z: 0 }, SOLID], [{ x: 0, y: 63, z: 0 }, SOLID]); const feet = { x: 1, y: 63, z: 0 }; const dest = { x: 0, y: 62, z: 0 };
  const plain = descentCost(world, feet, dest); const foot = new Set([packKey(0, 64, 0)]);
  assert.equal(descentCost(world, feet, dest, { routeFeet: foot }), plain + 68);
  assert.equal(descentCost(world, feet, dest, { protectedFeet: foot }), plain + 68);
  assert.equal(descentCost(world, feet, dest, { routeFeet: new Set([packKey(5, 64, 5)]) }), plain);
  assert.equal(descentCost(world, feet, dest, { routeFeet: foot, policy: { allowDownward: true } }), plain);
});

test("a falling head shared with the column carries one price", () => {
  const world = flat([{ x: 1, y: 64, z: 0 }, { stateId: 3, traits: { falling: true } }]);
  const feet = { x: 0, y: 64, z: 0 }; const dest = { x: 1, y: 63, z: 0 };
  const plain = descentCost(world, feet, dest);
  assert.equal(descentCost(world, feet, dest, { routeFeet: new Set([packKey(1, 65, 0)]) }), plain + 68);
  assert.equal(descentCost(world, feet, dest, { routeFeet: new Set([packKey(5, 65, 5)]) }), plain);
});

test("the stance floor is never priced", () => {
  const world = flat([{ x: 0, y: 61, z: 0 }, SOLID]);
  for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) world.load({ x: x!, y: 62, z: z! }, AIR);
  const feet = { x: 0, y: 63, z: 0 }; const foot = new Set([packKey(0, 63, 0)]);
  const cost = (options: GenerateOptions) => generateFrom(world, feet, { ...options, policy: descentPrices }).find(m => m.step.kind === "downward")?.cost;
  assert.ok(cost({}) !== undefined);
  assert.equal(cost({ routeFeet: foot, protectedFeet: foot }), cost({}));
});

test("dear fresh rock may still buy the undercut", () => {
  const world = flat([{ x: 0, y: 61, z: 0 }, SOLID], [{ x: 0, y: 63, z: 0 }, SOLID],
    [{ x: 2, y: 61, z: 0 }, SOLID], [{ x: 2, y: 62, z: 0 }, { stateId: 2 }],
    [{ x: 2, y: 63, z: 0 }, { stateId: 2 }], [{ x: 2, y: 64, z: 0 }, { stateId: 2 }]);
  const feet = { x: 1, y: 63, z: 0 };
  assert.equal(descentCost(world, feet, { x: 0, y: 62, z: 0 }, { routeFeet: new Set([packKey(0, 64, 0)]) }), 146);
  assert.equal(descentCost(world, feet, { x: 2, y: 62, z: 0 }), 381);
});

test("walking and downward excavation reject suspended gravel but retain supported gravel", () => {
  const world = flatWorld();
  const gravel = { stateId: 124, traits: { falling: true } };
  world.load({ x: 1, y: 62, z: 0 }, gravel);
  world.load({ x: 1, y: 61, z: 0 }, AIR);
  assert.equal(generateFrom(world, ORIGIN).some(to(1, 63, 0)), false);
  world.load({ x: 1, y: 61, z: 0 }, SOLID);
  assert.equal(generateFrom(world, ORIGIN).some(to(1, 63, 0)), true);

  world.load({ x: 0, y: 61, z: 0 }, gravel);
  world.load({ x: 0, y: 60, z: 0 }, AIR);
  assert.equal(
    generateFrom(world, ORIGIN).some((m) => m.step.kind === "downward"),
    false,
  );
  world.load({ x: 0, y: 60, z: 0 }, SOLID);
  assert.equal(
    generateFrom(world, ORIGIN).some((m) => m.step.kind === "downward"),
    true,
  );
});
const water = (liquidSource: boolean) => ({
  stateId: 10,
  collisionShapes: [],
  traits: { empty: true, liquid: "water" as const, liquidSource, safeToBreak: false },
});
const LAVA = { stateId: 10, collisionShapes: [], traits: { empty: true, liquid: "lava" as const, safeToBreak: false } };
/** A carpet: full-width collision one sixteenth of a block tall. */
const CARPET = { stateId: 9, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 0.0625, maxZ: 1 }] };
const FENCE = { stateId: 2, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1.5, maxZ: 1 }] };

/** The flat world with the named cells changed. */
function flat(...edits: Array<[Cell, Parameters<MemoryWorld["load"]>[1]]>): MemoryWorld {
  const world = flatWorld();
  for (const [cell, block] of edits) world.load(cell, block);
  return world;
}

/** A slab of rock from y 62 down, open from y 63 to 66, with the columns `gap` accepts cut out of the floor. */
function runway(
  xRange: [number, number],
  gap: (x: number) => boolean,
  zRange: [number, number] = [-2, 2],
): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = xRange[0]; x <= xRange[1]; x += 1)
    for (let z = zRange[0]; z <= zRange[1]; z += 1) {
      world.load({ x, y: 62, z }, gap(x) ? AIR : SOLID);
      for (let y = 63; y <= 66; y += 1) world.load({ x, y, z }, AIR);
    }
  return world;
}

// ── What is offered, by shape ────────────────────────────────────────────────

/**
 * One row per shape: the movements the catalogue must offer from the bot's
 * cell and the ones it must withhold, as `kind@x,y,z` with `*` for any. Each
 * row is a bug that was observed once; the note says which.
 */
interface OfferRow {
  readonly shape: string;
  readonly world: () => MemoryWorld;
  readonly feet?: Cell;
  readonly options?: GenerateOptions;
  readonly has?: readonly string[];
  readonly lacks?: readonly string[];
}

function offers(movement: GeneratedMovement, pattern: string): boolean {
  const [kind, cell] = pattern.split("@") as [string, string];
  const [x, y, z] = cell.split(",");
  const matches = (want: string | undefined, actual: number | string) => want === "*" || String(actual) === want;
  return (
    matches(kind, movement.step.kind) &&
    matches(x, movement.step.to.x) &&
    matches(y, movement.step.to.y) &&
    matches(z, movement.step.to.z)
  );
}

const parkourRunway = (span: number) => runway([-6, 12], (x) => x >= 1 && x <= span);
/** A gap whose takeoff block carries the given parkour trait. */
function takeoff(landingX: number, trait: "normal" | "short" | "prohibited"): MemoryWorld {
  const world = runway([-2, landingX + 2], (x) => x > 0 && x < landingX, [-1, 1]);
  world.load({ x: 0, y: 62, z: 0 }, { stateId: 1, traits: { parkourTakeoff: trait } });
  return world;
}
/** A one-block-wide shelf at y 62 with a three-block drop east of x 0, optionally with sand hanging over the landing. */
function cliff(falling: boolean): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -2; x <= 3; x += 1)
    for (let z = -2; z <= 2; z += 1) {
      world.load({ x, y: 62, z }, x <= 0 ? SOLID : AIR);
      world.load({ x, y: 59, z }, x >= 1 ? SOLID : AIR);
      for (const y of [60, 61, 63, 64, 65]) world.load({ x, y, z }, AIR);
    }
  if (falling) world.load({ x: 1, y: 62, z: 0 }, { stateId: 12, traits: { falling: true } });
  return world;
}
/** Solid rock at y 62 and 63 with the bot's own cell open; the east cell holds lava beside the route when asked. */
function lavaShelf(lavaBeside: boolean): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -3; x <= 3; x += 1)
    for (let z = -3; z <= 3; z += 1) {
      world.load({ x, y: 62, z }, SOLID);
      world.load({ x, y: 63, z }, SOLID);
      for (let y = 64; y <= 66; y += 1) world.load({ x, y, z }, AIR);
    }
  world.load({ x: 1, y: 63, z: 0 }, AIR);
  if (lavaBeside) world.load({ x: 2, y: 63, z: 1 }, { stateId: 90, traits: { empty: false, liquid: "lava" } });
  return world;
}
/** A one-block current across the east cell, deepened, or submerged to the given height. */
function ford(liquidSource: boolean, ...more: Array<[Cell, Parameters<MemoryWorld["load"]>[1]]>): MemoryWorld {
  return flat([{ x: 1, y: 63, z: 0 }, water(liquidSource)], ...more);
}

const OFFERS: readonly OfferRow[] = [
  {
    shape: "a floor whose corner the bot stands on",
    world: () => {
      const world = new MemoryWorld();
      for (let x = -1; x <= 2; x += 1)
        for (let z = -1; z <= 2; z += 1) {
          world.load({ x, y: 61, z }, SOLID);
          for (let y = 62; y <= 65; y += 1) world.load({ x, y, z }, AIR);
        }
      return world;
    },
    lacks: ["drop@1,*,1"],
  },
  { shape: "lava in the next cell", world: () => flat([{ x: 1, y: 63, z: 0 }, LAVA]), lacks: ["*@1,*,0"] },
  {
    shape: "a passage that would open beneath lava",
    world: () => flat([{ x: 1, y: 63, z: 0 }, SOLID], [{ x: 1, y: 64, z: 0 }, SOLID], [{ x: 1, y: 65, z: 0 }, LAVA]),
    lacks: ["*@1,63,0"],
  },
  {
    shape: "rock beneath, with direct downward excavation disabled",
    world: () => flat([{ x: 0, y: 61, z: 0 }, SOLID], [{ x: 1, y: 61, z: 0 }, SOLID]),
    options: { policy: { allowDownward: false } },
    has: ["drop@*,*,*"],
    lacks: ["downward@*,*,*"],
  },
  {
    shape: "a tread the route already stood on",
    world: () => flat([{ x: 1, y: 61, z: 0 }, SOLID], [{ x: 1, y: 64, z: 0 }, SOLID]),
    options: { protectedFeet: new Set([blockKey({ x: 1, y: 63, z: 0 })]) },
    lacks: ["*@1,62,0"],
  },
  {
    shape: "no support under the takeoff",
    world: () => flat([{ x: 0, y: 62, z: 0 }, AIR]),
    lacks: ["jump@*,*,*", "sprint_jump@*,*,*"],
  },
  { shape: "flat ground with open sky", world: () => flat([{ x: 1, y: 66, z: 0 }, AIR]), lacks: ["jump@*,*,*"] },
  {
    shape: "a one-block hole east",
    world: () => flat([{ x: 1, y: 66, z: 0 }, AIR], [{ x: 1, y: 62, z: 0 }, AIR]),
    has: ["jump@*,*,*"],
  },
  {
    shape: "a gap two cells away, with runway before it",
    world: () => flat([{ x: 2, y: 62, z: 0 }, AIR]),
    lacks: ["jump@*,*,*", "sprint_jump@*,*,*", "parkour@*,*,*"],
  },
  { shape: "a three-block gap", world: () => parkourRunway(3), has: ["parkour@*,*,*"] },
  {
    shape: "a three-block gap with parkour switched off",
    world: () => parkourRunway(3),
    options: { policy: { allowParkour: false } },
    lacks: ["jump@*,*,*", "sprint_jump@*,*,*", "parkour@*,*,*"],
  },
  { shape: "a block on the diagonal", world: () => flat([{ x: 1, y: 63, z: 1 }, SOLID]), has: ["*@1,64,1"] },
  {
    shape: "a block on the diagonal with diagonal ascent switched off",
    world: () => flat([{ x: 1, y: 63, z: 1 }, SOLID]),
    options: { policy: { allowDiagonalAscend: false } },
    lacks: ["*@1,64,1"],
  },
  {
    shape: "a block on the diagonal under an obstructed corner",
    world: () => flat([{ x: 1, y: 63, z: 1 }, SOLID], [{ x: 1, y: 65, z: 0 }, SOLID]),
    lacks: ["*@1,64,1"],
  },
  {
    shape: "a sprint whose look-ahead cell is prohibited",
    world: () => flatWorld(),
    options: {
      policy: {
        decideStep: (x: number) =>
          x === 2 ? { kind: "prohibited" as const, reason: "unsafe sprint look-ahead" } : { kind: "allowed" as const },
      },
    },
    has: ["walk@1,63,0"],
    lacks: ["sprint@1,63,0"],
  },
  { shape: "a two-block gap from a short takeoff", world: () => takeoff(2, "short"), has: ["jump@*,*,*"] },
  { shape: "a three-block gap from a short takeoff", world: () => takeoff(3, "short"), lacks: ["*@3,*,*", "*@4,*,*"] },
  {
    shape: "a two-block gap from a prohibited takeoff",
    world: () => takeoff(2, "prohibited"),
    lacks: ["jump@*,*,*", "sprint_jump@*,*,*", "parkour@*,*,*"],
  },
  {
    shape: "standing in water with scaffold to spare",
    world: () =>
      flat([
        { x: 0, y: 63, z: 0 },
        { ...water(true), traits: { empty: true, liquid: "water", liquidSource: true } },
      ]),
    options: { scaffolds: 4, policy: { allowPlacing: true, scaffold: { stateId: 1, itemType: 1, reserve: 0 } } },
    lacks: ["pillar@*,*,*"],
  },
  {
    shape: "a short fall into a supported water source",
    world: () => flat([{ x: 1, y: 61, z: 0 }, SOLID], [{ x: 1, y: 62, z: 0 }, water(true)]),
    has: ["drop@1,*,*"],
  },
  {
    shape: "a short fall into supported flowing water",
    world: () => flat([{ x: 1, y: 61, z: 0 }, SOLID], [{ x: 1, y: 62, z: 0 }, water(false)]),
    has: ["drop@1,*,*"],
  },
  {
    shape: "a rock cell with nothing beside it",
    world: () => lavaShelf(false),
    feet: { x: 1, y: 63, z: 0 },
    has: ["*@2,63,*"],
  },
  {
    shape: "a rock cell laterally retaining lava",
    world: () => lavaShelf(true),
    feet: { x: 1, y: 63, z: 0 },
    lacks: ["*@2,63,*"],
  },
  {
    shape: "a mined hole under flowing water",
    world: () =>
      flat(
        [{ x: 1, y: 61, z: 0 }, SOLID],
        [{ x: 1, y: 62, z: 0 }, water(false)],
        [{ x: 1, y: 63, z: 0 }, water(false)],
      ),
    has: ["drop@1,62,0"],
  },
  { shape: "flat ground, well fed", world: () => flatWorld(), has: ["sprint@*,*,*"] },
  // Minecraft refuses to sprint at or below six food. Offering the edge anyway
  // prices walking at sprint speed and makes a three-block sprint_jump a fall.
  {
    shape: "flat ground, hungry",
    world: () => flatWorld(),
    options: { player: { food: 6, effects: {}, aquaAffinity: false, breathesUnderWater: false } },
    has: ["walk@*,*,*"],
    lacks: ["sprint@*,*,*"],
  },
  { shape: "a three-block drop off a shelf", world: () => cliff(false), has: ["drop@1,*,*"] },
  // Sand over the landing falls in behind the bot and buries the cell the
  // route just claimed, failing the next step's preconditions.
  { shape: "a three-block drop under a falling column", world: () => cliff(true), lacks: ["drop@1,*,*"] },
  { shape: "a full-height block east", world: () => flat([{ x: 1, y: 63, z: 0 }, SOLID]), has: ["step_up@1,*,*"] },
  // A fence is a full-collision block one and a half blocks tall. Judged only
  // by "does it have collision", the planner offers a step onto its top and the
  // bot jumps at the fence for as long as its patience lasts. Baritone keeps
  // fences, walls, and gates out of `canWalkOn` for the same reason.
  { shape: "a fence east", world: () => flat([{ x: 1, y: 63, z: 0 }, FENCE]), lacks: ["step_up@1,*,*"] },
  {
    shape: "a carpet east",
    world: () => flat([{ x: 1, y: 63, z: 0 }, CARPET]),
    has: ["*@1,63,0"],
    lacks: ["step_up@1,64,*"],
  },
  {
    shape: "a two-deep hole full of water",
    world: () => flat([{ x: 0, y: 63, z: 0 }, water(false)], [{ x: 0, y: 64, z: 0 }, water(false)]),
    has: ["swim@0,64,0"],
  },
  {
    shape: "a three-deep hole full of water",
    world: () =>
      flat(
        [{ x: 0, y: 63, z: 0 }, water(false)],
        [{ x: 0, y: 64, z: 0 }, water(false)],
        [{ x: 0, y: 65, z: 0 }, water(false)],
      ),
    lacks: ["swim@0,64,0"],
  },
  { shape: "a shallow water source across the way", world: () => ford(true), has: ["*@1,63,0"] },
  { shape: "a shallow current across the way", world: () => ford(false), has: ["*@1,63,0"] },
  {
    shape: "a current with no floor under it",
    world: () => ford(false, [{ x: 1, y: 62, z: 0 }, AIR]),
    lacks: ["*@1,63,0"],
  },
  {
    shape: "a current two blocks deep with air above",
    world: () => ford(false, [{ x: 1, y: 64, z: 0 }, water(false)]),
    has: ["*@1,63,0"],
  },
  {
    shape: "a current three blocks deep",
    world: () => ford(false, [{ x: 1, y: 64, z: 0 }, water(false)], [{ x: 1, y: 65, z: 0 }, water(false)]),
    lacks: ["*@1,63,0"],
  },
  // Source water must obey the same air boundary; raw passability used to
  // admit this fully submerged journey while rejecting an identical current.
  {
    shape: "a source three blocks deep",
    world: () => ford(true, [{ x: 1, y: 64, z: 0 }, water(true)], [{ x: 1, y: 65, z: 0 }, water(true)]),
    lacks: ["*@1,63,0"],
  },
  {
    shape: "a vine under headroom that cannot be broken",
    world: () => vineShaft({ stateId: 1, traits: { safeToBreak: false } }),
    lacks: ["climb@0,64,0"],
  },
  // Whatever the price, the step is still offered. A prohibition would make a
  // doorway with a zombie in it unreachable; a price lets the search decide.
  {
    shape: "flat ground with a ruinously priced cell east",
    world: () => flatWorld(),
    options: { stepField: fieldAt({ x: 1, z: 0 }, 10_000) },
    has: ["*@1,*,0"],
  },
];

test("the catalogue offers and withholds movements by the shape of the ground", () => {
  for (const row of OFFERS) {
    const movements = generateFrom(row.world(), row.feet ?? ORIGIN, row.options);
    const offered = [
      ...new Set(
        movements.map(
          (movement) => `${movement.step.kind}@${movement.step.to.x},${movement.step.to.y},${movement.step.to.z}`,
        ),
      ),
    ].sort();
    for (const pattern of row.has ?? [])
      assert.ok(
        movements.some((movement) => offers(movement, pattern)),
        `${row.shape}: expected ${pattern} among ${offered.join(" ")}`,
      );
    for (const pattern of row.lacks ?? [])
      assert.equal(
        movements.some((movement) => offers(movement, pattern)),
        false,
        `${row.shape}: must not offer ${pattern}, offered ${offered.join(" ")}`,
      );
  }
});

// ── The shape of one movement ────────────────────────────────────────────────

test("a descent retains its landing floor as an execution precondition", () => {
  const world = flat([{ x: 0, y: 63, z: 0 }, SOLID], [{ x: 1, y: 64, z: 0 }, SOLID]);
  const descent = generateFrom(world, { x: 0, y: 64, z: 0 }).find(
    ({ step }) => step.kind === "drop" && step.to.x === 1 && step.to.y === 63 && step.to.z === 0,
  );
  assert.ok(descent);
  const floor = descent.step.preconditions.find(
    ({ position }) => position.x === 1 && position.y === 62 && position.z === 0,
  );
  assert.ok(floor);
  assert.ok(floor.expected.matches(world.blockAt(1, 62, 0)));
  world.load({ x: 1, y: 62, z: 0 }, AIR);
  assert.equal(floor.expected.matches(world.blockAt(1, 62, 0)), false);
});

test("a short stalagmite cannot be a step-up tread or a level landing", () => {
  for (const height of [0.6875, 0.875]) {
    const tip = {
      stateId: 2,
      collisionShapes: [{ minX: 0.25, minY: 0, minZ: 0.25, maxX: 0.75, maxY: height, maxZ: 0.75 }],
    };
    const world = flat([{ x: 1, y: 63, z: 0 }, tip], [{ x: 1, y: 62, z: 1 }, tip]);
    const movements = generateFrom(world, ORIGIN);
    assert.equal(
      movements.some(({ step }) => step.kind === "step_up" && step.to.x === 1 && step.to.z === 0),
      false,
    );
    assert.equal(movements.some(to(1, 63, 1)), false);
  }
});

test("the movement catalogue can excavate one supported stair downward", () => {
  const world = flat([{ x: 1, y: 61, z: 0 }, SOLID], [{ x: 1, y: 64, z: 0 }, SOLID]);
  const descending = generateFrom(world, ORIGIN).find(to(1, 62, 0));
  assert.equal(descending?.step.kind, "drop");
  assert.ok(descending && breaksAt(descending, 1, 64));
});

test("one passage through a two-block door activates the shared door once", () => {
  const doorTraits = { openable: true, open: false, activationGroup: "oak_door" } as const;
  const world = flat(
    [
      { x: 1, y: 63, z: 0 },
      { stateId: 10, traits: doorTraits },
    ],
    [
      { x: 1, y: 64, z: 0 },
      { stateId: 11, traits: { ...doorTraits, upperHalf: true } },
    ],
  );
  const movement = generateFrom(world, ORIGIN, { policy: { allowDoors: true } }).find(to(1, 63, 0));

  assert.ok(movement);
  assert.equal(movement.step.operations.filter((operation) => operation.kind === "activate").length, 1);
  assert.equal(movement.step.effects.filter((effect) => effect.kind === "activate").length, 2);
});

// Plan 2026-12-28-fix-water-body, Task 3: no route plans one dig longer than a breath with the eyes under water.
/** A stone floor, a water column at x 0 with open air above its surface, and one stone block east at feet height. */
function wetColumnWithStoneEast(headCell = "water", extraStone: readonly number[] = []): MemoryWorld {
  const world = new MemoryWorld();
  const bot = createFakeBot().bot;
  for (let x = -1; x <= 2; x += 1) for (let z = -1; z <= 1; z += 1) {
    loadNamedBlock(world, bot, { x, y: 62, z }, "stone");
    for (let y = 63; y <= 65; y += 1) world.load({ x, y, z }, AIR);
  }
  loadNamedBlock(world, bot, { x: 0, y: 63, z: 0 }, "water");
  loadNamedBlock(world, bot, { x: 0, y: 64, z: 0 }, headCell);
  for (const y of [63, ...extraStone]) loadNamedBlock(world, bot, { x: 1, y, z: 0 }, "stone");
  return world;
}
/** Every dig priced at `ticks`, whatever the body's eyes; the dig context says where the body breathes. */
const pricedDigs = (ticks: number) => ({ digTimeEstimator: { estimate: () => ticks } });
const wetEyes = { submergedAtEyes: true, eyesWetStanding: true };

test("a body with its eyes under water is offered no row whose single dig outlasts one breath", () => {
  const world = wetColumnWithStoneEast();
  const walkEast = (digContext: Partial<DigContext>) =>
    generateFrom(world, ORIGIN, { policy: pricedDigs(750), digContext }).some(to(1, 63, 0));
  assert.equal(walkEast({ submergedAtEyes: true, eyesWetStanding: false }), true, "control: submerged body, dry eyes, the dig is offered");
  assert.equal(walkEast(wetEyes), false, "stone by hand (750 ticks) under water is not planned");
  assert.equal(walkEast({ ...wetEyes, breathesUnderWater: true }), true, "Water Breathing lifts the limit");
});

test("the longest wet dig is compared with 195 ticks, so 195 is planned and 196 is not", () => {
  for (const [ticks, offered] of [[195, true], [196, false]] as const) {
    const world = wetColumnWithStoneEast();
    assert.equal(generateFrom(world, ORIGIN, { policy: pricedDigs(ticks), digContext: wetEyes }).some(to(1, 63, 0)), offered, `${ticks} ticks`);
  }
});

test("two wet digs of 115 ticks in one row are offered: the longest single dig counts, not their sum", () => {
  const world = wetColumnWithStoneEast("water", [64]);
  assert.equal(generateFrom(world, ORIGIN, { policy: pricedDigs(115), digContext: wetEyes }).some(to(1, 63, 0)), true);
});

test("a falling column under water is priced as one dig: its digs' ticks add up, so 97 twice is planned and 98 twice is not", () => {
  for (const [ticks, offered] of [[97, true], [98, false]] as const) {
    const world = wetColumnWithStoneEast();
    loadNamedBlock(world, createFakeBot().bot, { x: 1, y: 64, z: 0 }, "gravel");
    assert.equal(generateFrom(world, ORIGIN, { policy: pricedDigs(ticks), digContext: wetEyes }).some(to(1, 63, 0)), offered, `${ticks} ticks each`);
  }
});

test("the standing eyes are wet in a column of water with level 2 or a source, and dry at level 3", () => {
  for (const [head, wet] of [["water[level=3]", false], ["water[level=2]", true], ["water", true]] as const) {
    const world = wetColumnWithStoneEast(head);
    assert.equal(eyesWetStandingAt((x, y, z) => world.blockAt(x, y, z), ORIGIN), wet, head);
  }
});

test("the movement catalogue does not invent vertical swim edges", () => {
  const world = flat(
    [{ x: 0, y: 63, z: 0 }, water(false)],
    [{ x: 0, y: 64, z: 0 }, water(false)],
    [{ x: 0, y: 62, z: 0 }, water(false)],
  );
  assert.equal(
    generateFrom(world, ORIGIN, { onGround: false }).some(({ step }) => step.kind === "swim" && step.to.y !== 63),
    false,
  );
});

test("direct downward excavation is enabled by default and breaks only the block beneath the bot", () => {
  const world = flat([{ x: 0, y: 61, z: 0 }, SOLID], [{ x: 1, y: 61, z: 0 }, SOLID]);
  const downward = generateFrom(world, ORIGIN).find((movement) => movement.step.kind === "downward");

  assert.ok(downward);
  assert.deepEqual(downward.step.to, { x: 0, y: 62, z: 0 });
  assert.deepEqual(
    downward.step.operations.map((operation) => operation.kind),
    ["break", "move"],
  );
  assert.deepEqual(downward.step.effects, [{ kind: "break", position: { x: 0, y: 62, z: 0 }, stateId: 0 }]);
});

test("A star chooses direct downward excavation for an aligned deep goal", () => {
  const world = new MemoryWorld();
  for (let x = -3; x <= 3; x += 1)
    for (let z = -3; z <= 3; z += 1) {
      for (let y = 60; y <= 63; y += 1) world.load({ x, y, z }, SOLID);
      for (let y = 64; y <= 66; y += 1) world.load({ x, y, z }, AIR);
    }
  const goal = exactBlockGoal({ x: 0, y: 61, z: 0 }).resolve(observation(0, 64, 0));
  assert.equal(goal.kind, "active");
  if (goal.kind !== "active") return;
  const search = new IncrementalSearch({
    id: "direct-downward",
    start: planningStart({ x: 0, y: 64, z: 0 }),
    goal,
    now: () => 0,
    context: { world, policy: createMovementPolicy(), player: WELL_FED, catalogue: createMovementCatalogue() },
  });
  const result = search.advance({ maximumExpansions: 1_000 });

  assert.equal(result.kind, "complete");
  if (result.kind !== "complete") return;
  assert.deepEqual(
    result.plan.steps.map((step) => step.kind),
    ["downward", "downward", "downward"],
  );
  assert.deepEqual(
    result.plan.steps.map((step) => step.to),
    [
      { x: 0, y: 63, z: 0 },
      { x: 0, y: 62, z: 0 },
      { x: 0, y: 61, z: 0 },
    ],
  );
});

test("with direct downward excavation disabled, A star reaches the same deep goal by a staircase", () => {
  const world = new MemoryWorld();
  for (let x = -6; x <= 6; x += 1)
    for (let z = -6; z <= 6; z += 1) {
      for (let y = 55; y <= 63; y += 1) world.load({ x, y, z }, SOLID);
      for (let y = 64; y <= 66; y += 1) world.load({ x, y, z }, AIR);
    }
  const goal = exactBlockGoal({ x: 0, y: 61, z: 0 }).resolve(observation(0, 64, 0));
  assert.equal(goal.kind, "active");
  if (goal.kind !== "active") return;
  const search = new IncrementalSearch({
    id: "no-direct-downward",
    start: planningStart({ x: 0, y: 64, z: 0 }),
    goal,
    now: () => 0,
    context: {
      world,
      policy: createMovementPolicy({ allowDownward: false }),
      player: WELL_FED,
      catalogue: createMovementCatalogue(),
    },
  });
  const result = search.advance({ maximumExpansions: 20_000 });

  assert.equal(result.kind, "complete");
  if (result.kind !== "complete") return;
  assert.deepEqual(result.plan.steps.at(-1)?.to, { x: 0, y: 61, z: 0 });
  assert.equal(result.plan.steps.some((step) => step.kind === "downward"), false);
  for (const step of result.plan.steps)
    assert.ok(
      step.to.y >= step.from.y || step.to.x !== step.from.x || step.to.z !== step.from.z,
      `no step descends in its own column: ${step.kind} ${JSON.stringify(step.from)} -> ${JSON.stringify(step.to)}`,
    );
});

test("a step up clears the takeoff headroom needed to jump", () => {
  const world = flat([{ x: 1, y: 63, z: 0 }, SOLID], [{ x: 0, y: 65, z: 0 }, SOLID], [{ x: 0, y: 66, z: 0 }, AIR]);
  const ascending = generateFrom(world, ORIGIN, {
    policy: {
      evaluateBreak: (_block, position) => ({
        decision:
          position.x === 1 && position.y === 63
            ? { kind: "prohibited", reason: "use the block as the step" }
            : { kind: "allowed" },
        tool: { itemType: null, expectedTicks: 20 },
      }),
    },
  }).find(to(1, 64, 0));
  assert.equal(ascending?.step.kind, "step_up");
  assert.ok(ascending && breaksAt(ascending, 0, 65));
});

test("an exposed solid tread is stepped onto instead of dug through", () => {
  const towardTread = generateFrom(flat([{ x: 1, y: 63, z: 0 }, SOLID]), ORIGIN).find(
    (movement) => movement.step.to.x === 1 && movement.step.to.z === 0,
  );
  assert.equal(towardTread?.step.kind, "step_up");
  assert.equal(towardTread?.step.to.y, 64);
  assert.ok(towardTread && !breaksAt(towardTread, 1, 63));
});

test("a missing adjacent stair tread can be placed and ascended in one movement", () => {
  const repair = generateFrom(flatWorld(), ORIGIN, {
    scaffolds: 1,
    policy: { scaffold: { itemType: 1, stateId: 1, reserve: 0 } },
  }).find((movement) => movement.step.kind === "step_up" && movement.step.to.x === 1 && movement.step.to.y === 64);

  assert.ok(repair);
  assert.deepEqual(
    repair.step.operations.map((operation) => operation.kind),
    ["place", "move"],
  );
  assert.deepEqual(repair.step.effects, [{ kind: "place", position: { x: 1, y: 63, z: 0 }, stateId: 1 }]);
  assert.equal(repair.state.node.remainingScaffolds, 0);
});

test("an axis block is placed in the state its support face produces", () => {
  const bridge = generateFrom(flat([{ x: 1, y: 62, z: 0 }, AIR]), ORIGIN, {
    scaffolds: 1,
    policy: { scaffold: { itemType: 1, stateId: 12, stateIdByAxis: { x: 11, y: 12, z: 13 }, reserve: 0 } },
  }).find((movement) => movement.step.kind === "walk" && movement.step.to.x === 1 && movement.step.to.y === 63);
  assert.ok(bridge);
  const placement = bridge.step.operations.find((operation) => operation.kind === "place");
  assert.ok(placement && placement.kind === "place");
  // Set against the block the bot stands on, so the server aligns it along x.
  assert.deepEqual(placement.placement.support, { x: 0, y: 62, z: 0 });
  assert.equal(placement.placement.stateId, 11);
  assert.deepEqual(bridge.step.effects, [{ kind: "place", position: { x: 1, y: 62, z: 0 }, stateId: 11 }]);
});

test("a pillar step clears the destination feet cell before placing beneath it", () => {
  const pillar = generateFrom(flat([{ x: 0, y: 64, z: 0 }, SOLID]), ORIGIN, {
    scaffolds: 1,
    policy: { allowPlacing: true, scaffold: { itemType: 1, stateId: 1, reserve: 0 } },
  }).find(to(0, 64, 0));
  assert.equal(pillar?.step.kind, "pillar");
  assert.deepEqual(
    pillar?.step.operations.map((operation) => operation.kind),
    ["break", "place", "move"],
  );
});

test("a diagonal is charged for the distance it actually covers", () => {
  const moves = generateFrom(flatWorld(), ORIGIN);
  const cardinal = moves.find((move) => move.step.to.x === 1 && move.step.to.z === 0);
  const diagonal = moves.find((move) => move.step.to.x === 1 && move.step.to.z === 1);
  assert.ok(cardinal && diagonal);
  // Equal cost per block is the property that matters: an unscaled diagonal was
  // cheaper per block than a straight sprint and biased routes into zigzags.
  assert.equal(cardinal.step.cost.total, 4);
  assert.ok(Math.abs(diagonal.step.cost.total - 4 * Math.SQRT2) < 1e-9);
  assert.equal(diagonal.step.kind, "sprint");
});

test("no level movement is cheaper per block than the horizontal estimate", () => {
  // Horizontal travel is charged at the cheapest movement that can deliver it,
  // a four-tick sprint, so the estimate never over-promises on level ground.
  //
  // The whole estimate is still not admissible, and is not claimed to be: it
  // sums its axis components the way Baritone's `GoalBlock` sums `GoalXZ` and
  // `GoalYLevel`, while one movement can cover both at once — a drop travels a
  // block sideways as it falls three. This asserts the horizontal term alone,
  // which is the part that is a genuine floor.
  const world = flatWorld();
  for (let x = -5; x <= 5; x += 1) world.load({ x, y: 62, z: 3 }, AIR);
  for (const feet of [ORIGIN, { x: 0, y: 63, z: 2 }])
    for (const move of generateFrom(world, feet)) {
      const { from, to: end } = move.step;
      if (end.y !== from.y) continue;
      const length = Math.hypot(end.x - from.x, end.z - from.z);
      if (length === 0) continue;
      assert.ok(
        move.step.cost.total / length >= HORIZONTAL_TICKS_PER_BLOCK - 1e-9,
        `${move.step.kind} costs ${move.step.cost.total / length} per block, below the ${HORIZONTAL_TICKS_PER_BLOCK} estimate`,
      );
    }
});

test("parkour clears a four-block gap instead of duplicating jump", () => {
  const crossing = generateFrom(parkourRunway(3), ORIGIN, { policy: { allowParkour: true } }).filter(
    (move) => move.step.to.x > 0 && move.step.to.z === 0,
  );
  assert.deepEqual(
    crossing.map((move) => `${move.step.kind}->${move.step.to.x}`),
    ["parkour->4"],
  );
  assert.equal(new Set(crossing.map((move) => move.step.to.x)).size, crossing.length);
});

test("a gap jump rejects a ceiling in the fourth cell above the takeoff feet", () => {
  for (const distance of [2, 3, 4]) {
    const world = runway([-2, distance + 2], (x) => x > 0 && x < distance, [0, 0]);
    const crosses = ({ step }: GeneratedMovement) => step.to.x === distance && step.to.z === 0;
    assert.ok(generateFrom(world, ORIGIN).some(crosses), `open span ${distance}`);
    world.load({ x: distance - 1, y: 66, z: 0 }, SOLID);
    assert.equal(generateFrom(world, ORIGIN).some(crosses), false, `obstructed span ${distance}`);
  }
});

// ── A gap jump and an openable block's panel (plan 2026-12-24-r64-body Task 8) ───────────────

/** An open door's panel on the cell's east side: a jump along x or z keeps 0.8125 of the width. */
const EAST_PANEL = { minX: 0.8125, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 };
const OPEN_DOOR = { stateId: 20, collisionShapes: [EAST_PANEL], traits: { empty: false, openable: true, open: true, activationGroup: "oak_door" } };
const CLOSED_DOOR = { ...OPEN_DOOR, stateId: 21, traits: { ...OPEN_DOOR.traits, open: false } };

/** One row along x: a gap before the landing at x `span`, which stands `rise` blocks above the takeoff. */
function gapLane(span: number, rise: 0 | 1): MemoryWorld {
  const world = runway([-2, span + 2], (x) => x > 0 && x < span, [0, 0]);
  if (rise === 1) for (let x = span; x <= span + 2; x += 1) world.load({ x, y: 63, z: 0 }, SOLID);
  return world;
}

function jumpsTo(world: MemoryWorld, span: number, rise: 0 | 1): boolean {
  return generateFrom(world, ORIGIN).some(({ step }) =>
    ["jump", "sprint_jump", "parkour"].includes(step.kind) && step.to.x === span && step.to.y === 63 + rise && step.to.z === 0);
}

/** One row per cell a jump's body passes or lands in: the panel in that cell alone takes the jump away. */
const PANEL_CELLS: readonly { readonly name: string; readonly span: number; readonly rise: 0 | 1; readonly cell: readonly [number, number]; readonly door?: typeof CLOSED_DOOR }[] = [
  { name: "the landing feet, span 2", span: 2, rise: 0, cell: [2, 63] },
  { name: "the landing feet, span 3", span: 3, rise: 0, cell: [3, 63] },
  { name: "the landing feet, span 4", span: 4, rise: 0, cell: [4, 63] },
  { name: "the landing feet, rising span 2", span: 2, rise: 1, cell: [2, 64] },
  { name: "the landing feet, rising span 3", span: 3, rise: 1, cell: [3, 64] },
  { name: "the landing head", span: 3, rise: 0, cell: [3, 64] },
  { name: "the cell above a rising landing's head", span: 3, rise: 1, cell: [3, 66] },
  { name: "a crossed cell at landing height", span: 3, rise: 0, cell: [1, 63] },
  { name: "a crossed cell at head height", span: 3, rise: 0, cell: [1, 64] },
  { name: "a crossed cell two above the landing height", span: 3, rise: 0, cell: [1, 65] },
  { name: "a crossed cell three above the takeoff", span: 3, rise: 0, cell: [1, 66] },
  { name: "the lip a rising jump passes at takeoff height", span: 3, rise: 1, cell: [2, 63] },
  { name: "the landing feet, the door closed for the route to open", span: 3, rise: 0, cell: [3, 63], door: CLOSED_DOOR },
];

for (const { name, span, rise, cell: [x, y], door = OPEN_DOOR } of PANEL_CELLS) {
  test(`no gap jump with a door's panel in ${name}`, () => {
    const world = gapLane(span, rise);
    assert.ok(jumpsTo(world, span, rise), "the jump is offered without the door");
    world.load({ x, y, z: 0 }, door);
    assert.equal(jumpsTo(world, span, rise), false);
  });
}

/** Cells just outside the ones a jump's body passes: a panel there takes nothing from it. */
const CLEAR_CELLS: readonly { readonly name: string; readonly span: number; readonly rise: 0 | 1; readonly cell: readonly [number, number] }[] = [
  { name: "the gap below the crossed cells", span: 3, rise: 0, cell: [2, 62] },
  { name: "four above the takeoff", span: 3, rise: 0, cell: [1, 67] },
  { name: "the gap below a rising jump's lip", span: 3, rise: 1, cell: [2, 62] },
  { name: "the cell two above a rising landing's head", span: 3, rise: 1, cell: [3, 67] },
];

for (const { name, span, rise, cell: [x, y] } of CLEAR_CELLS) {
  test(`a gap jump stays with an open door's panel in ${name}`, () => {
    const world = gapLane(span, rise);
    world.load({ x, y, z: 0 }, OPEN_DOOR);
    assert.ok(jumpsTo(world, span, rise));
  });
}

test("a gap jump keeps an openable cell with no box, a thin floor cover and a climbable on its way", () => {
  const kept = [
    { name: "an open gate at the landing", cell: [3, 63], block: { stateId: 22, collisionShapes: [], traits: { empty: false, openable: true, open: true } } },
    { name: "a thin cover at the landing", cell: [3, 63], block: { stateId: 23, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 0.0625, maxZ: 1 }], traits: { empty: false } } },
    { name: "a climbable plate crossed at head height", cell: [1, 64], block: { stateId: 24, collisionShapes: [EAST_PANEL], traits: { empty: false, climbable: true } } },
  ] as const;
  for (const { name, cell: [x, y], block } of kept) {
    const world = gapLane(3, 0);
    world.load({ x, y, z: 0 }, block);
    assert.ok(jumpsTo(world, 3, 0), name);
  }
});

/** A walk and a step up into the cell are run to their end in `execution/door-panel-entry.test.ts`. */
test("a diagonal is still offered into an open door's cell", () => {
  const world = runway([-2, 2], () => false, [-1, 1]);
  world.load({ x: 1, y: 63, z: 1 }, OPEN_DOOR);
  assert.ok(generateFrom(world, ORIGIN).some((movement) => offers(movement, "*@1,63,1")));
});

test("with no block to bridge with, a doorway behind a pit is no path", () => {
  const world = runway([-2, 5], (x) => x === 1, [0, 0]);
  world.load({ x: 2, y: 63, z: 0 }, OPEN_DOOR);
  world.load({ x: 2, y: 64, z: 0 }, OPEN_DOOR);
  const goal = exactBlockGoal({ x: 4, y: 63, z: 0 }).resolve(observation(0, 63, 0));
  assert.equal(goal.kind, "active");
  if (goal.kind !== "active") return;
  const search = new IncrementalSearch({
    id: "doorway-past-pit",
    start: planningStart(ORIGIN),
    goal,
    now: () => 0,
    context: { world, policy: createMovementPolicy({ allowDigging: false, allowPlacing: false }), player: WELL_FED, catalogue: createMovementCatalogue() },
  });
  const result = search.advance({ maximumExpansions: 20_000 });
  assert.equal(result.kind, "no_path");
  assert.ok(result.evidence.visited <= 7, `visited ${result.evidence.visited} of the 7 standable cells`);
});

test("parkour is enabled by default", () => {
  assert.equal(createMovementPolicy().allowParkour, true);
});

test("a block that answers a right-click is not used as a placement support", () => {
  const world = new MemoryWorld();
  for (let x = -2; x <= 2; x += 1)
    for (let z = -2; z <= 2; z += 1) {
      world.load({ x, y: 62, z }, x === 0 && z === 0 ? SOLID : AIR);
      for (let y = 63; y <= 65; y += 1) world.load({ x, y, z }, AIR);
    }
  const options: GenerateOptions = {
    scaffolds: 8,
    policy: { scaffold: { stateId: 1, itemType: 1, reserve: 0 }, allowPlacing: true },
  };
  const places = (moves: GeneratedMovement[]) =>
    moves.some((move) => move.step.operations.some((operation) => operation.kind === "place"));
  assert.ok(places(generateFrom(world, ORIGIN, options)));
  // A chest face opens the chest instead of accepting the block, so the
  // placement never lands and the route replans onto the same support.
  world.load({ x: 0, y: 62, z: 0 }, { stateId: 54, traits: { interactive: true } });
  assert.equal(places(generateFrom(world, ORIGIN, options)), false);
});

test("a bot just below the ocean surface can rise without a floor beneath it", () => {
  const world = new MemoryWorld();
  for (let x = -2; x <= 2; x++)
    for (let z = -2; z <= 2; z++) for (let y = 60; y <= 67; y++) world.load({ x, y, z }, y <= 64 ? water(true) : AIR);
  assert.deepEqual(
    generateFrom(world, ORIGIN).map(({ step }) => ({ kind: step.kind, to: step.to })),
    [{ kind: "swim", to: { x: 0, y: 64, z: 0 } }],
    "The escape is upward to air, not a submerged crossing.",
  );
  assert.equal(generateFrom(world, { x: 0, y: 64, z: 0 }).filter(({ step }) => step.kind === "swim").length, 8);
  world.load({ x: 0, y: 65, z: 0 }, SOLID);
  assert.equal(generateFrom(world, ORIGIN).length, 0, "A solid roof must still prevent surfacing.");
});

/**
 * A vine the bot is standing in, climbing upward, with the cell its head would
 * enter carved to order.
 *
 * Observed live on 2026-09-04: the bot had earlier placed a cobblestone in the
 * middle of a vine shaft it later wanted to climb. Pathfinder offered the climb
 * anyway, the bot jammed against the block, and nothing ever broke it, because
 * the climb had never looked at the cell above its destination at all.
 */
function vineShaft(head: { stateId: number; traits?: Record<string, unknown> } | null): MemoryWorld {
  const world = flatWorld();
  // The flat world stops at y 65; a dig reads the column above its target, so
  // the shaft needs open air over it to be judged at all.
  for (let x = -1; x <= 1; x += 1)
    for (let z = -1; z <= 1; z += 1) for (const y of [66, 67]) world.load({ x, y, z }, AIR);
  const vine = { stateId: 7, collisionShapes: [], traits: { empty: true, climbable: true } };
  world.load({ x: 0, y: 63, z: 0 }, vine);
  world.load({ x: 0, y: 64, z: 0 }, vine);
  if (head) world.load({ x: 0, y: 65, z: 0 }, head as never);
  return world;
}

/** The upward climb out of the bot's cell, if the catalogue offers one. */
function climbUpFrom(world: MemoryWorld) {
  return generateFrom(world, ORIGIN).find((movement) => movement.step.kind === "climb" && movement.step.to.y === 64);
}

test("a climb up a vine breaks only what blocks its headroom", () => {
  const open = climbUpFrom(vineShaft(null));
  assert.equal(open?.step.to.y, 64);
  assert.deepEqual(
    open?.step.operations.filter((operation) => operation.kind === "break"),
    [],
  );

  const blocked = climbUpFrom(vineShaft({ stateId: 1 }));
  assert.equal(blocked?.step.to.y, 64, "the climb is still offered when the blocking block can be broken");
  assert.deepEqual(
    blocked?.step.operations.flatMap((operation) => (operation.kind === "break" ? [operation.position] : [])),
    [{ x: 0, y: 65, z: 0 }],
  );
});

/**
 * A column is entered from above by walking over its top climbable and
 * stepping down into it. Requiring the bot to be inside already made every
 * ladder and vine a dead end from the top: on the vine-ladder-column fixture
 * the search dug through the stone beside a ladder rather than descend it.
 */
test("the cell over a vine is walkable and offers a climb down into the vine", () => {
  const world = vineShaft(null);
  world.load({ x: 1, y: 64, z: 0 }, SOLID);
  const fromLedge = generateFrom(world, { x: 1, y: 65, z: 0 });
  assert.ok(
    fromLedge.some(
      (movement) =>
        (movement.step.kind === "walk" || movement.step.kind === "sprint") &&
        movement.step.to.x === 0 &&
        movement.step.to.y === 65,
    ),
    "a vine beneath the next cell is support the body hangs in",
  );
  const fromTop = generateFrom(world, { x: 0, y: 65, z: 0 });
  assert.ok(
    fromTop.some((movement) => movement.step.kind === "climb" && movement.step.to.y === 64),
    "stepping down into the climbable is a climb",
  );
  assert.equal(
    fromTop.some((movement) => movement.step.kind === "climb" && movement.step.to.y === 66),
    false,
    "climbing up still needs the bot inside the climbable",
  );
});

const VINE = { stateId: 7, collisionShapes: [], traits: { empty: true, climbable: true } } as const;

/**
 * A climbable is support to hang in, never a pad to land on.
 *
 * It has no collision and clamps only the descent, so a body that arrives with
 * horizontal speed crosses the column's one block of width and leaves by the
 * far side still falling. Two live incidents on 2026-09-13 within two hours of
 * each other: bd95619b planned `69,94,76>73,94,76:parkour` onto a free-hanging
 * vine over a chasm, held forward and sprint through seven ticks of contact,
 * and fell nineteen blocks; 97c795ac sprinted off a ledge into a vine-supported
 * cell at -6,102,29, drifted a block sideways out of the column, and fell five.
 * A third, the same rule in the fall family, was caught by the
 * vine-ledge-entry fixture: a drop onto the top of a column settles at the
 * column's foot, not at the cell the route planned.
 *
 * Entering a column belongs to `climb`, from directly overhead at no
 * horizontal speed, and to a walking traverse from the side — which a ladder
 * shaft entered at mid-height depends on, so that one is downgraded rather
 * than refused.
 */
test("a column is never a landing: no jump onto it, no drop onto it, and a walked entry rather than a sprint", () => {
  // A four-block gap whose only landing is a free-hanging column.
  const chasm = runway([-6, 12], (x) => x >= 1);
  for (let y = 62; y <= 66; y += 1) chasm.load({ x: 4, y, z: 0 }, VINE);
  chasm.load({ x: 4, y: 67, z: 0 }, SOLID);
  assert.deepEqual(
    generateFrom(chasm, ORIGIN).filter(to(4, 63, 0)).map((movement) => movement.step.kind),
    [],
    "a gap jump cannot stop inside a column, whatever the span",
  );

  // The same column reached from the lip beside it: entry stays available.
  const lip = runway([-6, 12], (x) => x >= 1);
  for (let y = 58; y <= 66; y += 1) lip.load({ x: 1, y, z: 0 }, VINE);
  lip.load({ x: 1, y: 67, z: 0 }, SOLID);
  assert.deepEqual(
    generateFrom(lip, ORIGIN).filter(to(1, 63, 0)).map((movement) => movement.step.kind),
    ["walk"],
    "a lateral entry is kept for ladder shafts, at walking speed rather than sprinting",
  );

  // A drop whose landing is held up by the top of a column. The shaft below
  // the runway has to be loaded air for the fall family to judge it at all.
  const overColumn = runway([-6, 12], (x) => x >= 1);
  for (let x = 0; x <= 2; x += 1)
    for (let z = -2; z <= 2; z += 1) for (let y = 54; y <= 61; y += 1) overColumn.load({ x, y, z }, AIR);
  for (let y = 55; y <= 60; y += 1) overColumn.load({ x: 1, y, z: 0 }, VINE);
  assert.deepEqual(
    generateFrom(overColumn, ORIGIN).filter((movement) => movement.step.kind === "drop"),
    [],
    "a falling body slides to the column's foot instead of settling on its top",
  );
});

/**
 * Thin collision is walked over at floor level, which is why it counts as
 * passable. One cell up it is not the floor, it is chest height: a 1.8-block
 * body occupies feet+1.0 to feet+1.8, and a carpet resting on the carpet below
 * it sits exactly there.
 *
 * Observed live on 2026-09-04: a moss carpet stacked on another blocked the bot
 * outright, while the catalogue judged the cell passable on thinness alone and
 * routed into it with a clear lane standing beside it.
 */
test("a thin block is walked over underfoot and broken at head height", () => {
  const underfoot = generateFrom(flat([{ x: 1, y: 63, z: 0 }, CARPET]), ORIGIN).find(to(1, 63, 0));
  assert.ok(underfoot, "a step east is offered");
  assert.deepEqual(
    underfoot.step.operations.filter((operation) => operation.kind === "break"),
    [],
    "walking on to a carpet breaks nothing",
  );

  const stacked = generateFrom(flat([{ x: 1, y: 63, z: 0 }, CARPET], [{ x: 1, y: 64, z: 0 }, CARPET]), ORIGIN).find(
    to(1, 63, 0),
  );
  assert.ok(
    stacked && breaksAt(stacked, 1, 64),
    `stepped into a chest-height carpet without breaking it: ${JSON.stringify(stacked?.step.operations)}`,
  );
});

/** A field that prices one column and nothing else. */
function fieldAt(cell: { x: number; z: number }, cost: number): StepField {
  return {
    costAt: (x, _y, z) => (x === cell.x && z === cell.z ? cost : 0),
    fingerprint: `${cell.x},${cell.z}=${cost}`,
  };
}

test("excavated descent applies destination policy and field cost", () => {
  const world = flat([{ x: 1, y: 61, z: 0 }, SOLID], [{ x: 1, y: 64, z: 0 }, SOLID]);
  const plain = generateFrom(world, ORIGIN).find(to(1, 62, 0));
  const priced = generateFrom(world, ORIGIN, {
    stepField: { fingerprint: "destination", costAt: (_x, y) => (y === 62 ? 1000 : 0) },
  }).find(to(1, 62, 0));
  assert.ok(plain);
  assert.ok(priced);
  assert.equal(priced.cost, plain.cost + 1000);
  const prohibited = generateFrom(world, ORIGIN, {
    policy: {
      decideStep: (_x: number, y: number) =>
        y === 62 ? { kind: "prohibited", reason: "protected landing" } : { kind: "allowed" },
    },
  });
  assert.equal(prohibited.some(to(1, 62, 0)), false);
});

test("a supplied step field is charged on the cell it prices", () => {
  const world = flatWorld();
  const plain = generateFrom(world, ORIGIN).find(to(1, 63, 0));
  const priced = generateFrom(world, ORIGIN, { stepField: fieldAt({ x: 1, z: 0 }, 17) }).find(to(1, 63, 0));

  assert.equal(priced?.cost, (plain?.cost ?? 0) + 17);
  assert.equal(priced?.step.cost.hazardPenalty, (plain?.step.cost.hazardPenalty ?? 0) + 17);
  // The cell the bot is leaving is not the cell it is entering: a field on the
  // source would tax standing still and every step out of it equally.
  const north = generateFrom(world, ORIGIN, { stepField: fieldAt({ x: 1, z: 0 }, 17) }).find(
    (movement) => movement.step.to.z === 1 && movement.step.to.x === 0,
  );
  assert.equal(north?.step.cost.hazardPenalty, 0);
});

test("a cobweb in the next cell is planned as a block to break, never walked through", () => {
  const web = { stateId: 20, collisionShapes: [], traits: { empty: true, entangling: true, safeToBreak: true } };
  const world = flat([{ x: 1, y: 63, z: 0 }, web], [{ x: 1, y: 64, z: 0 }, web]);
  const policy = {
    allowDigging: true,
    priceBreak: () => ({ decision: { kind: "allowed" as const }, tool: { itemType: null, expectedTicks: 7 } }),
  };
  const toward = generateFrom(world, ORIGIN, { policy }).filter((m) => m.step.to.x === 1 && m.step.to.y === 63 && m.step.to.z === 0);
  assert.ok(toward.length > 0, "the corridor is offered");
  for (const movement of toward) {
    assert.ok(breaksAt(movement, 1, 63) && breaksAt(movement, 1, 64), `${movement.step.kind} breaks both webs`);
    assert.ok(movement.cost >= 14, "priced at the webs' break time");
  }
  assert.equal(generateFrom(world, ORIGIN, { policy: { allowDigging: false } }).filter(to(1, 63, 0)).length, 0, "no digging, no way through");
});

test("a seagrass shallow is waded only when swimming is allowed", () => {
  const { bot: registryBot } = createFakeBot();
  const world = new MemoryWorld();
  for (let x = -1; x <= 2; x += 1)
    for (let z = -1; z <= 1; z += 1) {
      world.load({ x, y: 0, z }, { stateId: 1 });
      for (let y = 2; y <= 4; y += 1) world.load({ x, y, z }, { stateId: 0 });
      if (x >= 1) loadNamedBlock(world, registryBot, { x, y: 1, z }, "seagrass");
      else world.load({ x, y: 1, z }, { stateId: 0 });
    }
  const wadesEast = (allowSwimming: boolean) => createMovementCatalogue()
    .generate(
      planningStart({ x: 0, y: 1, z: 0 }),
      { world, policy: { ...createMovementPolicy({ allowDigging: false, allowPlacing: false }), allowSwimming }, player: WELL_FED },
      { submergedAtEyes: false, onGround: true, aquaAffinity: false, effects: {}, breathesUnderWater: false, eyesWetStanding: false },
    )
    .toArray()
    .some((m) => m.to.x === 1 && m.to.y === 1 && m.to.z === 0);
  assert.equal(wadesEast(true), true);
  assert.equal(wadesEast(false), false);
});

// ── Farmland: nothing lands on it from above or by a jump (F3, plan 2026-12-21-land-plots-w2-a2) ──

type Block = Parameters<MemoryWorld["load"]>[1];
/** Farmland's top sits a sixteenth below a full block's, so its landing support is the cell it is in. */
const FARMLAND: Block = { stateId: 5, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 0.9375, maxZ: 1 }] };
/** The policy the production factory builds without `farmlandLanding: "allow"`: every farmland state refuses a landing. */
const REFUSE_FARMLAND = { noLandingOn: new Set([FARMLAND.stateId]) };

test("a drop of one or two blocks onto farmland is not offered, and the same drop onto dirt is", () => {
  for (const depth of [1, 2]) {
    const landing = 63 - depth;
    const column = (soil: Block): Array<[Cell, Block]> => [...Array.from({ length: depth }, (_, down): [Cell, Block] => [{ x: 1, y: 62 - down, z: 0 }, AIR]),
      [{ x: 1, y: landing - 1, z: 0 }, soil]];
    const farm = flat(...column(FARMLAND));
    assert.equal(generateFrom(farm, ORIGIN).some(to(1, landing, 0)), true, `drop ${depth}: the fixture is a landing without the refusal`);
    assert.equal(generateFrom(farm, ORIGIN, { policy: REFUSE_FARMLAND }).some(to(1, landing, 0)), false, `drop ${depth}`);
    assert.equal(generateFrom(flat(...column(SOLID)), ORIGIN, { policy: REFUSE_FARMLAND }).some(to(1, landing, 0)), true, `drop ${depth}: dirt is not refused`);
  }
});

test("a descend and a dig down onto farmland are not offered", () => {
  // The descend's tread (1, 62, 0) is stone it digs; the fall cannot reach it, since its landing is solid.
  const descend = flat([{ x: 1, y: 61, z: 0 }, FARMLAND]);
  assert.equal(generateFrom(descend, ORIGIN).some(to(1, 62, 0)), true, "the fixture is a landing without the refusal");
  assert.equal(generateFrom(descend, ORIGIN, { policy: REFUSE_FARMLAND }).some(to(1, 62, 0)), false);
  const dig = flat([{ x: 0, y: 61, z: 0 }, FARMLAND]);
  const downward = (m: GeneratedMovement) => m.step.kind === "downward";
  assert.equal(generateFrom(dig, ORIGIN).some(downward), true, "the fixture is a landing without the refusal");
  assert.equal(generateFrom(dig, ORIGIN, { policy: REFUSE_FARMLAND }).some(downward), false);
});

/** The air a jump's arc needs above the flat's top (flatWorld loads y 63 to 65 only). */
const JUMP_ROOM: Array<[Cell, Block]> = [0, 1, 2].map((x) => [{ x, y: 66, z: 0 }, AIR]);

test("a two-block jump onto farmland is not offered; the same jump onto grass is, and so are a step up onto farmland and a walk across it", () => {
  const farm = flat([{ x: 1, y: 62, z: 0 }, AIR], [{ x: 2, y: 62, z: 0 }, FARMLAND], ...JUMP_ROOM);
  assert.equal(generateFrom(farm, ORIGIN).some(to(2, 63, 0)), true, "the fixture is a landing without the refusal");
  assert.equal(generateFrom(farm, ORIGIN, { policy: REFUSE_FARMLAND }).some(to(2, 63, 0)), false);
  // Stone under the far cell stands in for grass: a full block that is not farmland.
  const grass = flat([{ x: 1, y: 62, z: 0 }, AIR], ...JUMP_ROOM);
  assert.equal(generateFrom(grass, ORIGIN, { policy: REFUSE_FARMLAND }).some(to(2, 63, 0)), true, "grass is not refused");
  // Farmland one block up: the bot steps onto (1, 63, 0) and walks on along the farmland at (2, 63, 0).
  const stepped = flat([{ x: 1, y: 63, z: 0 }, FARMLAND], [{ x: 2, y: 63, z: 0 }, FARMLAND], ...JUMP_ROOM);
  assert.equal(generateFrom(stepped, ORIGIN, { policy: REFUSE_FARMLAND }).some(to(1, 64, 0)), true, "a step up is offered");
  assert.equal(generateFrom(stepped, { x: 1, y: 64, z: 0 }, { policy: REFUSE_FARMLAND }).some(to(2, 64, 0)), true, "a walk across is offered");
});

test("a drop or a jump that lands beside farmland does not list the farmland as a cell it may carry on to", () => {
  const arrivalsOf = (world: MemoryWorld, landing: Cell, options: GenerateOptions = {}) =>
    generateFrom(world, ORIGIN, options).find(to(landing.x, landing.y, landing.z))?.step.validArrivals.map((cell) => cell.x);
  // A one-block drop onto the stone at x 1, with farmland one cell further on the same row.
  const drop = flat([{ x: 1, y: 62, z: 0 }, AIR], [{ x: 1, y: 61, z: 0 }, SOLID], [{ x: 2, y: 62, z: 0 }, AIR],
    [{ x: 2, y: 61, z: 0 }, FARMLAND]);
  assert.deepEqual(arrivalsOf(drop, { x: 1, y: 62, z: 0 }), [1, 2], "the fixture carries on without the refusal");
  assert.deepEqual(arrivalsOf(drop, { x: 1, y: 62, z: 0 }, { policy: REFUSE_FARMLAND }), [1]);
  // A two-block jump onto the stone at x 2, with farmland at x 3.
  const jump = flat([{ x: 1, y: 62, z: 0 }, AIR], [{ x: 3, y: 62, z: 0 }, FARMLAND], ...JUMP_ROOM,
    [{ x: 3, y: 66, z: 0 }, AIR]);
  assert.deepEqual(arrivalsOf(jump, { x: 2, y: 63, z: 0 }), [2, 3], "the fixture carries on without the refusal");
  assert.deepEqual(arrivalsOf(jump, { x: 2, y: 63, z: 0 }, { policy: REFUSE_FARMLAND }), [2]);
});

test("a drop that lands beside a panel top does not carry on onto the top (a body centred there falls past it)", () => {
  // A door's top: a 1-high block whose box is a thin panel on its near (z 0) edge, so no box lies under a centred body.
  const PANEL: Block = { stateId: 6, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 0.1875 }] };
  const arrivalsOf = (world: MemoryWorld, landing: Cell) => generateFrom(world, ORIGIN).find(to(landing.x, landing.y, landing.z))?.step.validArrivals.map((cell) => cell.x);
  const drop = (beside: Block) => flat([{ x: 1, y: 62, z: 0 }, AIR], [{ x: 1, y: 61, z: 0 }, SOLID], [{ x: 2, y: 62, z: 0 }, AIR], [{ x: 2, y: 61, z: 0 }, beside]);
  assert.deepEqual(arrivalsOf(drop(SOLID), { x: 1, y: 62, z: 0 }), [1, 2], "the fixture carries on onto stone");
  assert.deepEqual(arrivalsOf(drop(PANEL), { x: 1, y: 62, z: 0 }), [1], "the panel top is no arrival");
});

test("a route to a cell on a farmland field walks around the field and enters it from the west edge, with no drop or jump onto it", () => {
  // A 9 x 9 world: upper ground at y 62 east (x 0..4) and north and south of the field, a five-row farmland field at y 61
  // on x -3..-1, z -2..2, and the lower ground at y 61 on the far west column (x -4). The bot stands on the east at z 0.
  // The goal is the field's own cell (-1, 62, 0): the only way onto the field from its west edge is a walk at y 62.
  const world = new MemoryWorld();
  for (let x = -4; x <= 4; x += 1)
    for (let z = -4; z <= 4; z += 1) {
      const field = x >= -3 && x <= -1 && z >= -2 && z <= 2;
      const top = x === -4 || field ? 61 : 62;
      // Stone with a full collision box: shape-less stone lets the body pass through it.
      const stone = { stateId: 1, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 }] };
      for (let y = 55; y < top; y += 1) world.load({ x, y, z }, stone);
      world.load({ x, y: top, z }, field ? FARMLAND : stone);
      for (let y = top + 1; y <= 66; y += 1) world.load({ x, y, z }, AIR);
    }
  const goal = exactBlockGoal({ x: -1, y: 62, z: 0 }).resolve(observation(3, 63, 0));
  assert.equal(goal.kind, "active");
  if (goal.kind !== "active") return;
  const search = new IncrementalSearch({
    id: "around-farmland",
    start: planningStart({ x: 3, y: 63, z: 0 }),
    goal,
    now: () => 0,
    context: {
      world,
      // No digging: the planner would otherwise dig through the east stone and drop onto the field's east edge.
      policy: createMovementPolicy({ noLandingOn: new Set([FARMLAND.stateId]), allowDigging: false }),
      player: WELL_FED,
      catalogue: createMovementCatalogue(),
    },
  });
  const result = search.advance({ maximumExpansions: 20_000 });
  assert.equal(result.kind, "complete");
  if (result.kind !== "complete") return;
  const steps = result.plan.steps;
  const last = steps.at(-1)?.to;
  assert.deepEqual([last?.x, last?.y, last?.z], [-1, 62, 0], "the route ends on the field's goal cell");
  const onField = (cell: Cell) => cell.y === 62 && cell.x >= -3 && cell.x <= -1 && cell.z >= -2 && cell.z <= 2;
  const fromAbove = new Set(["drop", "downward", "jump", "sprint_jump", "parkour"]);
  assert.equal(steps.some((step) => fromAbove.has(step.kind) && onField(step.to)), false, "no move lands on the field from above or by a jump");
  const entry = steps.findIndex((step) => onField(step.to));
  assert.notEqual(entry, -1, "the route enters the field");
  const before = entry === 0 ? { x: 3, y: 63, z: 0 } : steps[entry - 1]?.to;
  assert.deepEqual([before?.x, before?.y], [-4, 62], "it enters from the west edge, walking at y 62");
});

// ── A box that holds a body under a drop (plan 2026-12-26-l7-homes Task 6, H5) ──────────────

/** The `cliff` ledge at y 62 (x <= 0) and a hole east of it, its floor at `floorY`; `cell` is laid at (1, 62, 0) when given. */
function holeBelow(floorY: number, cell?: { block: Block; trapdoor?: boolean }): MemoryWorld {
  const world = new MemoryWorld();
  for (let x = -2; x <= 3; x += 1)
    for (let z = -2; z <= 2; z += 1) {
      world.load({ x, y: 62, z }, x <= 0 ? SOLID : AIR);
      world.load({ x, y: floorY, z }, x >= 1 ? SOLID : AIR);
      for (const y of [63, 64, 65]) world.load({ x, y, z }, AIR);
      if (x >= 1) for (let y = floorY + 1; y <= 61; y += 1) world.load({ x, y, z }, AIR);
    }
  if (cell?.trapdoor) loadNamedBlock(world, createFakeBot().bot, { x: 1, y: 62, z: 0 }, "oak_trapdoor");
  else if (cell) world.load({ x: 1, y: 62, z: 0 }, cell.block);
  return world;
}
const dropTo = (world: MemoryWorld, y: number) =>
  generateFrom(world, ORIGIN).filter((movement) => movement.step.kind === "drop" && to(1, y, 0)(movement));

test("a closed bottom trapdoor at the ledge's level is no drop past it: over two air cells the body lands on its plate", () => {
  assert.deepEqual(dropTo(holeBelow(59, { block: AIR, trapdoor: true }), 60), [], "the drop to y 60 passes the trapdoor at y 62");
});

test("no deeper drop is offered past the trapdoor: three air cells under it and a reach of four", () => {
  const rows = generateFrom(holeBelow(58, { block: AIR, trapdoor: true }), ORIGIN, { policy: { maximumDrop: 4 } });
  assert.deepEqual(rows.filter(to(1, 59, 0)).filter((movement) => movement.step.kind === "drop"), [], "the drop to y 59 passes the trapdoor at y 62");
});

test("a closed trapdoor in the landing's head cell stops the drop onto the floor below it", () => {
  const world = holeBelow(59);
  loadNamedBlock(world, createFakeBot().bot, { x: 1, y: 61, z: 0 }, "oak_trapdoor");
  assert.deepEqual(dropTo(world, 60), [], "the drop to y 60 passes the trapdoor at y 61");
});

test("a closed trapdoor in a landing's head cell stops the deeper drops below it too, at a reach of four", () => {
  const world = holeBelow(58);
  loadNamedBlock(world, createFakeBot().bot, { x: 1, y: 61, z: 0 }, "oak_trapdoor");
  const rows = generateFrom(world, ORIGIN, { policy: { maximumDrop: 4 } });
  assert.deepEqual(rows.filter(to(1, 59, 0)).filter((movement) => movement.step.kind === "drop"), [], "the drop to y 59 passes the trapdoor at y 61");
});

test("a closed trapdoor at the deep-water tail's cells stops the drop into the water below it", () => {
  for (const trapdoorY of [60, 61]) {
    const world = holeBelow(52);
    for (const y of [53, 54]) world.load({ x: 1, y, z: 0 }, water(true));
    loadNamedBlock(world, createFakeBot().bot, { x: 1, y: trapdoorY, z: 0 }, "oak_trapdoor");
    assert.deepEqual(dropTo(world, 54), [], `the drop into the water at y 54 passes the trapdoor at y ${trapdoorY}`);
  }
});

test("guard: a slab floor two down offers no row onto it, as the base does, and a solid floor there keeps its drop", () => {
  const slab = holeBelow(60);
  slab.load({ x: 1, y: 60, z: 0 }, { stateId: 30, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 0.5, maxZ: 1 }] });
  const rows = generateFrom(slab, ORIGIN, { policy: { maximumDrop: 4 } }).filter((movement) => movement.step.to.x >= 1 && movement.step.to.x <= 2);
  assert.deepEqual(rows, [], "the slab floor at y 60 offers no row to x 1 or 2, as the base does");
  assert.notEqual(dropTo(holeBelow(60), 61).length, 0, "the solid floor at y 60 keeps its drop to y 61");
});

/** The `holeBelow(floorY)` world with `block` at (1, y, 0). */
const cellAt = (floorY: number, y: number, block: Parameters<MemoryWorld["load"]>[1]) => () => {
  const world = holeBelow(floorY);
  world.load({ x: 1, y, z: 0 }, block);
  return world;
};
const SNOW = { stateId: 11, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 0.125, maxZ: 1 }] };
const PANEL = { stateId: 26, collisionShapes: [{ minX: 0, minY: 0, minZ: 0, maxX: 0.1875, maxY: 1, maxZ: 1 }], traits: { empty: false } };

/** Each guard: a cell a drop lands on, digs or opens stays a drop; `reads` is the row that must still be offered. */
const GUARDS: Array<[string, () => MemoryWorld, (movement: GeneratedMovement) => boolean]> = [
  ["a drop that digs the closed trapdoor one air cell down stays a drop, and breaks it",
    () => holeBelow(60, { block: AIR, trapdoor: true }),
    (movement) => movement.step.kind === "drop" && to(1, 61, 0)(movement) && breaksAt(movement, 1, 62)],
  // Feet at y 63: the carpet at y 62, 61 or 60 is the landing at depth 1, 2 or 3 over a floor one cell lower.
  ["a carpet on the floor at depth 1 is the landing, so the drop onto it stays", cellAt(61, 62, CARPET), to(1, 62, 0)],
  ["a carpet on the floor at depth 2 is the landing, so the drop onto it stays", cellAt(60, 61, CARPET), to(1, 61, 0)],
  ["a carpet on the floor at depth 3 is the landing, so the drop onto it stays", cellAt(59, 60, CARPET), to(1, 60, 0)],
  ["two layers of snow on the floor at depth 1 are the landing, so the drop onto them stays", cellAt(61, 62, SNOW), to(1, 62, 0)],
  ["a drop that opens a closed fence gate one air cell down stays a drop, and opens the gate",
    () => {
      const world = holeBelow(60);
      loadNamedBlock(world, createFakeBot().bot, { x: 1, y: 62, z: 0 }, "oak_fence_gate");
      return world;
    },
    (movement) => movement.step.kind === "drop" && to(1, 61, 0)(movement)
      && movement.step.operations.some((operation) => operation.kind === "activate" && operation.position.y === 62)],
  ["a thin panel at a cell's west side holds no centred body, so a drop past it stays", cellAt(59, 62, PANEL), (movement) =>
    movement.step.kind === "drop" && to(1, 60, 0)(movement)],
];
for (const [name, world, reads] of GUARDS) {
  test(`guard: ${name}`, () => {
    assert.equal(generateFrom(world(), ORIGIN).some(reads), true, "no row offers the drop");
  });
}

/** Vine columns at the given x,z from y 63 to 66, over a floor at y 62. */
function vineColumns(...columns: readonly (readonly [number, number])[]): MemoryWorld {
  const world = flatWorld();
  for (let x = -2; x <= 3; x += 1)
    for (let z = -2; z <= 3; z += 1) for (let y = 62; y <= 68; y += 1) world.load({ x, y, z }, y === 62 ? SOLID : AIR);
  for (const [x, z] of columns) for (let y = 63; y <= 66; y += 1) world.load({ x, y, z }, VINE);
  return world;
}

const kindsTo = (world: MemoryWorld, from: Cell, x: number, y: number, z: number) =>
  generateFrom(world, from).filter(to(x, y, z)).map((movement) => movement.step.kind);

test("no sideways step, straight or diagonal, from one hanging cell to the next: the body would slide past it", () => {
  const world = vineColumns([0, 0], [1, 0], [1, 1]);
  for (const y of [64, 65, 67]) {
    assert.deepEqual(kindsTo(world, { x: 0, y, z: 0 }, 1, y, 0), [], `straight at y ${y}`);
    assert.deepEqual(kindsTo(world, { x: 0, y, z: 0 }, 1, y, 1), [], `diagonal at y ${y}`);
  }
});

test("a sideways step with only one end hanging, a climb and a drop out of a column stay offered", () => {
  const world = vineColumns([0, 0]);
  world.load({ x: -1, y: 64, z: 0 }, SOLID);
  assert.deepEqual(kindsTo(world, { x: -1, y: 65, z: 0 }, 0, 65, 0), ["walk"], "a floor into a vine");
  assert.equal(kindsTo(world, { x: 0, y: 65, z: 0 }, -1, 65, 0).length, 1, "a vine onto a floor");
  assert.deepEqual(kindsTo(world, { x: 0, y: 65, z: 0 }, 0, 66, 0), ["climb"]);
  assert.deepEqual(kindsTo(world, { x: 0, y: 65, z: 0 }, 0, 64, 0), ["climb"]);
  assert.deepEqual(kindsTo(world, { x: 0, y: 65, z: 0 }, 1, 63, 0), ["drop"], "off the vine to the floor two down");
});

/** A vine column standing on a floor at `floorY`, in a shaft of air, with a block over a body at y 63. */
function cappedShaft(floorY: number): MemoryWorld {
  const world = flatWorld();
  for (let x = -1; x <= 1; x += 1)
    for (let z = -1; z <= 1; z += 1) for (let y = 50; y <= 68; y += 1) world.load({ x, y, z }, AIR);
  world.load({ x: 0, y: floorY, z: 0 }, SOLID);
  for (let y = floorY + 1; y <= 64; y += 1) world.load({ x: 0, y, z: 0 }, VINE);
  world.load({ x: 0, y: 65, z: 0 }, SOLID);
  return world;
}

/** The climbs up from the shaft's body, each as the y of the blocks it breaks. */
const cappedClimbs = (world: MemoryWorld) =>
  generateFrom(world, ORIGIN).filter((movement) => movement.step.kind === "climb" && movement.step.to.y === 64)
    .map((movement) => movement.step.operations.flatMap((operation) => (operation.kind === "break" ? [operation.position.y] : [])));

test("a climb breaks no block over its column when the fall under it is deeper than the policy allows", () => {
  // The default policy allows a fall of 3.
  assert.deepEqual(cappedClimbs(cappedShaft(59)), [[65]], "3 deep");
  assert.deepEqual(cappedClimbs(cappedShaft(58)), [], "4 deep");
  const flooded = cappedShaft(54);
  flooded.load({ x: 0, y: 61, z: 0 }, { stateId: 9, collisionShapes: [], traits: { empty: true, liquid: "water" } });
  assert.deepEqual(cappedClimbs(flooded), [[65]], "water breaks the fall");
  const capAtTheFeet = cappedShaft(54);
  capAtTheFeet.load({ x: 0, y: 65, z: 0 }, AIR);
  capAtTheFeet.load({ x: 0, y: 64, z: 0 }, SOLID);
  assert.deepEqual(cappedClimbs(capAtTheFeet), [], "a block where the feet go");
});
