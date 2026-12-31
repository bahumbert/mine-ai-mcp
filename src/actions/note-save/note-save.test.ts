import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { holdBotDataRuns, persistentBotData, temporaryBotData } from "../../test-support/bot-data.js";
import { watch } from "../../test-support/pending.js";
import { settleWrites } from "../../test-support/stderr.js";
import { ActionRunner } from "../../session/action-runner.js";
import { saveNoteOp } from "../../bot-data/operations/notes.js";
import { createNoteReadAction, parseNoteReadRequest } from "../note-read/index.js";
import { createNoteSaveAction, parseNoteSaveRequest } from "./index.js";

function noteBot(username = "NoteBot", timePacketYet = true) {
  return createFakeBot({ username, position: { x: 12.5, y: 64, z: -3.25 }, server: { startAge: 24000, timePacketYet } });
}

/** A bot that has not had its first time packet: `bot.time.age` is null (`time.js`). */
function noteBotBeforeFirstTimePacket(username: string) {
  return noteBot(username, false);
}

const request = { note: "Bring a bucket", context: "Found lava while looking for iron." };

test("a note over 4,000 characters, or a context over 20,000, is refused with the words that say how to shorten it; exactly 4,000 and 20,000 are accepted", () => {
  assert.equal(parseNoteSaveRequest({ note: "n".repeat(4000), context: "c".repeat(20000) }).note.length, 4000);
  assert.throws(() => parseNoteSaveRequest({ note: "n".repeat(4001), context: "why" }), /note holds at most 4000 characters: save it as shorter notes/u);
  assert.throws(() => parseNoteSaveRequest({ note: "fact", context: "c".repeat(20001) }), /context holds at most 20000 characters: shorten it/u);
});

test("note contracts require meaningful text and a positive integer count", () => {
  assert.deepEqual(parseNoteSaveRequest({ note: "  A fact  ", context: "  Why  " }), {
    note: "A fact",
    context: "Why",
  });
  for (const input of [
    { note: " ", context: "why" },
    { note: "fact", context: " " },
    { note: "fact" },
    { ...request, x: 0 },
  ]) {
    assert.throws(() => parseNoteSaveRequest(input));
  }
  assert.deepEqual(parseNoteReadRequest({}), { n: 10 });
  assert.deepEqual(parseNoteReadRequest({ n: 200 }), { n: 200 });
  for (const n of [0, -1, 1.5, "2", Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseNoteReadRequest({ n }));
  }
});

test("notes persist across reopen, snapshot location and time, and read newest first without consumption", async (t) => {
  const storage = persistentBotData(t);
  {
    const first = await (async () => {
      using data = storage.open("notes-test");
      const { bot, clock } = noteBot();
      const save = createNoteSaveAction(bot, data);
      const read = createNoteReadAction(data, bot.username);
      assert.equal(save.annotations?.readOnlyHint, false);
      assert.equal(read.annotations?.readOnlyHint, true);
      assert.equal(read.execution.kind, "information");
      assert.deepEqual((await read.execute({ n: 10 }, {})).notes, []);

      const before = Date.now();
      const saved = await save.execute(save.parse(request), {});
      assert.ok(saved.status === "succeeded");
      assert.ok(Date.parse(saved.note.rememberedAt) >= before);
      assert.ok(Date.parse(saved.note.rememberedAt) <= Date.now());
      assert.deepEqual(saved.note, {
        noteId: 1,
        botId: "NoteBot",
        ...request,
        rememberedAt: saved.note.rememberedAt,
        dimension: "overworld",
        position: { x: 12.5, y: 64, z: -3.25 },
        worldAgeTicks: 24000,
      });
      save.resultSchema.parse(saved);
      assert.match(save.formatResult(saved), /Bring a bucket/);

      bot.entity.position.x = 100;
      bot.game.dimension = "the_nether";
      await clock.advance(2_000);
      // Identical text appends; it does not silently overwrite the original context/location.
      await save.execute(request, {});
      await createNoteSaveAction(noteBot("OtherBot").bot, data).execute(request, {});
      return saved.note;
    })();

    using reopened = storage.open("notes-test");
    const read = createNoteReadAction(reopened, "NoteBot");
    const latest = await read.execute({ n: 1 }, {});
    assert.equal(latest.notes.length, 1);
    assert.equal(latest.notes[0]?.noteId, 2);
    assert.equal(latest.notes[0]?.dimension, "the_nether");
    assert.equal(latest.notes[0]?.position.x, 100);
    assert.equal(latest.notes[0]?.worldAgeTicks, 24040);
    const all = await read.execute({ n: 10 }, {});
    assert.deepEqual(
      all.notes.map((note) => note.noteId),
      [2, 1],
    );
    assert.deepEqual(all.notes[1], first);
    assert.deepEqual(await read.execute({ n: 10 }, {}), all);
    read.resultSchema.parse(all);
    assert.match(read.formatResult(all), /Found lava/);
    assert.equal(reopened.read("SELECT * FROM notes").length, 3);
    assert.match(
      String(
        reopened.read(
          "SELECT description FROM data_dictionary WHERE table_name = 'notes' AND column_name = 'world_age_ticks'",
        )[0]?.description,
      ),
      /Not personal playtime/,
    );
  }
});

test("an unavailable world clock stays unknown and a cancelled save writes nothing", async () => {
  using data = temporaryBotData({ botId: "NoteBot" });
  const save = createNoteSaveAction(noteBotBeforeFirstTimePacket("NoteBot").bot, data);
  const saved = await save.execute(request, {});
  assert.ok(saved.status === "succeeded");
  assert.equal(saved.note.worldAgeTicks, null);
  await assert.rejects(save.execute(request, { signal: AbortSignal.abort() }));
  assert.equal(data.read("SELECT * FROM notes").length, 1);
});

test("note_save answers after its note committed", async () => {
  using data = temporaryBotData({ botId: "NoteBot" });
  const hold = holdBotDataRuns(data, saveNoteOp);
  const save = createNoteSaveAction(noteBot().bot, data);
  const pending = save.execute(request, {});
  const answered = watch(pending);
  await settleWrites();
  assert.equal(hold.calls, 1, "the note is written by the store's note-save operation");
  assert.equal(answered.over, false, "the answer waits for the commit");
  hold.release();
  const saved = await pending;
  assert.ok(saved.status === "succeeded");
  assert.equal(saved.note.note, request.note);
  assert.equal(saved.note.noteId, 1);
  assert.equal(data.read("SELECT * FROM notes").length, 1);
});

// The reflex that takes the body while the save is held starts within 5 server ticks; the cut save then answers at once.
for (const [rate, ending] of [[20, "return"], [20, "resume"], [10, "return"], [10, "resume"]] as const) {
  test(`a note_save cut by a reflex claim at 0.1 s while its commit is held for 3 s starts within 5 server ticks, answers at once that the note may have been saved, and sent again it ends (${ending}, ${rate} tps)`, async () => {
    using data = temporaryBotData({ botId: "NoteBot" });
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const { bot, server } = createFakeBot({ clock, username: "NoteBot", position: { x: 12.5, y: 64, z: -3.25 }, server: { ticksPerSecond: rate } });
    const save = createNoteSaveAction(bot, data);
    const runner = new ActionRunner({ clock });
    const hold = holdBotDataRuns(data, saveNoteOp);
    const pending = runner.run(save, save.parse(request));
    await clock.advance(100);
    assert.equal(hold.calls, 1, "the commit is held before the claim");
    const claimedAt = server.gameTime;
    const started = { at: null as number | null };
    const claim = runner.claim("hunger_reflex", "food handoff", async () => {
      started.at = server.gameTime;
      return { value: "ate", continuation: ending === "return" ? { kind: "return" as const, reason: null } : { kind: "resume" as const } };
    });
    assert.equal(claim.kind, "claimed");
    await clock.advance(3_000);
    assert.ok(started.at !== null, "the reflex starts while the commit is still held");
    assert.ok(started.at - claimedAt <= 5, `the reflex starts ${started.at - claimedAt} server ticks after its claim, not within 5`);
    if (claim.kind === "claimed") assert.equal(await clock.settle(claim.outcome, 100), "ate");
    const run = await clock.settle(pending, 6_000);
    assert.equal(run.result.status, "cancelled", "the cut save answers while the commit is still held");
    const cancelled = run.result;
    assert.deepEqual(cancelled, {
      status: "cancelled",
      note: null,
      error: "The note may have been saved: check before you save it again.",
    });
    save.resultSchema.parse(cancelled);
    const text = save.formatResult(cancelled);
    assert.match(text, /may have been saved/);
    assert.doesNotMatch(text, /\*\*Not saved/);
    hold.release();
    await hold.committed;
    assert.equal(hold.calls, 1, "a task is not run again after the reflex");
    assert.equal(data.read("SELECT * FROM notes").length, 1, "the held commit still lands, once");
    assert.equal((await save.execute(request, {})).status, "succeeded");
    assert.equal(data.read("SELECT * FROM notes").length, 2);
    assert.equal(runner.status().busy, false);
  });
}

for (const exit of ["request cancel", "active cancel"] as const) {
  test(`a note_save cut while its commit is held answers at once that the note may have been saved (${exit})`, async () => {
    using data = temporaryBotData({ botId: "NoteBot" });
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const save = createNoteSaveAction(createFakeBot({ clock, username: "NoteBot", position: { x: 12.5, y: 64, z: -3.25 } }).bot, data);
    const runner = new ActionRunner({ clock });
    const hold = holdBotDataRuns(data, saveNoteOp);
    const pending = runner.run(save, save.parse(request));
    await clock.advance(100);

    if (exit === "request cancel") runner.cancelRequest(runner.request()!.id, "model cancel");
    else runner.cancelActive("model cancel");
    const run = await clock.settle(pending, 1_000);

    assert.equal(run.result.status, "cancelled");
    assert.equal("error" in run.result ? run.result.error : null, "The note may have been saved: check before you save it again.");
    hold.release();
    await hold.committed;
    assert.equal(data.read("SELECT * FROM notes").length, 1);
    assert.equal(runner.status().busy, false);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}
