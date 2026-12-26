// A village move through running agents (collaboration S1, spec D6; plan 2026-12-23-collab-s1-move-in Task 6w): the
// mover's work prompt and build step read the agreement made in chat, over fake runtimes on one fake clock.
import assert from "node:assert/strict";
import test from "node:test";
import { plotBox, PLOT_CONTACT, sharedSide } from "../../src/world/plots.ts";
import type { FakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";
import { clockUntil, journaledAgent, onClock, others, say, type Scope } from "./agent/agent-fixtures.test.ts";
import type { AgentOptions } from "./agent.ts";
import { ConversationBudget } from "./conversation/controller.ts";
import { memoryNote } from "./memory.ts";
import { newRelation } from "./relations/record.ts";
import type { BotSnapshot } from "./runtime-client.ts";
import { builder } from "./skills/unfinished-note-fixtures.test.ts";
import { FakeRuntime } from "./testing.ts";
import { VillageBoard } from "./village/board.ts";
import { homeAt } from "./village/village-fixtures.test.ts";

const HOST_DOOR = { x: 60, y: 64, z: 0 };
const HOUSE = { skill: "build", structure: "house", size: "small", own: true } as const;
const BESIDE = { ...HOUSE, beside: "home", side: "south" } as const;
/** What the work prompt says only while a move is to be made: the usage clause, and a place named by the partner's plot. */
const USAGE = /Your own house beside Ayla: "own":true, "beside", "side"/u;
const ROOM = /room for your house, your own home beside "Ayla" as you agreed \([^\n]*\): [^\n]*of Ayla's home/u;
const MOVE_LINES = /Your own house beside|of Ayla's home/u;
/** Fake time within which each awaited state is reached: a hang guard, no measure of speed. */
const HANG_MS = 60_000;

/** A running agent named `name` that rates `partner` a friend, on `board`, over `runtime`; it listens when this returns. */
async function resident(clock: FakeClock, scope: Scope, board: VillageBoard, runtime: FakeRuntime, name: string, partner: string) {
  runtime.notes.push(memoryNote({ kind: "relation", relation: newRelation(partner, Date.now(), 70) }));
  const logs: string[] = [];
  // Without conversations an agent hears no other agent; no model is free, so none opens a talk and takes a scripted reply.
  const options: Partial<AgentOptions> = { villageBoard: board, conversations: { budget: new ConversationBudget(2), modelFree: () => false }, otherAgents: others(partner), log: (line) => logs.push(line) };
  const started = journaledAgent(scope, runtime, { id: name, username: name, displayName: name }, options);
  await clockUntil(clock, () => logs.some((line) => line.startsWith("listening as")), HANG_MS);
  return { ...started, runtime, logs };
}

/**
 * Ayla, with a signed home, proposes in chat that Dirk moves beside it and Dirk accepts. Dirk has no home, stands 60
 * blocks west and carries a small house's materials and a sign.
 */
async function agreed(clock: FakeClock, scope: Scope) {
  const board = new VillageBoard({ startMinutes: 3, offersForgetMinutes: 60, log: () => undefined });
  const host = new FakeRuntime();
  host.snapshot = { ...host.snapshot, players: [{ username: "Dirk", position: { x: 3, y: 64, z: 3 } }] };
  host.seedLand({ home: HOST_DOOR, owner: "Ayla" });
  host.notes.push(memoryNote({ kind: "home", home: homeAt(HOST_DOOR) }));
  const runtime = builder();
  runtime.snapshot = { ...runtime.snapshot, players: ["Ayla", "Steve"].map((username) => ({ username, position: { x: 3, y: 64, z: 3 } })), inventory: [...runtime.snapshot.inventory, { name: "oak_sign", count: 1 }] };
  runtime.blockTags = { air: ["air", "replaceable"], oak_sign: ["standing_signs"] };
  const ayla = await resident(clock, scope, board, host, "Ayla", "Dirk");
  const dirk = await resident(clock, scope, board, runtime, "Dirk", "Ayla");

  ayla.chat.reply({ spoken_to: ["Ayla"], say: "Come and live beside me?", route: "talk", request: "", village: { action: "propose", mover: "them" } });
  host.inbox.push(say("Dirk", "Ayla, how are you?"));
  await clockUntil(clock, () => host.said.length === 1, HANG_MS);
  dirk.chat.reply({ spoken_to: ["Dirk"], say: "Yes, gladly.", route: "talk", request: "", village: { action: "accept" } });
  runtime.inbox.push({ username: "Ayla", channel: "whisper", message: host.said[0]!, addressed: false });
  await clockUntil(clock, () => dirk.events.some((event) => event.kind === "village" && event.event === "accepted") && runtime.said.length === 1, HANG_MS);
  return { ayla, dirk };
}

type Resident = Awaited<ReturnType<typeof resident>>;

const ordersEnded = (dirk: Resident) => dirk.events.filter((event) => event.kind === "objective" && event.event === "finished").length;

/** Steve orders a house of Dirk, whose work model sends `steps` in turn and then ends; returns once this order ends. */
async function orderedToBuild(clock: FakeClock, dirk: Resident, ...steps: readonly object[]) {
  const ended = ordersEnded(dirk);
  dirk.chat.reply({ spoken_to: ["Dirk"], say: "Building it.", route: "act", request: "build your house" }, { lines: [] });
  dirk.action.reply(...steps.map((step) => ({ step })), { done: "built the house" });
  dirk.runtime.inbox.push(say("Steve", "Dirk, build your house"));
  await clockUntil(clock, () => ordersEnded(dirk) > ended, HANG_MS);
}

/** The house's second part fails once: it is left half built, its plot reserved and its claim sign placed. */
function failSecondPart(dirk: Resident): void {
  const submit = dirk.runtime.submit.bind(dirk.runtime);
  dirk.runtime.submit = (tool, input) => {
    if (tool === "build_structure" && builds(dirk) === 1) dirk.runtime.failNext.build_structure = { error: "[BUILD_INCOMPLETE] 1 cell still wrong" };
    return submit(tool, input);
  };
}

/** What Dirk's work model read at its `call`-th call. */
const workPrompt = (dirk: Resident, call: number) => (dirk.action.requests[call] ?? []).map((turn) => turn.content).join("\n");
const stepDetails = (dirk: Resident) => dirk.events.flatMap((event) => (event.kind === "step" ? [event.detail] : []));
const moves = (dirk: Resident) => dirk.events.filter((event) => event.kind === "village" && event.event === "moved");
const builds = (dirk: Resident) => dirk.runtime.submitted.filter((call) => call.tool === "build_structure").length;

test("after the agreement in chat the work call names the move, build goes beside the partner, and the claim ends the move", onClock(async (clock, scope) => {
  const { dirk } = await agreed(clock, scope);
  // The same step again is sent back once before it is taken (`work-send-backs.ts`): the third is the one that runs.
  await orderedToBuild(clock, dirk, BESIDE, BESIDE, BESIDE);
  assert.match(workPrompt(dirk, 0), USAGE);
  assert.match(workPrompt(dirk, 0), ROOM);
  const home = dirk.runtime.areas.find((area) => area.plot?.kind === "home" && area.village !== true);
  assert.ok(home !== undefined && sharedSide(home, plotBox("home", HOST_DOOR)) >= PLOT_CONTACT, `${stepDetails(dirk).join("\n")}\n${JSON.stringify(home)}`);
  assert.equal(moves(dirk).length, 1, stepDetails(dirk).join("\n"));
  assert.match(workPrompt(dirk, 1), /Situation:/u, "there is a next work call");
  assert.doesNotMatch(workPrompt(dirk, 1), MOVE_LINES, "the next work call holds no move line");
  assert.match(stepDetails(dirk)[1] ?? "", /beside and side are for moving next to someone you agreed to live with/u, "no move left to make");
}));

test("a moved house with no sign yet keeps the move pending and the next work call names no place", onClock(async (clock, scope) => {
  const { dirk } = await agreed(clock, scope);
  dirk.runtime.snapshot = { ...dirk.runtime.snapshot, inventory: dirk.runtime.snapshot.inventory.filter((item) => item.name !== "oak_sign") };
  await orderedToBuild(clock, dirk, BESIDE);
  assert.match(workPrompt(dirk, 0), ROOM);
  assert.match(stepDetails(dirk)[0] ?? "", /no claim sign yet/u);
  assert.equal(moves(dirk).length, 0, "no claim written: still pending");
  assert.match(workPrompt(dirk, 1), /Situation:/u, "there is a next work call");
  assert.doesNotMatch(workPrompt(dirk, 1), MOVE_LINES, "the house stands: no second site is named");
}));

/** What keeps the move from being made now, as Dirk's status shows it, and the refusal that names the way on. */
const NOT_NOW: readonly { readonly when: string; readonly change: (snapshot: BotSnapshot) => BotSnapshot; readonly refusal: RegExp }[] = [
  {
    when: "the partner offline",
    change: (snapshot) => ({ ...snapshot, players: snapshot.players.filter((player) => player.username !== "Ayla") }),
    refusal: /^Ayla is away: "beside" and "side" wait until they are back; leave them out to build where you are or at "x","y","z"$/u,
  },
  {
    when: "the partner's land in another dimension",
    change: (snapshot) => ({ ...snapshot, dimension: "minecraft:the_nether" }),
    refusal: /^Ayla's land is in overworld: go there first, or build elsewhere with "x","y","z"/u,
  },
];

for (const { when, change, refusal } of NOT_NOW) {
  test(`with ${when} the work call names no move and build beside is refused with the way on`, onClock(async (clock, scope) => {
    const { dirk } = await agreed(clock, scope);
    dirk.runtime.snapshot = change(dirk.runtime.snapshot);
    await orderedToBuild(clock, dirk, BESIDE);
    assert.doesNotMatch(workPrompt(dirk, 0), MOVE_LINES);
    assert.match(stepDetails(dirk)[0] ?? "", refusal);
    assert.equal(builds(dirk), 0);
    assert.equal(moves(dirk).length, 0);
  }));
}

test("a move's house left half built ends no move, and the next work call says to finish it instead of naming places", onClock(async (clock, scope) => {
  const { dirk } = await agreed(clock, scope);
  failSecondPart(dirk);
  await orderedToBuild(clock, dirk, BESIDE);
  assert.match(workPrompt(dirk, 0), ROOM);
  assert.equal(builds(dirk), 2, stepDetails(dirk).join("\n"));
  assert.match(workPrompt(dirk, 1), /your unfinished small medieval house[^\n]*walks there and goes on with it/u);
  assert.doesNotMatch(workPrompt(dirk, 1), MOVE_LINES);
  assert.equal(moves(dirk).length, 0);
}));

test("a cancel with the move's house half built leaves an ordinary house: the next build finishes it where it stands", onClock(async (clock, scope) => {
  const { dirk } = await agreed(clock, scope);
  const memory = dirk.agent["memory"];
  failSecondPart(dirk);
  await orderedToBuild(clock, dirk, BESIDE);
  const door = memory.building.unfinished?.site.door;
  assert.ok(door, stepDetails(dirk).join("\n"));

  dirk.chat.reply({ spoken_to: ["Dirk"], say: "All right, we stay apart.", route: "talk", request: "", village: { action: "cancel" } });
  dirk.runtime.inbox.push(say("Ayla", "Dirk, let us not live together after all."));
  const cancelled = () => dirk.events.find((event) => event.kind === "village" && event.event === "cancelled");
  await clockUntil(clock, () => cancelled() !== undefined, HANG_MS);
  const cancel = cancelled();
  assert.ok(cancel?.kind === "village" && "partner" in cancel);
  assert.match(cancel.detail ?? "", /the house is finished as an ordinary house/u);

  const calls = dirk.action.requests.length;
  await orderedToBuild(clock, dirk, HOUSE);
  assert.equal(memory.building.unfinished, null, stepDetails(dirk).join("\n"));
  assert.match(stepDetails(dirk).at(-1) ?? "", /resumed your unfinished/u);
  assert.equal(dirk.runtime.areas.filter((area) => area.plot?.kind === "home" && area.village !== true).length, 1);
  assert.deepEqual(memory.home?.door, door);
  assert.equal(memory.home?.moved, undefined);
  assert.equal(moves(dirk).length, 0);
  for (let call = calls; call < dirk.action.requests.length; call += 1) assert.doesNotMatch(workPrompt(dirk, call), MOVE_LINES);
  assert.ok(dirk.action.requests.length > calls, "the second order was worked on");
}));
