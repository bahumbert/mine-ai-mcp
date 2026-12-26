// Tests of the work tier's decision for one objective's next step: what its input reads of the agent's memory.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import type { HaulNote } from "../village/notes.ts";
import { SKILL_NAMES } from "../actions.ts";
import { situationView } from "./situation-options.ts";
import { answers, AYLA_DOOR, homeAt, openVoteOf, plotRow, villager, World } from "../village/village-fixtures.test.ts";
import { AgentMemory } from "./agent-memory.ts";
import { decideStep, villageInput, type DecideStepHost } from "./decide-step.ts";
import { FailedSteps } from "./failed-steps.ts";
import { WorkCalls } from "./work-call.ts";
import { newWork } from "./work.ts";

test("a claim seen since the last step is in the next decision's input", async () => {
  const runtime = new FakeRuntime();
  const { mind, action } = scriptedMind();
  const reads: { self: string; at: { readonly position: Position; readonly dimension: string } }[] = [];
  const read = runtime.signClaims.bind(runtime);
  runtime.signClaims = async (self, at) => {
    reads.push({ self, at });
    return read(self, at);
  };
  const persona = testPersona();
  const options = { runtime, persona, mind, otherAgents: { names: () => [] }, log: () => {} };
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  const signal = new AbortController().signal;
  const host: DecideStepHost = {
    options, stack: [work], memory: new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING)), relations: null, failedSteps: new FailedSteps(),
    settled: async () => {}, questionOpen: () => false, beginCall: () => new WorkCalls().begin(), laterInput: async () => undefined, runSignal: () => signal, resetModelFailures: () => {}, finish: () => {}, workExtras: async () => ({}), bodyAwayError: () => null,
  };
  const prompt = (index: number) => (action.requests[index] ?? []).map((turn) => turn.content).join("\n");
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { step: { skill: "collect_block", block: "oak_log", count: 16 } });

  const first: BotSnapshot = await runtime.status();
  await decideStep(host, work, first);
  assert.doesNotMatch(prompt(0), /claimed by/u, "no claim known yet");

  // The sign watch stored Tom's house while the step ran: the next decision reads it, around where the bot stands now.
  const { x, y, z } = first.position;
  runtime.claims = [{ owner: "Tom", kind: "structure", pending: false, dimension: first.dimension, min: { x: x + 27, y, z: z - 3 }, max: { x: x + 33, y: y + 5, z: z + 3 }, sign: { x: x + 26, y: y + 1, z }, lines: ["Tom", ""] }];
  const second: BotSnapshot = { ...first, position: { x: x + 1, y, z } };
  await decideStep(host, work, second);
  assert.match(prompt(1), /house claimed by "Tom" 29 blocks east/u);
  assert.deepEqual(reads.map((entry) => entry.self), [persona.username, persona.username]);
  assert.deepEqual(reads[1]?.at, { position: second.position, dimension: second.dimension });
});

test("move_things is in the work prompt only while a moved home leaves old land (plan 2026-12-23-collab-s2b-needs Task 16)", async () => {
  const oldDoor = { x: 0, y: 64, z: 0 };
  const newDoor = { x: 200, y: 64, z: 0 };
  const listed = async (note: HaulNote | null) => {
    const runtime = new FakeRuntime();
    const { mind, action } = scriptedMind();
    const persona = testPersona();
    const options = { runtime, persona, mind, otherAgents: { names: () => [] }, log: () => {} };
    const work = newWork({ text: "gather wood", requester: null, purpose: null });
    const signal = new AbortController().signal;
    const memory = new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING));
    memory.home = { ...homeAt(newDoor), moved: true };
    // Stored rows: the brain re-reads the store before each decision.
    runtime.areas = [plotRow(1, "home", oldDoor, persona.username), { ...plotRow(2, "home", newDoor, persona.username), landId: 2 }];
    const host: DecideStepHost = {
      options, stack: [work], memory, relations: null, failedSteps: new FailedSteps(), villageMove: { pendingMove: () => null, moveDone: () => {}, haulNote: () => note, saveHaul: () => {} },
      settled: async () => {}, questionOpen: () => false, beginCall: () => new WorkCalls().begin(), laterInput: async () => undefined,runSignal: () => signal, resetModelFailures: () => {}, finish: () => {}, workExtras: async () => ({}), bodyAwayError: () => null,
    };
    action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
    await decideStep(host, work, await runtime.status());
    return (action.requests[0] ?? []).map((turn) => turn.content).join("\n").split("\n").find((line) => line.includes('{"skill":"move_things"}'));
  };
  const note: HaulNote = { kind: "haul", oldDoor, carried: [], released: { doors: [], centres: [] } };
  assert.match(await listed(note) ?? "", /your old house \(door 0 64 0\)/u, "the line names the noted old door");
  assert.equal(await listed(null), undefined, "no old door noted");
});

test("a member with no house is offered claim_house for the free house it knows; with no village row it is not", async () => {
  const runtime = new FakeRuntime();
  const { mind, action } = scriptedMind();
  const persona = testPersona();
  const options = { runtime, persona, mind, otherAgents: { names: () => [] }, log: () => {} };
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  const signal = new AbortController().signal;
  const memory = new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING));
  const host: DecideStepHost = {
    options, stack: [work], memory, relations: null, failedSteps: new FailedSteps(),
    settled: async () => {}, questionOpen: () => false, beginCall: () => new WorkCalls().begin(), laterInput: async () => undefined, runSignal: () => signal, resetModelFailures: () => {}, finish: () => {}, workExtras: async () => ({}), bodyAwayError: () => null,
  };
  const prompt = (index: number) => (action.requests[index] ?? []).map((turn) => turn.content).join("\n");
  const step = { step: { skill: "collect_block", block: "oak_log", count: 16 } };
  action.reply(step, step);
  const status = await runtime.status();
  const door = { x: 40, y: 64, z: 9 };
  const box = plotBox("home", door);
  memory.villageFree = { houses: [{ builder: "Dirk", door, facing: "south", min: box.min, max: box.max, materials: {} }], ended: [] };

  await decideStep(host, work, status);
  assert.doesNotMatch(prompt(0), /claim_house/u, "a bot in no village is offered none");

  runtime.areas = [plotRow(1, "home", { x: 19, y: 64, z: 9 }, "Dirk", { village: true })];
  await decideStep(host, work, status);
  assert.match(prompt(1), /\{"skill":"claim_house","x":40,"y":64,"z":9\}/u);
});

test("a claim its village votes on asks for the words in the usage line; the vote's result waits out a situation event and is told once", async () => {
  const runtime = new FakeRuntime();
  const { mind, action } = scriptedMind();
  const persona = testPersona();
  const options = { runtime, persona, mind, otherAgents: { names: () => [] }, log: () => {} };
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  const signal = new AbortController().signal;
  const memory = new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING));
  // A village of three beside the free house: the bot's own village controller counts it and keeps the votes.
  const names = ["Dirk", "Finn", "Mo"];
  const world = new World([persona.username, ...names]);
  for (const name of names) villager(world, name);
  const bot = villager(world, persona.username);
  const rows = [{ x: 19, y: 64, z: 9 }, { x: -2, y: 64, z: 9 }, { x: -23, y: 64, z: 9 }].map((centre, index) => plotRow(1 + index, "home", centre, names[index]!, { village: true }));
  bot.memory.areas.push(...rows);
  bot.controller.saw(bot.snapshot());
  runtime.areas = rows;
  const door = { x: 40, y: 64, z: 9 };
  const box = plotBox("home", door);
  memory.villageFree = { houses: [{ builder: "Dirk", door, facing: "south", min: box.min, max: box.max, materials: {} }], ended: [] };
  let situation: Awaited<ReturnType<DecideStepHost["laterInput"]>>;
  const host: DecideStepHost = {
    options, stack: [work], memory, relations: null, failedSteps: new FailedSteps(), villageMove: bot.controller,
    settled: async () => {}, questionOpen: () => false, beginCall: () => new WorkCalls().begin(), laterInput: async () => situation, runSignal: () => signal, resetModelFailures: () => {}, finish: () => {}, workExtras: async () => ({}), bodyAwayError: () => null,
  };
  const prompt = (index: number) => (action.requests[index] ?? []).map((turn) => turn.content).join("\n");
  const step = { step: { skill: "collect_block", block: "oak_log", count: 16 } };
  action.reply(step, step, step, step);
  const status = await runtime.status();

  await decideStep(host, work, status);
  assert.match(prompt(0), /\{"skill":"claim_house","x":40,"y":64,"z":9,"say":"<ask the members>"\}/u);

  await bot.controller.claimVotes.ask(door, "May I take it?");
  answers(world, openVoteOf(world, persona.username).id, { Dirk: false, Finn: false });
  const info = { kind: "bedtime", cause: "night has come", raisedAt: 0 } as const;
  const view = situationView({ info, snapshot: status, places: [], objective: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", ordinary: null, deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000 });
  situation = { info, view, objective: null, running: null, deciding: true };
  await decideStep(host, work, status);
  assert.doesNotMatch(prompt(1), /members said/u, "a situation event decides: the result waits");

  situation = undefined;
  await decideStep(host, work, status);
  await decideStep(host, work, status);
  assert.match(prompt(2), /^- the members said no \(0 yes, 2 no\) to your claim of the house at 40 64 9\.$/mu);
  assert.doesNotMatch(prompt(3), /members said/u, "told once");
});

test("a free house a player's sign offers is a line with its words, and claim_house is offered its door", async () => {
  const runtime = new FakeRuntime();
  const { mind, action } = scriptedMind();
  const persona = testPersona();
  const options = { runtime, persona, mind, otherAgents: { names: () => [] }, log: () => {} };
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  const signal = new AbortController().signal;
  const memory = new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING));
  const host: DecideStepHost = {
    options, stack: [work], memory, relations: null, failedSteps: new FailedSteps(),
    settled: async () => {}, questionOpen: () => false, beginCall: () => new WorkCalls().begin(), laterInput: async () => undefined, runSignal: () => signal, resetModelFailures: () => {}, finish: () => {}, workExtras: async () => ({}), bodyAwayError: () => null,
  };
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  const door = { x: 40, y: 64, z: 9 };
  runtime.areas = [plotRow(1, "home", { x: 19, y: 64, z: 9 }, "Dirk", { village: true })];
  for (const up of [0, 1]) runtime.world.set(`${door.x},${door.y + up},${door.z}`, "oak_door");
  // A sign with an empty first line, a block beside the door.
  runtime.freeSignRows = [[door.x + 1, door.y, door.z + 1, JSON.stringify(["", "come in", "", ""])]];
  await decideStep(host, work, await runtime.status());
  const prompt = (action.requests[0] ?? []).map((turn) => turn.content).join("\n");
  assert.match(prompt, /names no owner, at the door x=40 y=64 z=9: "come in"\./u);
  assert.match(prompt, /\{"skill":"claim_house","x":40,"y":64,"z":9\}/u);
});

test("the work input offers a free house, with its room, while building one is offered and none of its own is unfinished", async () => {
  const runtime = new FakeRuntime();
  const persona = { ...testPersona(), username: "Ayla" };
  const options = { runtime, persona, mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const tastes = { loves: ["building"], likes: [], dislikes: [], hates: [] } as const;
  // Theo is a member in game; Tom is a player who is no member, the one a free house is offered to (S3 D4).
  const ayla = villager(new World(["Ayla", "Theo", "Tom"]), "Ayla", { door: AYLA_DOOR, tastes });
  ayla.controller.saw(ayla.snapshot());
  ayla.memory.areas.push(plotRow(50, "home", { x: 21, y: 64, z: 0 }, "Theo", { village: true }));
  const memory = new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING));
  memory.areas.push(...ayla.memory.areas);
  const host: DecideStepHost = {
    options, stack: [], memory, relations: null, failedSteps: new FailedSteps(), villageMove: ayla.controller,
    settled: async () => {}, questionOpen: () => false, beginCall: () => new WorkCalls().begin(), laterInput: async () => undefined, runSignal: () => new AbortController().signal, resetModelFailures: () => {}, finish: () => {}, workExtras: async () => ({}), bodyAwayError: () => null,
  };
  const status = { ...await runtime.status(), position: AYLA_DOOR, dimension: "minecraft:overworld" };
  assert.match(villageInput(host, status, []).villageFree?.room ?? "", /^room for a free house: .*of your home/u);
  memory.building.unfinished = { kind: "medium medieval house", template: "medieval-medium", as: "free", site: { door: { x: 0, y: 64, z: 80 }, facing: "north" }, part: 1, owner: "Ayla", dimension: "minecraft:overworld" };
  assert.equal(villageInput(host, status, []).villageFree, undefined, "its own is unfinished");
  memory.building.unfinished = null;
  ayla.controller.saw({ ...ayla.snapshot(), players: ayla.snapshot().players.filter((player) => player.username === "Theo") });
  assert.equal(villageInput(host, status, []).villageFree, undefined, "only a member in game: no player could take the house");
  memory.areas.length = ayla.memory.areas.length = 0;
  assert.equal(villageInput(host, status, []).villageFree, undefined, "in no village");
});

test("the next decision's input holds her own areas and another bot's near her; memory.areas stays hers", async () => {
  const runtime = new FakeRuntime();
  const { mind, action } = scriptedMind();
  const persona = testPersona();
  const options = { runtime, persona, mind, otherAgents: { names: () => [] }, log: () => {} };
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  const signal = new AbortController().signal;
  const memory = new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING));
  const host: DecideStepHost = {
    options, stack: [work], memory, relations: null, failedSteps: new FailedSteps(),
    settled: async () => {}, questionOpen: () => false, beginCall: () => new WorkCalls().begin(), laterInput: async () => undefined, runSignal: () => signal, resetModelFailures: () => {}, finish: () => {}, workExtras: async () => ({}), bodyAwayError: () => null,
  };
  const own = { regionId: 4, label: "the patch", owner: "Ayla", min: { x: 0, y: 60, z: 0 }, max: { x: 9, y: 80, z: 8 } };
  // Her own area is a stored row: the brain re-reads the store before each decision, so a row only in memory would go.
  runtime.areas = [own];
  const first = await runtime.status();
  const { x, y, z } = first.position;
  runtime.peers = [{ regionId: -1, holder: "Tom", label: "Tom's house", owner: "Tom", min: { x: x + 1, y, z: z - 2 }, max: { x: x + 7, y: y + 4, z: z + 2 } }];
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await decideStep(host, work, first);
  const prompt = (action.requests[0] ?? []).map((turn) => turn.content).join("\n");
  assert.match(prompt, /"Tom's house" of another bot \(held by "Tom"/u, "the peer area is shown without an id");
  assert.match(prompt, /#4 the patch/u, "her own area keeps its id");
  assert.deepEqual(memory.areas, [own], "the skills' list stays her own");
});
