// Situation work retains the ordinary work it interrupted.
import test from "node:test";
import assert from "node:assert/strict";
import { neededWork, objectiveWork, pushAbove, pushHandoff, pushSituation, runStepOver, topWork, waitBelowOrdinary, workUnderQuestion } from "./stack.ts";
import { newWork, type SituationState, type StepDecision, type Work } from "./work.ts";
import { Body } from "../body.ts";
import { type Handoff, runHandoff } from "../relations/handoff.ts";
import type { ItemCount } from "../relations/types.ts";
import { FakeRuntime } from "../testing.ts";

const planned: StepDecision = { kind: "step", thought: "", step: { skill: "go_to", x: 1, y: 64, z: 0 } };
const state = (kind: SituationState["info"]["kind"]): SituationState => ({ info: { kind, cause: kind, raisedAt: 0 }, order: null, told: false });

test("situations preserve the planned step and do not abort work; lookups skip them", () => {
  const goal = newWork({ text: "get materials", requester: null, purpose: null });
  const step = new AbortController();
  const running = { step: planned.step, controller: new AbortController() };
  goal.step = step;
  goal.running = running;
  const stack = [goal];
  const night = pushSituation(stack, state("night"), "night", planned);
  const health = pushSituation(stack, state("low_health"), "health", planned);
  assert.equal(step.signal.aborted, false);
  assert.equal(goal.step, step);
  assert.equal(goal.running, running);
  assert.equal(running.controller.signal.aborted, false);
  // Plan w2-a3 T3: a plan decided for a scene that a newer situation interrupts is stale; the model decides again.
  assert.equal(night.planned, null);
  assert.equal(health.planned, planned);
  assert.equal(topWork(stack), goal);
  assert.equal(neededWork(stack, health), goal);
});

test("the running objective is the topmost work that is neither a situation nor a hand-off", () => {
  const goal = newWork({ text: "forge an iron kit", requester: null, purpose: null });
  const give = newWork({ text: "give Theo bread", requester: null, purpose: null, handoff: { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 1 }] } });
  const stack = [goal, give];
  pushSituation(stack, state("night"), "night", planned);
  assert.equal(objectiveWork(stack), goal);
  assert.equal(objectiveWork([give]), undefined);
});

// What the code does now, no spec decides it: a new question takes `objectiveWork` as its work, which reads past the hand-off only, and `workUnderQuestion` never reads past the work the question was asked over.
test("a hand-off on an errand not started, over an own goal: a new night question is asked about the errand and stays about it, a question held over the own goal stays about the goal, and once the errand has started it is the work under that question (the join of main's hand-off read past and the collaboration track's unstarted errand read past)", () => {
  const goal = newWork({ text: "forge an iron kit", requester: null, purpose: null });
  const errand = newWork({ text: "fetch logs for Theo", requester: null, purpose: "woodcutting", needErrand: { needId: "n1", poster: "Theo", items: [{ item: "spruce_log", count: 64 }] } });
  const give = newWork({ text: "give Theo bread", requester: null, purpose: null, handoff: { kind: "give", tradeId: "t", partner: "Theo", items: [{ item: "bread", count: 1 }] } });
  const stack = [goal, errand, give];
  // `SituationHost` takes `objectiveWork` as the work a question is asked over when it is raised.
  assert.equal(objectiveWork(stack), errand);
  assert.equal(workUnderQuestion(stack, errand), errand);
  assert.equal(workUnderQuestion(stack, goal), goal);
  errand.taken = 1;
  assert.equal(workUnderQuestion(stack, goal), errand);
});

test("situations without ordinary work retain the bottom situation's needs", () => {
  const stack = [];
  const respawn = pushSituation(stack, state("respawn"), "respawn", planned);
  const health = pushSituation(stack, state("low_health"), "health", planned);
  assert.equal(topWork(stack), undefined);
  assert.equal(neededWork(stack, health), respawn);
  assert.equal(neededWork(stack, respawn), respawn);
});

test("another hand-off coming due during a give's drop lets the toss finish: what was taken is credited", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 2, y: 64, z: 0 } }], inventory: [{ name: "bread", count: 8 }] };
  const stop = new AbortController();
  const bread = [{ item: "bread", count: 5 }];
  const give: Handoff = { kind: "give", tradeId: "t", partner: "Steve", items: bread };
  const work = newWork({ text: "give", requester: null, purpose: null, handoff: give });
  work.step = stop;
  const stack = [work];
  runtime.durations.drop_item = 3;
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "bread", dropped: 5 }], recipient: { collected: true, collectedCount: 5, settled: true } });
  const wait = runtime.wait.bind(runtime);
  runtime.wait = (id) => {
    if (!stop.signal.aborted && runtime.submitted.at(-1)?.tool === "drop_item") pushHandoff(stack, newWork({ text: "other", requester: null, purpose: null, handoff: { ...give, tradeId: "u", partner: "Theo" } }));
    return wait(id);
  };
  const taken: ItemCount[] = [];
  await runHandoff({ runtime, body: new Body(runtime, () => undefined), signal: stop.signal }, give, (c) => taken.push(c), undefined, undefined, new AbortController().signal);
  assert.equal(stop.signal.aborted, true);
  assert.deepEqual(taken, bread);
  assert.deepEqual(runtime.cancelled, []);
});

/** A trade's give due for the bot's own goal, as a hand-off (`pushHandoff`). */
const shelterGive = () => newWork({ text: "give Vex 1 dirt", requester: null, purpose: null, handoff: { kind: "give", tradeId: "t1", partner: "Vex", items: [{ item: "dirt", count: 1 }] } });

test("a give due in a shelter, then an order, then a stopped shelter step: the give is next after the order", async () => {
  const own = newWork({ text: "own goal", requester: null, purpose: null });
  const stack: Work[] = [own];
  own.running = { step: { skill: "dig_shelter", minutes: 5 }, controller: new AbortController() };
  pushHandoff(stack, shelterGive());
  pushAbove(stack, newWork({ text: "order", requester: "Steve", purpose: null }));
  own.running = null;
  await runStepOver(stack, own, async () => ({ result: { status: "stopped" } as const }));
  stack.pop(); // the order is over: nobody shelters now
  assert.equal(stack.at(-1)!.objective.text, "give Vex 1 dirt");
});

test("a give held back for a mob at the way out takes its turn after a stopped step too", async () => {
  const own = newWork({ text: "own goal", requester: null, purpose: null });
  const held = shelterGive();
  const stack: Work[] = [own, held];
  assert.equal(waitBelowOrdinary(stack, held), true);
  await runStepOver(stack, own, async () => ({ result: { status: "stopped" } as const }));
  assert.equal(stack.at(-1), held);
});

test("a shelter step that throws (a body restart) raises its waiting give as a finished step does", async () => {
  const own = newWork({ text: "own goal", requester: null, purpose: null });
  const stack: Work[] = [own];
  own.running = { step: { skill: "dig_shelter", minutes: 5 }, controller: new AbortController() };
  pushHandoff(stack, shelterGive());
  own.running = null;
  await assert.rejects(runStepOver(stack, own, async () => { throw new Error("BodyDown"); }), /BodyDown/);
  assert.equal(stack.at(-1)!.objective.text, "give Vex 1 dirt");
});
