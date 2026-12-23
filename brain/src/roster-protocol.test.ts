import assert from "node:assert/strict";
import test from "node:test";
import {
  parseRosterCommand,
  parseRosterEvent,
  ROSTER_EVENT_PREFIX,
  rosterCommandLine,
  rosterEventLine,
  type RosterCommand,
  type RosterEvent,
} from "./roster-protocol.ts";

test("each roster command round-trips through its line, with no newline", () => {
  const commands: RosterCommand[] = [
    { cmd: "add", seq: 1, id: "ayla", persona: "/bots/ayla.json", url: "http://127.0.0.1:25566/mcp" },
    { cmd: "remove", seq: 2, id: "ayla" },
  ];
  for (const command of commands) {
    const line = rosterCommandLine(command);
    assert.ok(!line.includes("\n"));
    assert.deepEqual(parseRosterCommand(line), command);
  }
});

test("each roster event round-trips through its prefixed line", () => {
  const events: RosterEvent[] = [
    { event: "added", seq: 1, id: "ayla" },
    { event: "removed", seq: 2, id: "ayla" },
    { event: "add-failed", seq: 3, id: "brea", error: "no persona file" },
    { event: "stopped", seq: 4, id: "brea", error: "run ended" },
  ];
  for (const event of events) {
    const line = rosterEventLine(event);
    assert.ok(line.startsWith(ROSTER_EVENT_PREFIX));
    assert.deepEqual(parseRosterEvent(line), event);
  }
});

test("a line that is not a roster event parses to null", () => {
  assert.equal(parseRosterEvent("models: x"), null);
  assert.equal(parseRosterEvent('models: {"event":"added","seq":1,"id":"a"}'), null, "the prefix is required");
  assert.equal(parseRosterEvent('{"event":"added","seq":1,"id":"a"}'), null, "a valid event without the prefix is not an event");
  assert.equal(parseRosterEvent("@roster {"), null, "broken JSON");
  assert.equal(parseRosterEvent('@roster {"event":"x","seq":1,"id":"a"}'), null, "a wrong event name");
});

test("a line that is not a roster command parses to null", () => {
  const rejected = [
    "{}",
    "models: x",
    '{"cmd":"add","seq":1,"id":"ayla"}', // an add without its persona and url
    '{"cmd":"remove","seq":0,"id":"ayla"}', // a sequence number is a positive integer
    '{"cmd":"remove","seq":-1,"id":"ayla"}',
    '{"cmd":"remove","seq":1.5,"id":"ayla"}',
    '{"cmd":"remove","seq":1,"id":""}', // an empty name is no name
  ];
  for (const line of rejected) assert.equal(parseRosterCommand(line), null, line);
});
