// pen-choice: which pen a step means, one case per row of the plan's Task 3 table (plan 2026-12-21-several-pens, spec D3).
import assert from "node:assert/strict";
import test from "node:test";
import type { Step } from "../actions.ts";
import type { KnownPen } from "../memory.ts";
import { penForStep } from "./pen-choice.ts";

const OVERWORLD = "minecraft:overworld";
const NETHER = "minecraft:the_nether";
const BOT = { position: { x: 0, y: 64, z: 0 }, dimension: OVERWORLD };
const OLDER = "2026-10-01T00:00:00.000Z";
const NEWER = "2026-11-01T00:00:00.000Z";

interface Kind { readonly name: string; readonly adults: number; readonly young?: number }

/** A ready pen whose gate is `x` blocks east (and `z` south) of the origin; `kinds` is its census (absent: no census yet). */
function pen(x: number, options: { animal?: string; kinds?: readonly Kind[]; madeAt?: string; dimension?: string; z?: number } = {}): KnownPen {
  const animals = (options.kinds ?? []).map((kind) => ({ name: kind.name, adults: kind.adults, young: kind.young ?? 0 }));
  return {
    state: "ready",
    box: { min: { x, y: 64, z: 0 }, max: { x, y: 64, z: 0 } },
    gate: { x, y: 64, z: options.z ?? 0 },
    facing: "north",
    size: 5,
    dimension: options.dimension ?? OVERWORLD,
    madeAt: options.madeAt ?? NEWER,
    homeDoor: { x: 0, y: 64, z: 0 },
    ...(options.animal === undefined ? {} : { animal: options.animal }),
    ...(options.kinds === undefined ? {} : { census: { seenAt: "t", changedAt: "t", animals, gateOpen: false, gateMissing: 0, gone: 0 } }),
  };
}

const bring = (animal: string) => ({ skill: "pen", do: "bring", animal }) as Step;
const cull = (animal: string) => ({ skill: "pen", do: "cull", animal, keep: 0 }) as Step;
const build = (animal?: string) => ({ skill: "pen", do: "build", size: 5, animal }) as Step;
const release = (animal?: string) => ({ skill: "pen", do: "release", animal }) as Step;
const breedInPen = (animal: string) => ({ skill: "breed", animal, in: "pen" }) as Step;
const useOn = (animal: string) => ({ skill: "use_on", animal, item: "wheat" }) as Step;
const explore = () => ({ skill: "explore", toward: "north", chunks: 4 }) as Step;

test("row a: bring cow takes the cow pen though it is farthest, else a pen for any kind holding cow; that pen beats a near one holding nothing", () => {
  const A = pen(40, { animal: "cow" });
  const S = pen(10, { kinds: [{ name: "cow", adults: 3 }] });
  const T = pen(20);
  assert.equal(penForStep([S, T, A], bring("cow"), BOT), A);
  assert.equal(penForStep([S, T], bring("cow"), BOT), S);
  // The tier order: a far pen for any kind holding cow beats a near pen for any kind holding nothing.
  const near = pen(5);
  const far = pen(30, { kinds: [{ name: "cow", adults: 1 }] });
  assert.equal(penForStep([near, far], bring("cow"), BOT), far);
});

test("row b: bring sheep takes the pen holding sheep, though farther, before a pen holding cow", () => {
  const S = pen(10, { kinds: [{ name: "cow", adults: 3 }] });
  const T = pen(20, { kinds: [{ name: "sheep", adults: 1 }] });
  assert.equal(penForStep([S, T], bring("sheep"), BOT), T);
});

test("row c: bring cow with only a pig pen and a sheep pen takes the pig pen, which holds cow", () => {
  const P = pen(5, { animal: "pig", kinds: [{ name: "cow", adults: 1 }] });
  const Q = pen(8, { animal: "sheep" });
  assert.equal(penForStep([Q, P], bring("cow"), BOT), P);
});

test("row d: cull cow takes the pen holding the most grown cows (3 over 1)", () => {
  const A = pen(40, { animal: "cow" });
  const S = pen(10, { kinds: [{ name: "cow", adults: 3 }] });
  const P = pen(5, { animal: "pig", kinds: [{ name: "cow", adults: 1 }] });
  const Q = pen(8, { animal: "sheep" });
  const T = pen(20);
  assert.equal(penForStep([A, S, P, Q, T], cull("cow"), BOT), S);
});

test("row e: cull cow with the most-grown pen holding none takes the pig pen holding one", () => {
  const A = pen(40, { animal: "cow" });
  const S = pen(10, { kinds: [] });
  const P = pen(5, { animal: "pig", kinds: [{ name: "cow", adults: 1 }] });
  assert.equal(penForStep([A, S, P], cull("cow"), BOT), P);
});

test("row f: cull cow with only a pen at 70 blocks takes it (go there first)", () => {
  const S = pen(70, { kinds: [{ name: "cow", adults: 3 }] });
  assert.equal(penForStep([S], cull("cow"), BOT), S);
});

test("row g: breed cow in the pen takes the pen 4 blocks off, the one 20 blocks off being out of reach", () => {
  const P = pen(4, { animal: "pig", kinds: [{ name: "cow", adults: 1 }] });
  const S = pen(20, { kinds: [{ name: "cow", adults: 3 }] });
  assert.equal(penForStep([S, P], breedInPen("cow"), BOT), P);
});

test("row h: breed cow in the pen with both pens in reach takes the pen for any kind holding cow", () => {
  const P = pen(5, { animal: "pig", kinds: [{ name: "cow", adults: 1 }] });
  const S = pen(10, { kinds: [{ name: "cow", adults: 3 }] });
  assert.equal(penForStep([P, S], breedInPen("cow"), BOT), S);
});

test("row i: use_on with no pen within 16 takes the nearest by the order, a far pen holding cow over a near empty one", () => {
  const X = pen(25);
  const Y = pen(30, { kinds: [{ name: "cow", adults: 1 }] });
  assert.equal(penForStep([X, Y], useOn("cow"), BOT), Y);
});

test("row j: build without animal takes the pen for any kind, not the cow pen nearer", () => {
  const A = pen(10, { animal: "cow" });
  const S = pen(40);
  assert.equal(penForStep([A, S], build(), BOT), S);
});

test("row k: release without animal with only a cow pen and a pig pen picks nothing", () => {
  const A = pen(10, { animal: "cow" });
  const P = pen(5, { animal: "pig" });
  assert.equal(penForStep([A, P], release(), BOT), null);
});

test("row l: build with an animal that has no pen picks nothing", () => {
  const A = pen(10, { animal: "cow" });
  const S = pen(40);
  assert.equal(penForStep([A, S], build("goat"), BOT), null);
});

test("row m: release with an animal takes the pen for that kind", () => {
  const A = pen(40, { animal: "cow" });
  const S = pen(10);
  assert.equal(penForStep([A, S], release("cow"), BOT), A);
});

test("row n: any other step takes the nearest pen of the dimension", () => {
  const A = pen(40, { animal: "cow" });
  const S = pen(10);
  const P = pen(5, { animal: "pig" });
  const Q = pen(8, { animal: "sheep" });
  const T = pen(20);
  assert.equal(penForStep([A, S, P, Q, T], explore(), BOT), P);
});

test("row o: a cow pen in the nether is left out of bring, and release with the cow names it", () => {
  const A = pen(40, { animal: "cow", dimension: NETHER });
  const S = pen(10, { kinds: [{ name: "cow", adults: 3 }] });
  assert.equal(penForStep([A, S], bring("cow"), BOT), S);
  assert.equal(penForStep([A, S], release("cow"), BOT), A);
});

test("row p: two pens for any kind at equal distance take the older one", () => {
  const newer = pen(0, { z: 10, madeAt: NEWER });
  const older = pen(0, { z: -10, madeAt: OLDER });
  assert.equal(penForStep([newer, older], explore(), BOT), older);
});

test("cull reach: a pen at 48 blocks is in reach, its grown cows count", () => {
  const far = pen(48, { kinds: [{ name: "cow", adults: 3 }] });
  const near = pen(10, { kinds: [{ name: "cow", adults: 1 }] });
  assert.equal(penForStep([far, near], cull("cow"), BOT), far);
});

test("cull reach: a pen at 49 blocks is out of reach, the pen in reach is taken", () => {
  const far = pen(49, { kinds: [{ name: "cow", adults: 3 }] });
  const near = pen(10, { kinds: [{ name: "cow", adults: 1 }] });
  assert.equal(penForStep([far, near], cull("cow"), BOT), near);
});

test("breed reach: a pen for any kind holding cow at 16 blocks is in reach and beats a pig pen holding cow", () => {
  const S = pen(16, { kinds: [{ name: "cow", adults: 3 }] });
  const P = pen(5, { animal: "pig", kinds: [{ name: "cow", adults: 1 }] });
  assert.equal(penForStep([S, P], breedInPen("cow"), BOT), S);
});

test("breed reach: a pen at 17 blocks is out of reach, the pig pen in reach is taken", () => {
  const S = pen(17, { kinds: [{ name: "cow", adults: 3 }] });
  const P = pen(5, { animal: "pig", kinds: [{ name: "cow", adults: 1 }] });
  assert.equal(penForStep([S, P], breedInPen("cow"), BOT), P);
});

test("no pens picks nothing for every step", () => {
  assert.equal(penForStep([], bring("cow"), BOT), null);
  assert.equal(penForStep([], explore(), BOT), null);
  assert.equal(penForStep([], build(), BOT), null);
});

test("build resumes the building pen of its kind; another kind and any kind get none", () => {
  const half = { ...pen(5, { animal: "cow" }), state: "building" as const };
  assert.equal(penForStep([half], build("cow"), BOT), half);
  assert.equal(penForStep([half], build("pig"), BOT), null);
  assert.equal(penForStep([half], build(), BOT), null);
});

test("release of a kind takes the pen of this dimension though the pen of the other dimension is nearer", () => {
  const nether = pen(5, { animal: "cow", dimension: NETHER });
  const over = pen(40, { animal: "cow" });
  assert.equal(penForStep([nether, over], release("cow"), BOT), over);
});

test("a pen holding only young counts as holding a kind for bring, and is not the most grown for cull", () => {
  const young = pen(30, { kinds: [{ name: "cow", adults: 0, young: 2 }] });
  const grown = pen(40, { kinds: [{ name: "cow", adults: 1 }] });
  assert.equal(penForStep([pen(5, { kinds: [] }), young], bring("cow"), BOT), young);
  assert.equal(penForStep([young, grown], cull("cow"), BOT), grown);
});
