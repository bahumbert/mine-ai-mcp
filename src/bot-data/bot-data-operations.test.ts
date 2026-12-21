import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { captureStderr } from "../test-support/stderr.js";
import { defineBotDataOperation } from "./bot-data-operations.js";
import { SqlBotData } from "./sql-bot-data.js";
import { defineSqlQuery, querySqlQuery } from "./sql-query.js";

/** A temporary store, closed when the test finishes, with one probe table the operations below write. */
function probeStore(t: TestContext): SqlBotData {
  const data = SqlBotData.create({ storage: { kind: "temporary" }, identity: { worldId: "operations-probe", scope: { kind: "shared" } } });
  t.after(() => data.close());
  data.transaction((database) => database.exec("CREATE TABLE probe_notes (text TEXT NOT NULL) STRICT"));
  return data;
}

const insertNote = defineBotDataOperation("test-insert-probe-note", (database, args: { text: string }) =>
  Number(database.prepare("INSERT INTO probe_notes (text) VALUES (?)").run(args.text).changes),
);

const insertOrFail = defineBotDataOperation("test-insert-or-fail", (database, args: { text: string; fail: boolean }) => {
  database.prepare("INSERT INTO probe_notes (text) VALUES (?)").run(args.text);
  if (args.fail) throw new Error("boom");
  return 1;
});

const cloneProbe = defineBotDataOperation("test-clone-probe", (_database, _args: { f: () => number }) => 0);

class Marked {
  readonly at = { x: 1 };
  describe(): string {
    return "marked";
  }
}

const markedResult = defineBotDataOperation("test-marked-result", () => new Marked());

const insertRead = defineBotDataOperation(
  "test-insert-in-read",
  (database, args: { text: string }) => database.prepare("INSERT INTO probe_notes (text) VALUES (?)").run(args.text).changes,
  { kind: "read" },
);

test("run resolves with the operation's result after its commit", async (t) => {
  const data = probeStore(t);
  assert.equal(await data.run(insertNote, { text: "a" }), 1);
  assert.deepEqual(data.read("SELECT text FROM probe_notes"), [{ text: "a" }]);
});

test("post keeps call order with a later query", async (t) => {
  const data = probeStore(t);
  data.post(insertNote, { text: "b" });
  assert.deepEqual(await data.query("SELECT count(*) AS n FROM probe_notes"), [{ n: 1 }]);
});

test("a failed post writes one stderr line per operation and message", async (t) => {
  const lines = captureStderr(t);
  const data = probeStore(t);
  data.post(insertOrFail, { text: "a", fail: true });
  data.post(insertOrFail, { text: "a", fail: true });
  await data.query("SELECT 1");
  assert.deepEqual(lines, ["[minecraft-bot-data] test-insert-or-fail failed: boom\n"]);

  data.post(insertOrFail, { text: "b", fail: false });
  await data.query("SELECT 1");
  data.post(insertOrFail, { text: "c", fail: true });
  await data.query("SELECT 1");
  assert.equal(lines.length, 2, "a success clears the message, so the same failure is written again");
});

test("a post whose args cannot be cloned writes its line and does not throw", async (t) => {
  const lines = captureStderr(t);
  const data = probeStore(t);
  assert.doesNotThrow(() => data.post(cloneProbe, { f: () => 1 }));
  await data.query("SELECT 1");
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? "", /^\[minecraft-bot-data\] test-clone-probe failed: .*DataCloneError/);
  await assert.rejects(data.run(cloneProbe, { f: () => 1 }), { name: "DataCloneError" });
});

test("a result is a clone: the caller gets plain data, without the class's methods", async (t) => {
  const data = probeStore(t);
  const result = await data.run(markedResult, undefined);
  assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.equal("describe" in result, false);
  assert.deepEqual(result, { at: { x: 1 } });
});

test("run rejects with the operation's error and rolls back", async (t) => {
  const data = probeStore(t);
  await assert.rejects(data.run(insertOrFail, { text: "c", fail: true }), /boom/);
  assert.deepEqual(data.read("SELECT COUNT(*) AS n FROM probe_notes"), [{ n: 0 }]);
});

test("an operation defined twice throws", () => {
  defineBotDataOperation("test-defined-twice", () => 0);
  assert.throws(
    () => defineBotDataOperation("test-defined-twice", () => 0),
    (error) => error instanceof TypeError && error.message === "bot-data operation test-defined-twice is defined twice",
  );
});

test("a read operation cannot write", async (t) => {
  const data = probeStore(t);
  await assert.rejects(data.run(insertRead, { text: "x" }), /readonly|read-only|query_only|read.?only/i);
  assert.deepEqual(data.read("SELECT COUNT(*) AS n FROM probe_notes"), [{ n: 0 }]);
});

test("querySqlQuery parses each row of a bound recipe", async (t) => {
  const data = probeStore(t);
  await data.run(insertNote, { text: "a" });
  const countOf = defineSqlQuery({
    id: "test-count-probe",
    produces: "rows of probe_notes with the given text",
    sql: "SELECT COUNT(*) AS n FROM probe_notes WHERE text = ?",
    parameterNames: ["text"] as const,
    parseRow: (row) => ({ count: Number(row.n) }),
  });
  assert.deepEqual(await querySqlQuery(data, countOf.bind({ text: "a" })), [{ count: 1 }]);
});
