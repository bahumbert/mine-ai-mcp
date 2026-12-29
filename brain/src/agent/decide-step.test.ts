// Tests of the work tier's decision for one objective's next step: what its input reads of the agent's memory.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox } from "../../../src/world/plots.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { personaSkills, type Persona } from "../persona.ts";
import { ChestAsks } from "../relations/chest-asks.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { Objective } from "../mind.ts";
import { FakeRuntime, scriptedMind, testPersona, until } from "../testing.ts";
import type { HaulNote } from "../village/notes.ts";
import { SKILL_NAMES } from "../actions.ts";
import { agentFor, say, steveAt } from "./agent-fixtures.test.ts";
import { situationView } from "./situation-options.ts";
import { answers, AYLA_DOOR, homeAt, openVoteOf, plotRow, villager, carryingMember, World } from "../village/village-fixtures.test.ts";
import { AgentMemory } from "./agent-memory.ts";
import { decideStep, villageInput, type DecideStepHost } from "./decide-step.ts";
import { FailedSteps } from "./failed-steps.ts";
import { WorkCalls } from "./work-call.ts";
import { newWork } from "./work.ts";

/** How the offer line starts after the items it says are lacked; its full words are `chest-lines.test.ts`'s. */
const OFFER = `"Bo" has a house near: you can ask them for items`;
const USAGE = `"skill":"ask_chest"`;
const NOW = 1_000_000;
const WALL = Date.parse("2026-12-24T10:00:00.000Z");
const MINUTE_MS = 60_000;

/** A runtime that also answers the claims of the database: Bo's house, its door two blocks from the start. */
function runtimeWithBosHouse(): FakeRuntime {
  const runtime = new FakeRuntime();
  const query = runtime.queryBotData.bind(runtime);
  runtime.queryBotData = async (sql) => (sql.includes("FROM observed_claims") ? [["Bo", "structure", 1, 63, -1, 3, 66, 1, 2, 64, 0, "2026-12-23T10:00:00.000Z"]] : query(sql));
  return runtime;
}

/**
 * A work host of one objective on a chest board where Bo is a local bot: `h.lacked` is what the running work lacks, `h.time`
 * the board's clock. `h.sent(i)` is the i-th work call (system and user), `h.ask()` asks Bo for 3 bread, read by Bo.
 */
function chestHost(o: { readonly persona?: Persona; readonly relation?: boolean; readonly offerLacked?: readonly string[]; readonly objective?: Objective } = {}) {
  const runtime = runtimeWithBosHouse();
  const { mind, action } = scriptedMind();
  const persona = o.persona ?? testPersona();
  const options = { runtime, persona, mind, otherAgents: { names: () => [] }, log: () => {} };
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join(persona.username);
  board.join("Bo");
  const time = { at: NOW };
  const lacked: string[] = [];
  const chests = new ChestAsks({
    self: persona.username, board, runtime, grantMinutes: 10, now: () => time.at, wallNow: () => WALL + (time.at - NOW),
    isOnline: () => true, score: async () => {}, log: () => {}, lacks: () => lacked,
  });
  const work = newWork(o.objective ?? (o.offerLacked === undefined ? { text: "get me 3 bread", requester: "Steve", purpose: null } : { text: "ask Bo for bread", requester: null, purpose: "caring", offerLacked: o.offerLacked }));
  const signal = new AbortController().signal;
  const host: DecideStepHost = {
    options, stack: [work], memory: new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING)), relations: null, failedSteps: new FailedSteps(),
    ...(o.relation !== false && { chests }),
    settled: async () => {}, questionOpen: () => false, beginCall: () => new WorkCalls().begin(), laterInput: async () => undefined, runSignal: () => signal, resetModelFailures: () => {}, finish: () => {}, workExtras: async () => ({}), bodyAwayError: () => null,
  };
  const decide = async () => decideStep(host, work, await runtime.status());
  const sent = (index: number) => (action.requests[index] ?? []).map((turn) => turn.content).join("\n");
  const ask = () => {
    board.post({ owner: "Bo", asker: persona.username, items: [{ item: "bread", count: 3 }], say: "Bread?", postedAt: time.at, dimension: "overworld" });
    chests.heard(board.ask("Bo", persona.username));
  };
  const reply = () => action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  return { runtime, action, board, time, lacked, work, chests, host, decide, sent, ask, reply };
}

test("an own goal, a house known and nothing lacked: no offer, no ask_chest line, and the prompt is byte-equal to one without the chest relation", async () => {
  const objective = { text: "gather wood", requester: null, purpose: null };
  const known = chestHost({ objective });
  const without = chestHost({ objective, relation: false });
  for (const h of [known, without]) {
    h.reply();
    await h.decide();
  }
  assert.equal(known.sent(0), without.sent(0));
});

/** How the line of who can be asked starts, Bo alone (plan 2026-12-29-ask-on-order Task 1); its full words are `chest-offer.test.ts`'s. */
const ASKING = `\n- you can ask "Bo" for items from their chest `;

test("an order's work call with nothing lacked says who can be asked and has the ask_chest line, on one read of the claims", async () => {
  const h = chestHost();
  const read: string[] = [];
  const query = h.runtime.queryBotData.bind(h.runtime);
  h.runtime.queryBotData = async (sql) => {
    read.push(sql);
    return query(sql);
  };
  h.reply();
  await h.decide();
  assert.ok(h.sent(0).includes(ASKING), h.sent(0));
  assert.ok(h.sent(0).includes(`${USAGE},"owner":"<username>","op":"take",`), h.sent(0));
  assert.equal(read.filter((sql) => sql.includes("placed_containers")).length, 1);
});

test("no line of who can be asked outside an order: an own goal, a need's errand, a situation event, a persona that cannot take from a chest", async () => {
  const without = (skill: string) => testPersona({ skills: personaSkills(testPersona()).filter((entry) => entry !== skill) });
  const cases: Record<string, Parameters<typeof chestHost>[0]> = {
    "own goal": { objective: { text: "gather wood", requester: null, purpose: null } },
    "a need's errand": { objective: { text: "get 3 bread for Cy", requester: null, purpose: "caring", needErrand: { needId: "n1", poster: "Cy", items: [{ item: "bread", count: 3 }] } } },
    "no ask_chest": { persona: without("ask_chest") },
    "no get_items": { persona: without("get_items") },
    "a situation event": {},
  };
  for (const [name, options] of Object.entries(cases)) {
    const h = chestHost(options);
    if (name === "a situation event") {
      const info = { kind: "bedtime", cause: "night has come", raisedAt: 0 } as const;
      const view = situationView({ info, snapshot: await h.runtime.status(), places: [], objective: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", ordinary: null, deaths: { total: 0, atNight: 0 }, night: true, timeOfDay: 13_000 });
      h.host.laterInput = async () => ({ info, view, objective: null, running: null, deciding: true });
    }
    h.reply();
    await h.decide();
    assert.doesNotMatch(h.sent(0), /you can ask "|"skill":"ask_chest"/u, `${name}: ${h.sent(0)}`);
  }
});

test("with an offer of goods shown the order's call adds no line of who can be asked", async () => {
  const h = chestHost();
  h.lacked.push("bread");
  h.reply();
  await h.decide();
  assert.ok(h.sent(0).includes(`\n- you lack bread: ${OFFER}`), h.sent(0));
  assert.doesNotMatch(h.sent(0), /you can ask "/u);
});

test("the nearest owner lends me nothing: its offer is no ask, and the order's call names the other owner", async () => {
  const h = chestHost();
  const query = h.runtime.queryBotData.bind(h.runtime);
  h.runtime.queryBotData = async (sql) => (sql.includes("FROM observed_claims")
    ? [["Bo", "structure", 1, 63, -1, 3, 66, 1, 2, 64, 0, "2026-12-23T10:00:00.000Z"], ["Cy", "structure", 8, 63, -1, 10, 66, 1, 9, 64, 0, "2026-12-23T10:00:00.000Z"]] : query(sql));
  h.board.join("Cy");
  h.lacked.push("bread");
  h.ask();
  h.board.answer("Bo", h.host.options.persona.username, { lend: "no", why: "stranger" }, h.time.at);
  h.reply();
  await h.decide();
  assert.match(h.sent(0), /\n- "Bo" lends only to their village and friends/u);
  assert.ok(h.sent(0).includes(`\n- you can ask "Cy" for items from their chest `), h.sent(0));
  assert.ok(h.sent(0).includes(USAGE));
});

test("a house that is a warehouse's sign is nobody to ask", async () => {
  const h = chestHost();
  h.runtime.areas = [plotRow(60, "warehouse", { x: 2, y: 64, z: 0 }, "Bo", { village: true })];
  h.host.memory.areas.push(...h.runtime.areas);
  h.reply();
  await h.decide();
  assert.doesNotMatch(h.sent(0), /you can ask "|"skill":"ask_chest"/u);
});

test("an objective that keeps what its goal offer named gets the offer and the ask_chest line in its first work call, with no step; not once it is carried (plan Task 12c)", async () => {
  const lacking = chestHost({ offerLacked: ["bread"] });
  lacking.reply();
  await lacking.decide();
  assert.ok(lacking.sent(0).includes(`\n- you lack bread: ${OFFER}`), lacking.sent(0));
  assert.ok(lacking.sent(0).includes(USAGE));

  const carrying = chestHost({ offerLacked: ["bread"] });
  carrying.runtime.snapshot = { ...carrying.runtime.snapshot, inventory: [{ name: "bread", count: 1 }] };
  carrying.reply();
  await carrying.decide();
  assert.doesNotMatch(carrying.sent(0), /has a house near|ask_chest/u);
});

test("a mined block is had once a drop of it is carried; a block that drops itself is judged by its own name (plan Task 12c)", async () => {
  const cases = [
    { block: "iron_ore", drops: ["raw_iron"], carried: "raw_iron", kept: undefined, offered: false },
    { block: "iron_ore", drops: ["raw_iron"], carried: "raw_iron", kept: ["iron_ore"], offered: false },
    { block: "iron_ore", drops: ["raw_iron"], carried: undefined, kept: undefined, offered: true },
    { block: "gravel", drops: ["gravel", "flint"], carried: "flint", kept: undefined, offered: true },
  ];
  for (const { block, drops, carried, kept, offered } of cases) {
    // An own goal: an order's call would have the ask_chest line from who can be asked.
    const h = chestHost(kept === undefined ? { objective: { text: "gather wood", requester: null, purpose: null } } : { offerLacked: kept });
    h.work.mined.set(block, drops);
    h.lacked.push(block);
    h.runtime.snapshot = { ...h.runtime.snapshot, inventory: carried === undefined ? [] : [{ name: carried, count: 3 }] };
    h.reply();
    await h.decide();
    assert.equal(h.sent(0).includes(`: ${OFFER}`), offered, `${block} with ${carried ?? "nothing"} carried: ${h.sent(0)}`);
    assert.equal(h.sent(0).includes(USAGE), offered);
  }
});

test("what the goal offer named is kept past a failed step and dropped after the first done one (plan Task 12c)", async () => {
  const h = chestHost({ offerLacked: ["bread"] });
  h.work.taken = 1;
  h.work.steps.push({ step: "ask Bo for 3 cake out of their chest", outcome: "failed", detail: "Bo holds none" });
  h.reply();
  await h.decide();
  assert.ok(h.sent(0).includes(`: ${OFFER}`), h.sent(0));
  assert.ok(h.sent(0).includes(USAGE), "a failed ask can be tried again");

  h.work.taken = 2;
  h.work.doneSteps = 1;
  h.reply();
  await h.decide();
  assert.doesNotMatch(h.sent(1), /has a house near|ask_chest/u);
});

test("a persona whose skills leave ask_chest or get_items out is offered no chest", async () => {
  for (const left of ["ask_chest", "get_items"]) {
    const h = chestHost({ persona: testPersona({ skills: personaSkills(testPersona()).filter((skill) => skill !== left) }) });
    h.lacked.push("bread");
    h.reply();
    await h.decide();
    assert.doesNotMatch(h.sent(0), /has a house near|"skill":"ask_chest"/u, `without ${left}`);
  }
});

test("an order running get_items: after a yes the next work call says what is lent; after 2 minutes without an answer, that there was none", async () => {
  const h = chestHost();
  h.lacked.push("bread");
  h.work.steps.push({ step: `get 3 bread`, outcome: "failed", detail: "none found" });
  h.ask();
  h.board.answer("Bo", h.host.options.persona.username, { lend: "yes", places: [{ x: 2, y: 64, z: 0, blockName: "chest", items: [{ item: "bread", count: 8 }] }] }, h.time.at);
  h.runtime.chestGrantRows = [["bread", 3, new Date(WALL + 10 * MINUTE_MS).toISOString()]];
  h.reply();
  await h.decide();
  assert.ok(h.sent(0).includes(`\n- "Bo" lends you 3 bread from their chests: get_items takes them.`), "lent");

  h.time.at += 11 * MINUTE_MS; // the loan is over
  h.ask();
  h.time.at += 2 * MINUTE_MS;
  h.reply();
  await h.decide();
  assert.ok(h.sent(1).includes(`\n- "Bo" did not answer your ask for 3 bread.`), "no answer");
});

test("bot data that cannot be read costs no reply: the model is called both times and no bad reply is counted", async () => {
  const h = chestHost();
  h.lacked.push("bread");
  h.ask();
  h.board.answer("Bo", h.host.options.persona.username, { lend: "yes", places: [] }, h.time.at);
  h.runtime.queryBotData = async () => {
    throw new Error("disk I/O error");
  };
  for (let call = 0; call < 2; call += 1) {
    h.reply();
    assert.notEqual(await h.decide(), null);
  }
  assert.equal(h.action.requests.length, 2);
  assert.equal(h.work.badReplies, 0);
  assert.ok(h.sent(1).includes(`\n- "Bo" said yes to bread.`));
});

test("a running agent's work call after its get_items step offers the chest of a local bot: the lack of the running work reaches the offer", async (t) => {
  const runtime = runtimeWithBosHouse();
  runtime.snapshot = { ...runtime.snapshot, players: [steveAt(3), { username: "Bo", position: { x: 2, y: 64, z: 0 } }] };
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  board.join("Ayla");
  board.join("Bo");
  const { agent, chat, action } = agentFor(t, runtime, {}, { chestBoard: board });
  chat.reply({ say: "On it.", route: "act", request: "get 3 bread for Steve" });
  action.reply({ step: { skill: "get_items", items: [{ item: "bread", count: 3 }] } }, { give_up: "no bread" });
  await agent.handle(say("Steve", "Ayla get me 3 bread"));
  await until(() => action.requests.length >= 2, 5_000);
  const sent = (index: number) => (action.requests[index] ?? []).map((turn) => turn.content).join("\n");
  assert.doesNotMatch(sent(0), /has a house near/u, "nothing lacked before the step");
  assert.ok(sent(1).includes(`\n- you lack bread: ${OFFER}`), sent(1));
  assert.ok(sent(1).includes(USAGE));
});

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
  memory.building.unfinished = { kind: "small medieval house", template: "medieval-small", site: { door: { x: 300, y: 64, z: 0 }, facing: "south" }, part: 1, owner: "Ayla", dimension: "minecraft:overworld", previous: memory.building.unfinished };
  assert.equal(villageInput(host, status, []).villageFree, undefined, "its own is unfinished, kept behind a later house");
  memory.building.unfinished = null;
  ayla.controller.saw({ ...ayla.snapshot(), players: ayla.snapshot().players.filter((player) => player.username === "Theo") });
  assert.equal(villageInput(host, status, []).villageFree, undefined, "only a member in game: no player could take the house");
  memory.areas.length = ayla.memory.areas.length = 0;
  assert.equal(villageInput(host, status, []).villageFree, undefined, "in no village");
});

test("a member's work call says its warehouse holds no chest yet, with the step for its bag (village run J1)", async () => {
  const { mind, action } = scriptedMind();
  const { ayla, runtime, options, memory } = carryingMember([{ name: "cobblestone", count: 64 }], mind);
  const work = newWork({ text: "tidy up", requester: "Steve", purpose: null });
  const host: DecideStepHost = {
    options, stack: [work], memory, relations: null, failedSteps: new FailedSteps(), villageMove: ayla.controller,
    settled: async () => {}, questionOpen: () => false, beginCall: () => new WorkCalls().begin(), laterInput: async () => undefined, runSignal: () => new AbortController().signal, resetModelFailures: () => {}, finish: () => {}, workExtras: async () => ({}), bodyAwayError: () => null,
  };
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 1 } });
  await decideStep(host, work, await runtime.status());
  const sent = (action.requests[0] ?? []).map((turn) => turn.content).join("\n");
  assert.ok(sent.includes(`\nshared warehouse (put in and take freely): it holds no chest yet; a chest placed inside it is open to every member: {"skill":"get_items","items":[{"item":"chest","count":1}]} gets one, then `), sent);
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

test("goods left in a house near get their own line and the ask_chest line with nothing lacked; a persona that cannot take from a chest gets neither", async () => {
  const personas = [testPersona(), testPersona({ skills: personaSkills(testPersona()).filter((skill) => skill !== "get_items") })];
  const [asker, cannot] = personas.map((persona) => {
    const h = chestHost({ persona });
    h.board.left.put({ owner: "Bo", asker: persona.username, dimension: "overworld" }, { x: 1, y: 64, z: 0, blockName: "chest" }, [{ item: "cobblestone", count: 3 }], "2026-12-23T11:00:00.000Z");
    const query = h.runtime.queryBotData.bind(h.runtime);
    h.runtime.queryBotData = async (sql) => (sql.includes("observed_by_bot_id FROM observed_containers") ? [[1, 64, 0, "chest", 27, 0, "[]", "2026-12-23T11:00:00.000Z", "Bo"]] : query(sql));
    h.reply();
    return h;
  });
  await asker!.decide();
  await cannot!.decide();
  assert.match(asker!.sent(0), /\n- you put 3 cobblestone in "Bo"'s chest at 1 64 0 on their yes: ask_chest asks for them back\./u);
  assert.ok(asker!.sent(0).includes(USAGE), asker!.sent(0));
  assert.doesNotMatch(cannot!.sent(0), /you put 3 cobblestone|ask_chest/u);
});

// Review 2026-12-28, watch 1: the offer of goods, the offer of room and the goods to ask back are all judged on the chest facts.
for (const { inVillage, tables } of [
  { inVillage: false, tables: ["observed_claims", "placed_containers", "observed_containers"] },
  // A member's call reads two more: the signs that name it and the signs that offer a house.
  { inVillage: true, tables: ["observed_claims", "observed_signs", "observed_claims", "placed_containers", "observed_containers"] },
]) {
  test(`a work call ${inVillage ? "of a village member" : "outside a village"} with all three chest lines reads the chest facts once, and the next call reads them again`, async () => {
    const h = chestHost({ offerLacked: ["bread"] });
    const self = h.host.options.persona.username;
    h.work.noRoom = true;
    h.board.left.put({ owner: "Bo", asker: self, dimension: "overworld" }, { x: 1, y: 64, z: 0, blockName: "chest" }, [{ item: "cobblestone", count: 3 }], "2026-12-23T11:00:00.000Z");
    if (inVillage) {
      const world = new World([self, "Bo"]);
      villager(world, "Bo");
      const bot = villager(world, self);
      const rows = [plotRow(1, "home", { x: 19, y: 64, z: 9 }, "Bo", { village: true }), plotRow(2, "home", { x: -21, y: 64, z: 9 }, self, { village: true })];
      bot.memory.areas.push(...rows);
      bot.controller.saw(bot.snapshot());
      h.runtime.areas = rows;
      Object.assign(h.host, { villageMove: bot.controller });
    }
    const read: string[] = [];
    const query = h.runtime.queryBotData.bind(h.runtime);
    h.runtime.queryBotData = async (sql) => {
      read.push(/FROM (\w+)/u.exec(sql)?.[1] ?? sql);
      return sql.includes("observed_by_bot_id FROM observed_containers") ? [[1, 64, 0, "chest", 27, 0, "[]", "2026-12-23T11:00:00.000Z", "Bo"]] : query(sql);
    };
    h.reply();
    await h.decide();
    assert.deepEqual(read.toSorted(), tables.toSorted());
    for (const line of [`- you lack bread: ${OFFER}`, `- your store found no room: "Bo" has a house near`, `- you put 3 cobblestone in "Bo"'s chest`]) {
      assert.ok(h.sent(0).includes(`\n${line}`), `${line}\n${h.sent(0)}`);
    }
    h.reply();
    await h.decide();
    // Only the chest facts read this table.
    assert.equal(read.filter((table) => table === "placed_containers").length, 2);
  });
}
