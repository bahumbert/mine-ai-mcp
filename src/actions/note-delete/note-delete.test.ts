import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { holdBotDataRuns, temporaryBotData } from "../../test-support/bot-data.js";
import { ActionRunner } from "../../session/action-runner.js";
import { deleteNoteOp } from "../../bot-data/operations/notes.js";
import { createNoteSaveAction } from "../note-save/index.js";
import type { NoteSaveResult } from "../note-save/contract.js";
import { createNoteDeleteAction, parseNoteDeleteRequest } from "./index.js";

const request = { note: "I spent 3 min farming.", context: "activity time" };

/** The id of a note the save answered as saved; a cut save has no id to give. */
function savedId(result: NoteSaveResult): number {
  assert.ok(result.status === "succeeded");
  return result.note.noteId;
}

test("a bot deletes its own notes by id, never another bot's; missing ids are reported", async () => {
  using data = temporaryBotData({ botId: "Ayla" });
  const ayla = createNoteSaveAction(createFakeBot({ username: "Ayla", position: { x: 0, y: 64, z: 0 } }).bot, data);
  const vex = createNoteSaveAction(createFakeBot({ username: "Vex", position: { x: 0, y: 64, z: 0 } }).bot, data);
  const first = savedId(await ayla.execute(request, {}));
  const second = savedId(await ayla.execute(request, {}));
  const others = savedId(await vex.execute(request, {}));
  const remove = createNoteDeleteAction(data, "Ayla");
  assert.equal(remove.annotations?.destructiveHint, true);
  const result = await remove.execute(remove.parse({ note_ids: [first, others, 999, first] }), {});
  assert.deepEqual(result, { status: "succeeded", deleted: [first], notDeleted: [others, 999] });
  remove.resultSchema.parse(result);
  assert.deepEqual(data.read("SELECT note_id FROM notes ORDER BY note_id").map((row) => row.note_id), [second, others]);
});

// The reflex that takes the body while the delete is held starts within 5 server ticks; the cut delete then answers at once.
for (const [rate, ending] of [[20, "return"], [20, "resume"], [10, "return"], [10, "resume"]] as const) {
  test(`a note_delete cut by a reflex claim at 0.1 s while its delete is held for 3 s starts within 5 server ticks, answers at once that the notes may have been deleted, and sent again lists them as not deleted (${ending}, ${rate} tps)`, async () => {
    using data = temporaryBotData({ botId: "Ayla" });
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const { bot, server } = createFakeBot({ clock, username: "Ayla", position: { x: 0, y: 64, z: 0 }, server: { ticksPerSecond: rate } });
    const id = savedId(await createNoteSaveAction(bot, data).execute(request, {}));
    const hold = holdBotDataRuns(data, deleteNoteOp);
    const remove = createNoteDeleteAction(data, "Ayla");
    const runner = new ActionRunner({ clock });
    const pending = runner.run(remove, remove.parse({ note_ids: [id] }));
    await clock.advance(100);
    assert.equal(hold.calls, 1, "the delete is held before the claim");
    const claimedAt = server.gameTime;
    const started = { at: null as number | null };
    const claim = runner.claim("hunger_reflex", "food handoff", async () => {
      started.at = server.gameTime;
      return { value: "ate", continuation: ending === "return" ? { kind: "return" as const, reason: null } : { kind: "resume" as const } };
    });
    assert.equal(claim.kind, "claimed");
    await clock.advance(3_000);
    assert.ok(started.at !== null, "the reflex starts while the delete is still held");
    assert.ok(started.at - claimedAt <= 5, `the reflex starts ${started.at - claimedAt} server ticks after its claim, not within 5`);
    if (claim.kind === "claimed") assert.equal(await clock.settle(claim.outcome, 100), "ate");
    const run = await clock.settle(pending, 6_000);
    assert.equal(run.result.status, "cancelled", "the cut delete answers while the commit is still held");
    const cancelled = run.result;
    assert.deepEqual(cancelled, {
      status: "cancelled",
      deleted: [],
      notDeleted: [],
      error: "The notes may have been deleted: check before you delete them again.",
    });
    remove.resultSchema.parse(cancelled);
    const text = remove.formatResult(cancelled);
    assert.match(text, /may have been deleted/);
    assert.doesNotMatch(text, /Deleted 0/);
    hold.release();
    await hold.committed;
    assert.equal(hold.calls, 1, "a task is not run again after the reflex");
    assert.deepEqual(await remove.execute(remove.parse({ note_ids: [id] }), {}), { status: "succeeded", deleted: [], notDeleted: [id] });
    assert.equal(data.read("SELECT * FROM notes").length, 0);
    assert.equal(runner.status().busy, false);
  });
}

for (const exit of ["request cancel", "active cancel"] as const) {
  test(`a note_delete cut while its delete is held answers at once that the notes may have been deleted (${exit})`, async () => {
    using data = temporaryBotData({ botId: "Ayla" });
    const clock = createFakeClock({ mode: "mocked" });
    using _installed = clock.install();
    const { bot } = createFakeBot({ clock, username: "Ayla", position: { x: 0, y: 64, z: 0 } });
    const id = savedId(await createNoteSaveAction(bot, data).execute(request, {}));
    const hold = holdBotDataRuns(data, deleteNoteOp);
    const remove = createNoteDeleteAction(data, "Ayla");
    const runner = new ActionRunner({ clock });
    const pending = runner.run(remove, remove.parse({ note_ids: [id] }));
    await clock.advance(100);

    if (exit === "request cancel") runner.cancelRequest(runner.request()!.id, "model cancel");
    else runner.cancelActive("model cancel");
    const run = await clock.settle(pending, 1_000);

    assert.equal(run.result.status, "cancelled");
    assert.equal("error" in run.result ? run.result.error : null, "The notes may have been deleted: check before you delete them again.");
    hold.release();
    await hold.committed;
    assert.equal(data.read("SELECT * FROM notes").length, 0);
    assert.equal(runner.status().busy, false);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

test("note_delete takes 1 to 500 positive integer ids", () => {
  for (const note_ids of [[], [0], [1.5], ["1"], Array.from({ length: 501 }, (_, i) => i + 1)]) assert.throws(() => parseNoteDeleteRequest({ note_ids }));
  assert.deepEqual(parseNoteDeleteRequest({ note_ids: [3, 4] }), { note_ids: [3, 4] });
});
