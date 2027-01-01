// Tests of the wait skill: it ends when the named player has moved, or has answered the chest ask this bot waits on, when
// its seconds are over, or when it is stopped.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { describeStep, type Step } from "../actions.ts";
import type { StepRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { ChestAsks } from "../relations/chest-asks.ts";
import { ChestBoard } from "../relations/chest-board.ts";
import type { NearbyPlayer, Position } from "../runtime-client.ts";
import { runStep, type SkillContext } from "../skills.ts";
import { loopVerdict } from "../step-loop-rules.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const WAIT: Step = { skill: "wait", seconds: 30, for: "Tester" };
const START: Position = { x: 6.5, y: 69, z: -13.5 };
const tester = (position: Position | null = START): NearbyPlayer => ({ username: "Tester", position });

/** A runtime whose n-th status read (0 is the one the wait starts from) shows `players(n)`; `polls` counts the reads after it. */
function watching(players: (read: number) => readonly NearbyPlayer[]) {
  const runtime = new FakeRuntime();
  const status = runtime.status.bind(runtime);
  let reads = 0;
  runtime.status = async () => {
    runtime.snapshot = { ...runtime.snapshot, players: players(reads++) };
    return status();
  };
  return { runtime, polls: () => reads - 1 };
}

test("a player who never moves: the wait ends after its seconds, and says so", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const site = watching(() => [tester()]);
  const started = clock.now();
  const result = await clock.settle(runStep({ skill: "wait", seconds: 5, for: "Tester" }, contextFor(site.runtime)), 6_000);
  assert.deepEqual(result, { status: "done", detail: "waited 5 s: Tester did not move (at 6 69 -14)", sendAgain: true });
  assert.equal(site.polls(), 5);
  assert.equal(clock.now() - started, 5_000);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a wait ends once the player has moved 1 block, sideways, up or down, saying how far and where to; 0.9 does not end it", async () => {
  const cases = [
    { to: { ...START, x: 9.5 }, onRead: 2, detail: "waited 2 s: Tester moved 3.0 blocks (now at 9 69 -14)" },
    { to: { ...START, x: 7.4 }, detail: "waited 5 s: Tester did not move (at 7 69 -14)" },
    { to: { ...START, x: 7.5 }, detail: "waited 1 s: Tester moved 1.0 blocks (now at 7 69 -14)" },
    { to: { ...START, y: 69.9 }, detail: "waited 5 s: Tester did not move (at 6 69 -14)" },
    { to: { ...START, y: 70 }, detail: "waited 1 s: Tester moved 1.0 blocks (now at 6 70 -14)" },
    { to: { ...START, y: 68 }, detail: "waited 1 s: Tester moved 1.0 blocks (now at 6 68 -14)" },
  ];
  for (const { to, onRead = 1, detail } of cases) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const site = watching((read) => [tester(read < onRead ? START : to)]);
    const result = await clock.settle(runStep({ skill: "wait", seconds: 5, for: "tester" }, contextFor(site.runtime)), 6_000);
    assert.deepEqual(result, { status: "done", detail, sendAgain: true }, JSON.stringify(to));
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.deepEqual(site.runtime.submitted, [], "it stands still: no action is sent");
  }
});

test("a player who is not seen fails the wait at once", async () => {
  const cases = [
    { players: [], detail: "cannot see Tester: Tester is not in the world now: offline, or only watching in spectator mode" },
    { players: [tester(null)], detail: "cannot see Tester: Tester is online but too far away for you to know where they are: go_to a place you know, or say so" },
  ];
  for (const { players, detail } of cases) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const site = watching(() => players);
    assert.deepEqual(await clock.settle(runStep(WAIT, contextFor(site.runtime)), 0), { status: "failed", detail });
    assert.equal(site.polls(), 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("a player who is not seen inside an order fails the wait naming the asker as the one who hears the reason (plan 2026-12-10-order-completion T5b)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const site = watching(() => [tester(null)]);
  assert.deepEqual(await clock.settle(runStep(WAIT, contextFor(site.runtime, { requester: "Steve" })), 0), {
    status: "failed",
    detail: "cannot see Tester: Tester is online but too far away for you to know where they are: go_to a place you know, or give the order up saying why: Steve hears your reason",
  });
  assert.equal(site.polls(), 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a wait with no player stands still for its seconds: no read, no action sent, and another wait is a normal next move", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const site = watching(() => [tester()]);
  const started = clock.now();
  const result = await clock.settle(runStep({ skill: "wait", seconds: 5 }, contextFor(site.runtime)), 6_000);
  assert.deepEqual(result, { status: "done", detail: "waited 5 s", sendAgain: true });
  assert.equal(clock.now() - started, 5_000);
  assert.equal(site.polls(), -1, "no status is read");
  assert.deepEqual(site.runtime.submitted, [], "it stands still: no action is sent");
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a stop during a wait with no player ends it stopped, before its seconds are over, with no timer left", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const controller = new AbortController();
  const site = watching(() => []);
  const waiting = runStep({ skill: "wait", seconds: 30 }, contextFor(site.runtime, { signal: controller.signal }));
  await clock.advance(2_000);
  controller.abort();
  assert.deepEqual(await clock.settle(waiting, 0), { status: "stopped" });
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a wait for itself fails at once, naming the step that does move it", async () => {
  const site = watching(() => []);
  const result = await runStep({ skill: "wait", seconds: 30, for: "ayla" }, contextFor(site.runtime, { self: "Ayla" }));
  assert.deepEqual(result, { status: "failed", detail: "ayla is you: wait is for another player to move; to move yourself, send go_to" });
  assert.equal(site.polls(), -1, "nothing is read");
});

test("a player who leaves sight or the server during the wait has moved: the wait ends saying which", async () => {
  const cases = [
    { after: [tester(null)], detail: "waited 1 s: Tester moved out of your sight" },
    { after: [], detail: "waited 1 s: Tester went offline" },
  ];
  for (const { after, detail } of cases) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const site = watching((read) => (read === 0 ? [tester()] : after));
    assert.deepEqual(await clock.settle(runStep(WAIT, contextFor(site.runtime)), 2_000), { status: "done", detail, sendAgain: true });
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});

test("a stop between two polls ends the wait at once, with no further poll and no timer left", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const controller = new AbortController();
  const site = watching(() => [tester()]);
  const waiting = runStep(WAIT, contextFor(site.runtime, { signal: controller.signal }));
  await clock.advance(1_000);
  assert.equal(site.polls(), 1);
  controller.abort();
  assert.deepEqual(await clock.settle(waiting, 0), { status: "stopped" });
  await clock.advance(60_000);
  assert.equal(site.polls(), 1);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a stop while a poll is being read ends the wait stopped, whatever the read shows", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const controller = new AbortController();
  const site = watching((read) => {
    if (read === 0) return [tester()];
    controller.abort();
    return [tester({ ...START, x: 9.5 })];
  });
  assert.deepEqual(await clock.settle(runStep(WAIT, contextFor(site.runtime, { signal: controller.signal })), 2_000), { status: "stopped" });
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("three waits in which the player never moved end the order by the loop rule", async () => {
  const records: StepRecord[] = [];
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const site = watching(() => [tester()]);
    const result = await clock.settle(runStep(WAIT, contextFor(site.runtime)), 31_000);
    await flush();
    assert.equal(result.status, "done");
    records.push({ step: describeStep(WAIT), outcome: "done", detail: result.status === "done" ? result.detail : "" });
  }
  const verdictAfter = (sends: number) => loopVerdict({ steps: records.slice(0, sends), carried: records.slice(0, sends).map(() => "cobblestone:41"), failing: { skill: "", count: 0 } }, records[sends - 1]!, "wait", { maxSameStepInARow: 3, maxSkillFailuresInARow: 6, maxFruitlessExplores: 4 })?.text ?? null;
  assert.equal(verdictAfter(2), null);
  assert.equal(verdictAfter(3), "wait up to 30 s for Tester to move changed nothing 3 times in a row: waited 30 s: Tester did not move (at 6 69 -14)");
});

// A wait for an owner this bot asked for items (plan 2026-12-29-ask-on-order Task 2).

const SLIME = [{ item: "slime_ball", count: 32 }];
const LENDS = `"Bo" lends you 32 slime_ball from their chests, not taken yet: get_items takes them`;

/** Ayla's side of a chest board with Bo and Cy, on the clock installed; `ask` posts her ask of an owner, read by it. */
function asking(runtime: FakeRuntime) {
  const board = new ChestBoard({ requestAnswerMinutes: 2 });
  for (const name of ["Ayla", "Bo", "Cy"]) board.join(name);
  const chests = new ChestAsks({ self: "Ayla", board, runtime, grantMinutes: 10, now: monotonicNow, isOnline: () => true, score: async () => {}, log: () => {} });
  const ask = (owner: string, secondsAgo = 0, player = false) => {
    board.post({ owner, asker: "Ayla", ...(player && { player: true as const }), items: SLIME, say: "Slime?", postedAt: monotonicNow() - secondsAgo * 1_000, dimension: "overworld" });
    chests.heard(board.ask(owner, "Ayla"));
  };
  /** A yes of `owner`; `rows`: its grant is written too, ending past any loan's end, so it is that loan's. */
  const yes = (owner: string, rows: boolean) => {
    board.answer(owner, "Ayla", { lend: "yes", places: [{ x: 1, y: 64, z: 0, blockName: "chest", items: SLIME }] }, monotonicNow());
    if (rows) runtime.chestGrantRows = [["slime_ball", 32, "2999-01-01T00:00:00.000Z"]];
  };
  const no = (owner: string) => board.answer(owner, "Ayla", { lend: "no" }, monotonicNow());
  const context = (extra: Partial<SkillContext> = {}) => contextFor(runtime, { self: "Ayla", awaitedAsk: (owner) => chests.awaited(owner), ...extra });
  return { board, ask, yes, no, context };
}

/** `username` as it stands at status read `read`: a block farther on each one, so a wait for its move would end at once. */
const walking = (username: string, read: number): NearbyPlayer => ({ username, position: { ...START, x: START.x + read } });

/**
 * One wait of `seconds` for `owner`, asked as `arrange` says before it starts, whose n-th status read runs `at(n)` and
 * shows `players(n)` (the owner walking). Returns the wait's detail; fails on anything but a done wait that may be sent again.
 */
async function askedWait(o: {
  readonly owner?: string; readonly seconds?: number; readonly arrange: (h: ReturnType<typeof asking>) => void;
  readonly at?: (read: number, h: ReturnType<typeof asking>) => void; readonly players?: (read: number) => readonly NearbyPlayer[];
}): Promise<string> {
  const { owner = "Bo", seconds = 30, players = (read: number) => [walking(owner, read)] } = o;
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const site = watching((read) => {
    o.at?.(read, h);
    return players(read);
  });
  const h = asking(site.runtime);
  o.arrange(h);
  const result = await clock.settle(runStep({ skill: "wait", seconds, for: owner.toLowerCase() }, h.context()), (seconds + 1) * 1_000);
  assert.equal(clock.pendingGlobalTimers(), 0);
  assert.deepEqual(site.runtime.submitted, [], "it stands still: no action is sent");
  assert.ok(result.status === "done" && result.sendAgain === true, JSON.stringify(result));
  return result.detail;
}

const askBo = (h: ReturnType<typeof asking>) => h.ask("Bo");

test("a wait for an owner I asked ends with their answer, not with their walk: a yes, or a no", async () => {
  assert.equal(await askedWait({ arrange: askBo, at: (read, h) => { if (read === 9) h.yes("Bo", true); } }), `waited 9 s: ${LENDS}`);
  assert.equal(await askedWait({ arrange: askBo, at: (read, h) => { if (read === 3) h.no("Bo"); } }), `waited 3 s: "Bo" refused to lend you 32 slime_ball`);
});

test("a yes whose grant is not written yet is waited on until it stands, or said as not recorded at the end", async () => {
  const written = await askedWait({ arrange: askBo, at: (read, h) => {
    if (read === 9) h.yes("Bo", false);
    if (read === 11) h.yes("Bo", true);
  } });
  assert.equal(written, `waited 11 s: ${LENDS}`);
  const never = await askedWait({ arrange: askBo, at: (read, h) => { if (read === 9) h.yes("Bo", false); } });
  assert.equal(never, `waited 30 s: "Bo" said yes to 32 slime_ball: not recorded yet, you cannot take it`);
});

test("an owner who never answers: not answered yet at the wait's end, no answer once the ask's time is up", async () => {
  assert.equal(await askedWait({ seconds: 60, arrange: askBo }), `waited 60 s: "Bo" has not answered yet`);
  assert.equal(await askedWait({ arrange: (h) => h.ask("Bo", 100) }), `waited 20 s: "Bo" did not answer your ask for 32 slime_ball`);
});

test("a yes taken back before its grant stood says so", async () => {
  const detail = await askedWait({ arrange: askBo, at: (read, h) => {
    if (read === 2) h.yes("Bo", false);
    if (read === 4) h.board.stop("Bo", "Ayla");
  } });
  assert.equal(detail, `waited 4 s: "Bo" took back their yes: nothing is lent`);
});

test("an asked owner that leaves ends the wait: a bot of the board ends the ask, a player's ask is only unanswered", async () => {
  const bot = await askedWait({ arrange: askBo, at: (read, h) => { if (read === 5) h.board.leave("Bo"); }, players: (read) => (read < 5 ? [walking("Bo", read)] : []) });
  assert.equal(bot, `waited 5 s: "Bo" left the game: your ask for 32 slime_ball is over`);
  const player = await askedWait({ owner: "Steve", arrange: (h) => h.ask("Steve", 0, true), players: (read) => (read < 5 ? [walking("Steve", read)] : []) });
  assert.equal(player, `waited 5 s: "Steve" left the game and has not answered yet`);
  // One that said yes before it left was not silent, though its grant never stood.
  const saidYes = await askedWait({ owner: "Steve", arrange: (h) => h.ask("Steve", 0, true), at: (read, h) => { if (read === 3) h.yes("Steve", false); }, players: (read) => (read < 3 ? [walking("Steve", read)] : []) });
  assert.equal(saidYes, `waited 3 s: "Steve" left the game; "Steve" said yes to 32 slime_ball: not recorded yet, you cannot take it`);
});

test("an owner too far to be seen is waited for while my ask to them is open: an ask needs no walk", async () => {
  const detail = await askedWait({ arrange: askBo, at: (read, h) => { if (read === 3) h.yes("Bo", true); }, players: () => [{ username: "Bo", position: null }] });
  assert.equal(detail, `waited 3 s: ${LENDS}`);
});

test("two asks to two owners: a wait ends with its own owner's answer, and a wait for an answered one is for their move again", async () => {
  const detail = await askedWait({ arrange: (h) => { h.ask("Bo"); h.ask("Cy"); }, at: (read, h) => {
    if (read === 2) h.no("Cy");
    if (read === 5) h.yes("Bo", true);
  } });
  assert.equal(detail, `waited 5 s: ${LENDS}`);
  const answered = await askedWait({ owner: "Cy", arrange: (h) => { h.ask("Cy"); h.no("Cy"); } });
  assert.equal(answered, "waited 1 s: Cy moved 1.0 blocks (now at 7 69 -14)");
});

test("a stop ends a wait for an ask at once, and an owner not in the game at its start fails it as any wait", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const controller = new AbortController();
  const site = watching((read) => [walking("Bo", read)]);
  const h = asking(site.runtime);
  h.ask("Bo");
  const waiting = runStep({ skill: "wait", seconds: 30, for: "Bo" }, h.context({ signal: controller.signal }));
  await clock.advance(2_000);
  controller.abort();
  assert.deepEqual(await clock.settle(waiting, 0), { status: "stopped" });
  await clock.advance(60_000);
  assert.equal(site.polls(), 2);
  assert.equal(clock.pendingGlobalTimers(), 0);
  const away = asking(watching(() => []).runtime);
  away.ask("Bo");
  const failed = await clock.settle(runStep({ skill: "wait", seconds: 30, for: "Bo" }, away.context()), 0);
  assert.match(failed.status === "failed" ? failed.detail : JSON.stringify(failed), /^cannot see Bo: Bo is not in the world now/u);
});
