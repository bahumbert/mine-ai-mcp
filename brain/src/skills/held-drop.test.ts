// A held go_to is told what holds it, and the same go_to takes the drop (plan 2026-12-27-fix-stuck-bots Task 5): the lead on
// the failed step, the number the next walk sends, when the record is kept or spent, and the walks that never take a drop.
// The walk answers copy the shapes `src/actions/navigate/held-drop.test.ts` asserts of the runtime.
import assert from "node:assert/strict";
import test from "node:test";
import { describeStep, stepKey, stepSchema, type Step } from "../actions.ts";
import { FailedSteps, type WalkTo } from "../agent/failed-steps.ts";
import { MAX_STEP_FAILURES, type Objective } from "../mind.ts";
import type { Position } from "../runtime-client.ts";
import { DOOR, INNER, RECORD } from "../shelter/home-shelter-fixtures.test.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE, TEMPLATES_WITH_HIGH_ROOF } from "../testing.ts";
import { shippedFoods } from "../testing-foods.ts";
import { carriedOf } from "../agent/work.ts";
import { contextFor } from "./skill-fixtures.test.ts";
import { STEP_DETAIL_CHARS } from "../prompt-parts.ts";
import { heldDropLead, stepErrorCode } from "./held-drop.ts";

const CARRIED = "No block carried to build with. In reach for collect_block: no block to build with.";
const STOPPED = "[NAVIGATION_STOPPED] Pathfinder stopped: no path.";
const COVER = "[NAVIGATION_STOPPED] Pathfinder stopped: [COVER_ROUTE_REFUSED] a mob in sight.";
const HERE: Position = { x: 0, y: 64, z: 0 };
const OBJECTIVE: Objective = { text: "go down", requester: "Tom", purpose: null };
const GO = stepSchema.parse({ skill: "go_to", x: -6, y: 63, z: 0 });
const PINNED_LOW = 12.333;

const heldDrop = (over: Record<string, unknown> = {}) => ({ blocks: 6, damage: 3, health: 20, criticalHealth: 6, takeable: true, carried: CARRIED, ...over });

/** A walk held over a drop where it ended (`end`); `over` changes the drop, `at` where it says it stood. */
const held = (over: Record<string, unknown> = {}, end: Position = HERE, at: Position = end) => ({ error: STOPPED, result: { status: "failed", error: STOPPED, navigation: { end, endDimension: "overworld", toolsLost: [], heldDrop: { ...heldDrop(over), at } } } });
/** A walk that took the drop: succeeded on the ground, or failed there. */
const took = (error: string | null = null) => ({ status: "succeeded", navigation: { end: { x: -6, y: 63, z: 0 }, endDimension: "overworld", toolsLost: [], hurtingDrops: [{ blocks: 6, damage: 3 }] }, ...(error !== null && { status: "failed", error }) });

const TAKEABLE = `You are held here: the only way down is a drop of 6 blocks, about 3 health (you have 20). Send this same go_to again to take it. ${CARRIED} `;
const UNTAKEN = `You are held here: a drop of 6 blocks, about 3 health (you have 20), could not be taken this time. ${CARRIED} `;
const DONE_SUFFIX = "; dropped 6 blocks, about 3 health";

const walks = (runtime: FakeRuntime) => runtime.submitted.filter((call) => call.tool === "navigate").map((call) => call.input);
const numbers = (runtime: FakeRuntime) => walks(runtime).map((input) => input.accept_fall_damage);

/** One step as the step runner runs it: the skill with this agent's failed steps, then the failure kept or taken back. */
async function go(runtime: FakeRuntime, failed: FailedSteps, step: Step = GO, extra: Partial<SkillContext> = {}) {
  const result = await runStep(step, contextFor(runtime, { pileTrips: failed, requester: "Tom", ...extra }));
  if (result.status === "failed") failed.remember(OBJECTIVE, describeStep(step), stepKey(step), result.detail, carriedOf(runtime.snapshot), runtime.snapshot.position, { inWindow: null });
  if (result.status === "done") failed.succeeded(stepKey(step));
  return result;
}
const detailOf = (result: { status: string; detail?: string }) => result.detail ?? "";
const countOf = (runtime: FakeRuntime, failed: FailedSteps, step: Step = GO) => failed.earlier(runtime.snapshot).find(({ key }) => key === stepKey(step))?.count;

test("a go_to held over a drop says so before its own detail, its two sentences within the cut of older steps, and sends no number", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held();
  const result = await go(runtime, failed);
  assert.deepEqual(result, { status: "failed", detail: `${TAKEABLE}${STOPPED}` });
  assert.deepEqual(numbers(runtime), [undefined]);
  const facts = detailOf(result).indexOf(" No block carried");
  assert.ok(facts > 0 && facts <= STEP_DETAIL_CHARS, `the facts begin at ${facts}`);
});

test("a go_to with no y, held on its walk to the open floor, takes the drop by the same step", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  const step = stepSchema.parse({ skill: "go_to", x: -6, z: 0 });
  runtime.failNext.navigate = held();
  assert.equal(detailOf(await go(runtime, failed, step)), `${TAKEABLE}${STOPPED}`);
  runtime.succeedNext.navigate = { result: took() };
  assert.deepEqual(await go(runtime, failed, step), { status: "done", detail: `reached x=-6 y=63 z=0${DONE_SUFFIX}` });
  assert.deepEqual(walks(runtime).map((input) => [input.open_floor, input.accept_fall_damage]), [[true, undefined], [true, 3]]);
});

test("a bot that died before it was held still sends the number", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.die(null);
  runtime.failNext.navigate = held();
  await go(runtime, failed);
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, 3]);
});

test("a resend that took the drop and was then refused a way out of cover spends the record", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held();
  await go(runtime, failed);
  runtime.failNext.navigate = { error: COVER, result: took(COVER) };
  await go(runtime, failed);
  assert.equal(countOf(runtime, failed), 2);
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, 3, undefined]);
});

test("the same go_to again sends the told damage, and a done walk that took the drop says so", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held({ health: PINNED_LOW });
  assert.match(detailOf(await go(runtime, failed)), /\(you have 12\.3\)\. Send this same go_to/u, "health to one decimal");
  runtime.succeedNext.navigate = { result: took() };
  const result = await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, 3]);
  assert.deepEqual(result, { status: "done", detail: `reached x=-6 y=63 z=0${DONE_SUFFIX}` });
  await go(runtime, failed);
  assert.equal(numbers(runtime).at(-1), undefined, "the walk answered: the number is spent");
});

test("a held drop of 0 damage is taken by sending 0", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held({ damage: 0 });
  await go(runtime, failed);
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, 0]);
});

test("a go_to with no y to the door of an own small home keeps the drop under its own step", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  const step = stepSchema.parse({ skill: "go_to", x: DOOR.x, z: DOOR.z });
  const home = { home: () => RECORD };
  runtime.failNext.navigate = held();
  await go(runtime, failed, step, home);
  await go(runtime, failed, step, home);
  assert.equal(numbers(runtime).at(-1), 3, JSON.stringify(walks(runtime)));
});

const UNFINISHED_HOUSE = { unfinished: { kind: "small medieval house", site: { door: { x: 0, y: 64, z: 2 }, facing: "north" as const }, part: 2, prepared: true, materials: { roof: "oak_planks" } } };

test("the relaxed second walk of a first held go_to sends no number; on the next call both walks send it until one drops", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  // The house's stand blocks (dirt, carried) are scaffold: the relaxed walk gives them up.
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_planks", count: 49 }, { name: "dirt", count: 5 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt"] } };
  const house = { style: "medieval", building: UNFINISHED_HOUSE, templates: TEMPLATES_WITH_HIGH_ROOF };
  runtime.failNext.navigate = { ...held(), effect: () => { runtime.failNext.navigate = held(); } };
  await go(runtime, failed, GO, house);
  assert.deepEqual(numbers(runtime), [undefined, undefined]);
  runtime.failNext.navigate = { ...held(), effect: () => { runtime.succeedNext.navigate = { result: took() }; } };
  await go(runtime, failed, GO, house);
  assert.deepEqual(numbers(runtime).slice(2), [3, 3]);
});

test("the inner walk of the own home drops and fails: the walk to the door sends no number, and a drop held there is a new one to take", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  const step = stepSchema.parse({ skill: "go_to", ...INNER });
  const home = { home: () => RECORD };
  runtime.failNext.navigate = { ...held(), effect: () => { runtime.failNext.navigate = held(); } };
  await go(runtime, failed, step, home);
  runtime.failNext.navigate = { error: STOPPED, result: took(STOPPED), effect: () => { runtime.failNext.navigate = held(); } };
  const result = await go(runtime, failed, step, home);
  assert.deepEqual(numbers(runtime).slice(2), [3, undefined]);
  assert.ok(detailOf(result).startsWith(TAKEABLE), "the drop taken does not make the next one untakeable");
  assert.equal(countOf(runtime, failed, step), 1);
  await go(runtime, failed, step, home);
  assert.equal(numbers(runtime).at(4), 3);
});

test("a walk held 30 blocks from where it started: the resend from there carries the number, from the start it does not", async () => {
  for (const [from, sent] of [[{ x: 30, y: 64, z: 0 }, 3], [HERE, undefined]] as const) {
    const runtime = new FakeRuntime();
    const failed = new FailedSteps();
    const end = { x: 30, y: 64, z: 0 };
    runtime.failNext.navigate = { ...held({}, end), effect: () => { runtime.snapshot = { ...runtime.snapshot, position: end }; } };
    await go(runtime, failed);
    runtime.snapshot = { ...runtime.snapshot, position: from };
    await go(runtime, failed);
    assert.equal(numbers(runtime).at(-1), sent, `from x ${from.x}`);
  }
});

const RESEND_STOPS: readonly { readonly name: string; readonly stop: (runtime: FakeRuntime, controller: AbortController) => void }[] = [
  { name: "refused by a reflex", stop: (runtime) => { runtime.refuseNext = { state: "refused", code: "RUNTIME_UNAVAILABLE_FOR_WALK", error: "a reflex holds the body", activeActionId: null, unretrievedActionId: null }; } },
  { name: "cancelled by a reflex", stop: (runtime) => { runtime.failNext.navigate = { error: "cancelled", status: "cancelled" }; } },
  { name: "refused a way out of cover", stop: (runtime) => { runtime.failNext.navigate = { error: COVER }; } },
  { name: "stopped by the agent", stop: (runtime, controller) => { runtime.failNext.navigate = { error: "cancelled", status: "cancelled", effect: () => controller.abort() }; } },
];

for (const { name, stop } of RESEND_STOPS) test(`a resend ${name} keeps the record with a count of one: the third send carries the number`, async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held();
  await go(runtime, failed);
  const controller = new AbortController();
  stop(runtime, controller);
  await go(runtime, failed, GO, { signal: controller.signal });
  assert.equal(countOf(runtime, failed), 1);
  runtime.succeedNext.navigate = { result: took() };
  assert.equal((await go(runtime, failed)).status, "done");
  assert.equal(numbers(runtime).at(-1), 3);
});

test("a walk whose answer is anything else spends the record", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held();
  await go(runtime, failed);
  runtime.failNext.navigate = { error: "[NAVIGATION_DEEP_WATER] The walk ran into deep water." };
  await go(runtime, failed);
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, 3, undefined]);
});

const UNTAKEABLE = [
  { name: "a fatal drop", over: { blocks: 36, damage: 33, takeable: false }, lead: `You are held here: the only way down is a drop of 36 blocks, about 33 health (fatal: you have 20); it will not be taken. ${CARRIED} ` },
  { name: "a drop under the danger line", over: { health: 8, takeable: false }, lead: `You are held here: the only way down is a drop of 6 blocks, about 3 health (your danger line is 6 and you have 8); it will not be taken. ${CARRIED} ` },
] as const;

for (const { name, over, lead } of UNTAKEABLE) test(`${name} is told and not held: the same go_to sends no number`, async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held(over);
  assert.equal(detailOf(await go(runtime, failed)), `${lead}${STOPPED}`);
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, undefined]);
});

test("a number was sent and the same drop is still held (a pit): told it could not be taken, nothing held, the guard refuses", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held();
  await go(runtime, failed);
  runtime.failNext.navigate = held();
  assert.equal(detailOf(await go(runtime, failed)), `${UNTAKEN}${STOPPED}`);
  assert.equal(countOf(runtime, failed), MAX_STEP_FAILURES);
  assert.equal(failed.earlier(runtime.snapshot)[0]?.changed, false, "nothing changed: the mind refuses the step");
  await go(runtime, failed);
  assert.equal(numbers(runtime).at(-1), undefined);
});

test("a number was sent and the drop now costs more: the new damage is told and the next send carries it", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held();
  await go(runtime, failed);
  runtime.failNext.navigate = held({ blocks: 7, damage: 4 });
  assert.ok(detailOf(await go(runtime, failed)).startsWith("You are held here: the only way down is a drop of 7 blocks, about 4 health (you have 20). Send this same go_to again"));
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, 3, 4]);
});

// The same walk with its height left off is the same go_to (`sameWalk`): the drop is taken by it, and the other way round.
const NO_Y = stepSchema.parse({ skill: "go_to", x: -6, z: 0 });

test("a drop held on go_to x y z is taken by the same go_to with no y, and the reverse, sending the told damage", async () => {
  for (const [first, second] of [[GO, NO_Y], [NO_Y, GO]] as const) {
    const runtime = new FakeRuntime();
    const failed = new FailedSteps();
    runtime.failNext.navigate = held();
    await go(runtime, failed, first);
    runtime.succeedNext.navigate = { result: took() };
    assert.deepEqual(await go(runtime, failed, second), { status: "done", detail: `reached x=-6 y=63 z=0${DONE_SUFFIX}` });
    assert.equal(numbers(runtime).at(-1), 3);
  }
});

test("the same x and z at another height, or another x or z, sends no number and leaves the drop held", async () => {
  for (const other of [stepSchema.parse({ skill: "go_to", x: -6, y: 60, z: 0 }), stepSchema.parse({ skill: "go_to", x: -5, z: 0 }), stepSchema.parse({ skill: "go_to", x: -6, z: 1 })]) {
    const runtime = new FakeRuntime();
    const failed = new FailedSteps();
    runtime.failNext.navigate = held();
    await go(runtime, failed);
    runtime.failNext.navigate = { error: STOPPED };
    await go(runtime, failed, other);
    assert.deepEqual(numbers(runtime), [undefined, undefined]);
    runtime.succeedNext.navigate = { result: took() };
    assert.equal((await go(runtime, failed)).status, "done");
    assert.equal(numbers(runtime).at(-1), 3);
  }
});

test("after a match under the other go_to, the walk that drops spends the record: a third send carries no number", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held();
  await go(runtime, failed);
  runtime.succeedNext.navigate = { result: took() };
  assert.equal((await go(runtime, failed, NO_Y)).status, "done");
  runtime.failNext.navigate = { error: STOPPED };
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, 3, undefined]);
});

const NO_DROP: readonly { readonly name: string; readonly walk: ReturnType<typeof held> | { error: string; result?: Record<string, unknown> } }[] = [
  { name: "no held drop in the answer", walk: { error: STOPPED, result: { status: "failed", error: STOPPED, navigation: { end: HERE, endDimension: "overworld", toolsLost: [] } } } },
  { name: "a held drop that does not read", walk: { error: STOPPED, result: { navigation: { end: HERE, endDimension: "overworld", heldDrop: { blocks: "six" } } } } },
  { name: "a held drop named 3 blocks from where the walk ended, as after a boat ride", walk: held({}, HERE, { x: 3, y: 64, z: 0 }) },
];

for (const { name, walk } of NO_DROP) test(`${name}: the plain failure, and no number on the next send`, async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = walk;
  assert.deepEqual(await go(runtime, failed), { status: "failed", detail: STOPPED });
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, undefined]);
});

/** A bot with a held record for the go_to to `goTo`, then `run` with a held answer: what it sent, what it said, and whether the record is still there. */
async function untouchedBy(runtime: FakeRuntime, goTo: WalkTo, run: Step, extra: Partial<SkillContext>) {
  const failed = new FailedSteps();
  const key = stepKey(stepSchema.parse({ skill: "go_to", ...goTo }));
  failed.holdDrop({ key, to: goTo, requester: "Tom", dimension: "overworld", position: runtime.snapshot.position, death: null, damage: 3, criticalHealth: 6 });
  runtime.failNext.navigate = { ...held(), effect: () => { runtime.failNext.navigate = held(); } };
  const result = await runStep(run, contextFor(runtime, { pileTrips: failed, requester: "Tom", ...extra }));
  return { result, left: failed.takeDrop(key, goTo, { snapshot: runtime.snapshot, requester: "Tom" }) };
}

test("the walk of sleep is held over a drop: no lead, no number, the go_to's record stays", async () => {
  const runtime = new FakeRuntime();
  const { x, y, z } = INNER;
  const { result, left } = await untouchedBy(runtime, { x, y, z }, stepSchema.parse({ skill: "sleep", home: true }), { home: () => RECORD });
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.doesNotMatch(detailOf(result), /You are held/u);
  assert.ok(walks(runtime).length > 0);
  assert.deepEqual(numbers(runtime).filter((sent) => sent !== undefined), []);
  assert.equal(left, 3);
});

test("the walk of get_items to where an animal was seen is held over a drop: no lead, no number, the go_to's record stays", async () => {
  const runtime = new FakeRuntime();
  runtime.food = shippedFoods();
  runtime.mobDrops = { mutton: [{ mob: "sheep", chance: 1, hostile: false, loaded: 0, biomes: ["plains"] }] };
  runtime.whereabouts = { sheep: { mob: "sheep", hostile: false, loaded: 0, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, drops: [{ item: "mutton", chance: 1, food: 2 }] } };
  runtime.snapshot = { ...runtime.snapshot, sightings: [{ species: "sheep", places: [{ x: 50, y: 64, z: 0, distance: 50, minutesAgo: 3, count: 1 }] }] };
  const { result, left } = await untouchedBy(runtime, { x: 50, z: 0 }, stepSchema.parse({ skill: "get_items", items: [{ item: "food", count: 2 }] }), {});
  assert.match(detailOf(result), /could not walk to where the sheep was last seen/u);
  assert.doesNotMatch(detailOf(result), /You are held/u);
  assert.deepEqual(numbers(runtime).filter((sent) => sent !== undefined), []);
  assert.equal(left, 3);
});

test("a go_to whose status cannot be read is told no drop and sends no number", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held();
  const status = runtime.status.bind(runtime);
  let reads = 0;
  // Only the read of where the walk starts fails.
  runtime.status = async () => {
    if (reads++ === 0) throw new Error("transport closed");
    return status();
  };
  assert.deepEqual(await runStep(GO, contextFor(runtime, { pileTrips: failed, requester: "Tom" })), { status: "failed", detail: STOPPED });
  assert.deepEqual(numbers(runtime), [undefined]);
});

// A held jump over a fall, the only way on (plan 2027-01-01-p5-routes Task 4): told as a jump with the damage if missed, taken by the same go_to.
const RISK = { kind: "fall" as const, landing: { x: -6, y: 63, z: 0 }, held: true as const };
const RISK_TOLD = `You are held here: the only way on is a jump over a fall of 6 blocks (about 3 health if missed, you have 20). Send this same go_to again to take it. ${CARRIED} `;
const RISK_UNTAKEN = `You are held here: a jump over a fall of 6 blocks (about 3 health if missed, you have 20), could not be taken this time. ${CARRIED} `;

test("a held jump over a fall says it is the only way on, with the damage if missed, and the same go_to takes it", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held({ risk: RISK });
  assert.equal(detailOf(await go(runtime, failed)), `${RISK_TOLD}${STOPPED}`);
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, 3]);
});

const RISK_WORDS: readonly { readonly name: string; readonly risk: { kind: "fall" | "lava"; landing: Position; held: true }; readonly blocks: number; readonly lead: string }[] = [
  { name: "a jump over lava", risk: { kind: "lava", landing: HERE, held: true }, blocks: 1, lead: "the only way on is a jump over lava (about 3 health if missed, you have 20)" },
  { name: "a jump beside lava", risk: { kind: "lava", landing: HERE, held: true }, blocks: 0, lead: "the only way on is a jump beside lava (about 3 health if missed, you have 20)" },
  { name: "a jump over a fall of one block", risk: { kind: "fall", landing: HERE, held: true }, blocks: 1, lead: "the only way on is a jump over a fall of 1 block (about 3 health if missed, you have 20)" },
];

const MOVE_WORDS = [
  { how: { stepDown: 2 }, words: "a step down of 2 blocks with a fall of 4 past it" },
  { how: { stepDown: 0 }, words: "a step beside a fall of 4 blocks" },
  { how: { orLava: true as const }, words: "a jump over a fall of 4 blocks or into lava" },
] as const;

for (const { how, words } of MOVE_WORDS) test(`${words} is worded so in the held lead`, () => {
  const lead = heldDropLead({ blocks: 4, damage: 3, health: 20, criticalHealth: 6, takeable: true, carried: CARRIED, risk: { kind: "fall" as const, landing: HERE, held: true as const, ...how } }, false);
  assert.ok(lead.startsWith(`You are held here: the only way on is ${words} (`), lead);
});

test("a jump past the reach of one search is told with its landing to walk to first, and no go_to takes it from here", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  const far = { kind: "fall", landing: { x: 3, y: 69, z: 0 }, held: true as const, goFirst: true as const };
  runtime.failNext.navigate = held({ risk: far });
  const detail = detailOf(await go(runtime, failed));
  assert.equal(detail, `You are held here: the only way found goes over a jump over a fall of 6 blocks (about 3 health if missed, you have 20). go_to 3 69 0 first: the jump is asked about there, and the same go_to again takes it. ${CARRIED} ${STOPPED}`);
  assert.ok(detail.indexOf("go_to 3 69 0") < STEP_DETAIL_CHARS, "the next step survives the cut of older steps");
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, undefined]);
});

test("a third go_to after an untaken jump sends no number", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held({ risk: RISK });
  await go(runtime, failed);
  runtime.failNext.navigate = held({ risk: RISK });
  await go(runtime, failed);
  runtime.failNext.navigate = held({ risk: RISK });
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, 3, undefined]);
});

for (const { name, risk, blocks, lead } of RISK_WORDS) test(`${name} is named so in the held lead`, () => {
  assert.equal(heldDropLead({ blocks, damage: 3, health: 20, criticalHealth: 6, takeable: true, carried: CARRIED, risk }, false), `You are held here: ${lead}. Send this same go_to again to take it. ${CARRIED} `);
});

test("a jump sent and not taken, then held again, is told it could not be taken this time", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held({ risk: RISK });
  await go(runtime, failed);
  runtime.failNext.navigate = held({ risk: RISK });
  assert.equal(detailOf(await go(runtime, failed)), `${RISK_UNTAKEN}${STOPPED}`);
});

test("a walk that took the jump and is held again on another drop is told afresh: the same go_to takes it", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held({ risk: RISK });
  await go(runtime, failed);
  runtime.failNext.navigate = { error: STOPPED, result: { status: "failed", error: STOPPED, navigation: { end: HERE, endDimension: "overworld", toolsLost: [], tookRisk: true, heldDrop: { ...heldDrop({ risk: RISK }), at: HERE } } } };
  assert.equal(detailOf(await go(runtime, failed)), `${RISK_TOLD}${STOPPED}`);
});

test("a go_to whose walk took the risk jump and whose next walk is held on a jump: that walk sends no number and is told afresh", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.snapshot = { ...runtime.snapshot, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_planks", count: 49 }, { name: "dirt", count: 5 }], policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["dirt"] } };
  const house = { style: "medieval", building: UNFINISHED_HOUSE, templates: TEMPLATES_WITH_HIGH_ROOF };
  runtime.failNext.navigate = { ...held({ risk: RISK }), effect: () => { runtime.failNext.navigate = held({ risk: RISK }); } };
  await go(runtime, failed, GO, house);
  // The second call's first walk takes the jump (`tookRisk`) and is held again; the walk after it is held on another jump.
  const tookHeld = { error: STOPPED, result: { status: "failed", error: STOPPED, navigation: { end: HERE, endDimension: "overworld", toolsLost: [], tookRisk: true, heldDrop: { ...heldDrop({ risk: RISK }), at: HERE } } } };
  runtime.failNext.navigate = { ...tookHeld, effect: () => { runtime.failNext.navigate = held({ risk: RISK }); } };
  const result = await go(runtime, failed, GO, house);
  assert.deepEqual(numbers(runtime).slice(2), [3, undefined]);
  assert.ok(detailOf(result).startsWith(RISK_TOLD), detailOf(result));
});

const FAR = stepSchema.parse({ skill: "go_to", x: 60, y: 64, z: 0 });
const refused = (runtime: FakeRuntime, failed: FailedSteps) => failed.earlier(runtime.snapshot).some((f) => f.key === stepKey(FAR) && f.count >= MAX_STEP_FAILURES && !f.changed);

for (const { name, landings, expected } of [
  { name: "one landing each time", landings: [0, 0, 0], expected: [false, true, true] },
  { name: "two landings in turn", landings: [0, 1, 0], expected: [false, false, true] },
] as const) test(`a far go_to that names ${name} is refused, though the bot stands in another cell each time`, async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  const seen: boolean[] = [];
  for (const [i, x] of [0.9, 1.1, 2.1].entries()) {
    runtime.snapshot = { ...runtime.snapshot, position: { x, y: 64, z: 0 } };
    runtime.failNext.navigate = held({ risk: { kind: "fall", landing: { x: 4, y: 64, z: landings[i]! }, held: true, goFirst: true } }, { x, y: 64, z: 0 });
    await go(runtime, failed, FAR);
    seen.push(refused(runtime, failed));
  }
  assert.deepEqual(seen, expected);
});

test("a drop that led nowhere: the go_to may be sent again after the told walk to its landing, and is refused when the same landing is named again", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  const drop = { blocks: 13, damage: 10 };
  const ledNowhere = { ...drop, goByLanding: { x: 3, y: 69, z: 0 } };
  const goTo = async (over: Record<string, unknown>) => {
    runtime.failNext.navigate = held(over);
    await go(runtime, failed);
    return countOf(runtime, failed);
  };
  // Told the drop, sent, and it led nowhere: the step is told where to go, so its next failure is not the second.
  assert.equal(await goTo(drop), 1);
  assert.equal(await goTo(ledNowhere), 1);
  // The told walk to that landing is its own step: its failures are not the go_to's.
  runtime.failNext.navigate = held(drop);
  await go(runtime, failed, stepSchema.parse({ skill: "go_to", x: 3, y: 69, z: 0 }));
  assert.equal(countOf(runtime, failed), 1);
  // Sent again: the same drop, then the same landing.
  assert.equal(await goTo(drop), 1);
  assert.equal(await goTo(ledNowhere), MAX_STEP_FAILURES);
});

test("two near pits on the way to a far goal: after each told jump the far go_to may be sent again, and is refused when told the same landing again", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  const at = (x: number) => { runtime.snapshot = { ...runtime.snapshot, position: { x, y: 64, z: 0 } }; return { x, y: 64, z: 0 }; };
  const jumpAt = (landing: number, from: number) => held({ risk: { kind: "fall", landing: { x: landing, y: 64, z: 0 }, held: true, goFirst: true } }, at(from));
  for (const [from, landing] of [[0, 3], [3, 7]] as const) {
    runtime.failNext.navigate = jumpAt(landing, from);
    await go(runtime, failed, FAR);
    assert.equal(refused(runtime, failed), false, `after the jump to ${landing}`);
  }
  // The same far go_to again, told the same landing: refused.
  runtime.failNext.navigate = jumpAt(7, 3);
  await go(runtime, failed, FAR);
  assert.equal(refused(runtime, failed), true);
});

/** A risk jump of a walk the runtime did not find held. */
const RISK_FREE = { kind: "fall", landing: { x: -6, y: 63, z: 0 } };
const FREE_OPENINGS = [
  { name: "a jump on the only way", risk: RISK_FREE, lead: "The only way on is a jump over a fall of 6 blocks (about 3 health if missed, you have 20). Send this same go_to again to take it." },
  { name: "a jump past one search", risk: { ...RISK_FREE, goFirst: true }, lead: "The only way found goes over a jump over a fall of 6 blocks (about 3 health if missed, you have 20). go_to -6 63 0 first: the jump is asked about there, and the same go_to again takes it." },
];

for (const { name, risk, lead } of FREE_OPENINGS) test(`${name} of a walk that is not held is not told it is held here, and its error code is still read`, async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held({ risk });
  const detail = detailOf(await go(runtime, failed));
  assert.equal(detail, `${lead} ${CARRIED} ${STOPPED}`);
  assert.equal(stepErrorCode(detail), "NAVIGATION_STOPPED");
});

test("a jump of a walk that is not held, sent and not taken, is told so in the runtime's opening", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.failNext.navigate = held({ risk: RISK_FREE });
  await go(runtime, failed);
  runtime.failNext.navigate = held({ risk: RISK_FREE });
  const detail = detailOf(await go(runtime, failed));
  assert.equal(detail, `The only way on is a jump over a fall of 6 blocks (about 3 health if missed, you have 20), and it could not be taken this time. ${CARRIED} ${STOPPED}`);
  assert.equal(stepErrorCode(detail), "NAVIGATION_STOPPED");
});

test("a held jump at health 3, line 8, damage 4: the second go_to sends 4", async () => {
  const runtime = new FakeRuntime();
  const failed = new FailedSteps();
  runtime.snapshot = { ...runtime.snapshot, health: 3 };
  runtime.failNext.navigate = held({ risk: RISK, health: 3, criticalHealth: 8, damage: 4 });
  await go(runtime, failed);
  await go(runtime, failed);
  assert.deepEqual(numbers(runtime), [undefined, 4]);
});
