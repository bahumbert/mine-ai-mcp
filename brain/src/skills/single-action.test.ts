// One-action skills keep the walk's tool losses in both successful and failed model details.
import assert from "node:assert/strict";
import test from "node:test";
import { sleepOutcomes } from "#src/actions/sleep/contract.js";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

test("equip best sends best to the runtime", async () => {
  const runtime = new FakeRuntime();
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime));
  assert.deepEqual(runtime.submitted.find((call) => call.tool === "equip")?.input, { best: true });
  assert.deepEqual(result, { status: "done", detail: "wore the best carried gear" });
});

// The equip evidence as the runtime answers `equip best` (`src/actions/equip/contract.ts:82-97`, `equip.ts:246-259`).
const incomplete = "[EQUIP_INCOMPLETE] 1 of 2 items could not be equipped.";
const sourceMismatch = "[EQUIP_SOURCE_MISMATCH] Slot 9 contains nothing, not iron_boots.";
const helmet = { item: "iron_helmet", destination: "head", equipped: true };
const boots = { item: "iron_boots", destination: "feet", equipped: false, error: sourceMismatch };
const bestAnswer = (status: "succeeded" | "partial" | "failed", equipped: readonly unknown[], head: string | null = null, hand: string | null = null) => ({
  status,
  ...(status !== "succeeded" && { error: incomplete }),
  equip: { equipped, equipment: { hand, offHand: null, head, torso: null, legs: null, feet: null } },
});

const bestCases: readonly { readonly name: string; readonly answer: unknown; readonly failed: boolean; readonly detail: string }[] = [
  { name: "nothing better says so", answer: bestAnswer("succeeded", []), failed: false, detail: "nothing better is carried" },
  { name: "names every item it wore", answer: bestAnswer("succeeded", [helmet, { item: "iron_sword", destination: "hand", equipped: true }], "iron_helmet", "iron_sword"), failed: false, detail: "wore iron_helmet, iron_sword" },
  { name: "partial keeps failed and names both halves", answer: bestAnswer("partial", [helmet, boots], "iron_helmet"), failed: true, detail: `${incomplete}; wore iron_helmet; could not wear iron_boots: ${sourceMismatch}` },
  { name: "failed with every item refused names each", answer: bestAnswer("failed", [boots]), failed: true, detail: `${incomplete}; could not wear iron_boots: ${sourceMismatch}` },
  { name: "a result it cannot read keeps the old text", answer: { status: "succeeded", nonsense: true }, failed: false, detail: "wore the best carried gear" },
];

for (const { name, answer, failed, detail } of bestCases) test(`equip best ${name}`, async () => {
  const runtime = new FakeRuntime();
  const status = (answer as { status: string }).status;
  if (failed) runtime.failNext.equip = { error: incomplete, status: status as "failed" | "partial", result: answer as Record<string, unknown> };
  else runtime.succeedNext.equip = { result: answer as Record<string, unknown> };
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime));
  assert.deepEqual(result, { status: failed ? "failed" : "done", detail });
});

test("equip best failed without evidence keeps the runtime error", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.equip = { error: "[EQUIP_NOT_CARRIED] No iron_sword is carried." };
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime));
  assert.deepEqual(result, { status: "failed", detail: "[EQUIP_NOT_CARRIED] No iron_sword is carried." });
});

// The sleep answer as the runtime sends it (`src/actions/sleep/contract.ts`): a night call returns when the bot is out of
// bed, so the skill reports what the action observed, not a fixed "slept" (plan 2026-11-08-p4-10-upkeep-purpose-a7 Task 3,
// report 2026-11-29-p410sc-sleep-answer-analysis: a daytime respawn call was reported as `slept`).
const sleepEvidence = (observation: string, morning: boolean) => ({ asleep: false, morning, respawnSet: true, timeOfDay: 6000, placedBed: false, observation });
const wokeAtNight = "[BED_WOKE_AT_NIGHT] You are out of bed and it is still night (time of day 18000). Your respawn point is set.";

for (const [name, observation, morning] of [
  ["by day reports the respawn point it set, not slept", sleepOutcomes.daytimeRespawnSet(6000), false],
  ["by day with the bed already the respawn point reports it, not slept", sleepOutcomes.respawnAlready(6000), false],
  ["through the night reports the morning it woke in", sleepOutcomes.sleptMorning, true],
  ["by day in a thunderstorm reports the weather and the bed it saw", sleepOutcomes.inBedByDay({ thunder: true, inBed: true, timeOfDay: 6000 }), false],
] as const) test(`sleep ${name}`, async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence(observation, morning) } };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime)), { status: "done", detail: observation });
});

test("sleep that woke at night is failed with the runtime's error", async () => {
  const runtime = new FakeRuntime();
  runtime.failNext.sleep = { error: wokeAtNight, status: "partial", result: { status: "partial", error: wokeAtNight, sleep: sleepEvidence(wokeAtNight, false) } };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime)), { status: "failed", detail: wokeAtNight });
});

test("sleep with a result it cannot read keeps the old detail", async () => {
  const runtime = new FakeRuntime();
  runtime.succeedNext.sleep = { result: { status: "succeeded", nonsense: true } };
  assert.deepEqual(await runStep({ skill: "sleep" }, contextFor(runtime)), { status: "done", detail: "slept" });
});

test("equip best aborted during the call is stopped", async () => {
  const runtime = new FakeRuntime();
  const controller = new AbortController();
  runtime.succeedNext.equip = { result: bestAnswer("succeeded", []), effect: () => controller.abort() };
  const result = await runStep({ skill: "equip", best: true }, contextFor(runtime, { signal: controller.signal }));
  assert.deepEqual(result, { status: "stopped" });
});

for (const failed of [false, true]) test(`go_to ${failed ? "failed" : "done"} detail ends with every loss on the way`, async () => {
  const runtime = new FakeRuntime();
  const result = { status: failed ? "failed" : "succeeded", navigation: { toolsLost: [
    { item: "iron_pickaxe", class: "pickaxe", remaining: "wooden_pickaxe" },
    { item: "wooden_shovel", class: "shovel", remaining: null },
  ] } };
  if (failed) runtime.failNext.navigate = { error: "[NAVIGATION_NO_PATH] blocked", result };
  else runtime.succeedNext.navigate = { result, effect: () => { runtime.snapshot = { ...runtime.snapshot, position: { x: 12, y: 60, z: 2 } }; } };
  const outcome = await runStep({ skill: "go_to", x: 12, y: 60, z: 2 }, contextFor(runtime));
  assert.equal(outcome.status, failed ? "failed" : "done");
  assert.match("detail" in outcome ? outcome.detail : "", /; iron_pickaxe broke on the way; wooden_pickaxe remains; wooden_shovel broke on the way; no shovel remains$/u);
  if (failed) assert.match("detail" in outcome ? outcome.detail : "", /^\[NAVIGATION_NO_PATH\]/u);
});
