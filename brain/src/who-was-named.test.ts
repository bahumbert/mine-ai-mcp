import assert from "node:assert/strict";
import test from "node:test";
import { WhoWasNamed, namesOnlyOthers, spokenToOthers } from "./who-was-named.ts";
import type { PlayerMessage } from "./runtime-client.ts";

const line = (username: string, message: string) => ({ username, message }) as Parameters<WhoWasNamed["note"]>[0];

// What a line naming nobody follows is also held through `Agent` in agent/chat-routing.test.ts (the live 2026-10-11 case); these hold the window's edge and the live list.
test("a line naming nobody follows the speaker's last line naming another character for exactly 60 s, per speaker", () => {
  const who = new WhoWasNamed("Ayla", () => ["Vex"]);
  assert.equal(who.note(line("Tester", "Vex, mine some stone"), 1_000), undefined, "a line naming a character is the conversation itself");
  assert.deepEqual(who.note(line("Tester", "thanks, no rush"), 24_000), { name: "Vex", secondsAgo: 23 });
  assert.equal(who.note(line("Other", "thanks"), 24_000), undefined, "kept per speaker");
  assert.deepEqual(who.note(line("Tester", "thanks again"), 61_000), { name: "Vex", secondsAgo: 60 }, "exactly 60 s is still within the window");
  assert.equal(who.note(line("Tester", "and again"), 61_001), undefined, "past 60 s the line stands alone");
});

test("a name added to the live list of other agents is known on the next line", () => {
  const names = ["Vex"];
  const who = new WhoWasNamed("Ayla", () => names);
  names.push("Brea");
  who.note(line("Tester", "Brea, dig"), 1_000);
  assert.deepEqual(who.note(line("Tester", "thanks"), 2_000), { name: "Brea", secondsAgo: 1 });
});

// A line spoken to other characters does not supersede (plan 2026-12-20-ranching-r1-fixes, R1).
const chat = (username: string, message: string, addressed = false): PlayerMessage => ({ username, channel: "chat", message, addressed });

test("namesOnlyOthers: a public line naming only other characters is theirs", () => {
  assert.equal(namesOnlyOthers(chat("Steve", "Tom, go"), "Ayla", ["Tom"]), true);
  assert.equal(namesOnlyOthers(chat("Steve", "Ayla and Tom, go"), "Ayla", ["Tom"]), false, "it names own");
  assert.equal(namesOnlyOthers(chat("Steve", "go"), "Ayla", ["Tom"]), false, "it names nobody");
  assert.equal(namesOnlyOthers({ ...chat("Steve", "Tom, go"), channel: "whisper" }, "Ayla", ["Tom"]), false, "a whisper is never theirs alone");
  assert.equal(namesOnlyOthers(chat("Steve", "Tom, go", true), "Ayla", ["Tom"]), false, "addressed is never theirs alone");
  assert.equal(namesOnlyOthers(chat("Steve", "Tomato please"), "Ayla", ["Tom"]), false, "a name is a word, not a prefix");
  assert.equal(namesOnlyOthers(chat("Tom", "Tom here"), "Ayla", ["Tom"]), false, "a speaker's own name does not count");
});

test("spokenToOthers: a follow-up line after a line to another character belongs to that character", () => {
  const spokenTo = spokenToOthers("Ayla", () => ["Tom"]);
  assert.equal(spokenTo(chat("Steve", "Tom, go")), true);
  assert.equal(spokenTo(chat("Steve", "and fast")), true, "the speaker's last naming line named Tom, within 60 s");
});

test("spokenToOthers: a line naming nobody with no naming line to another character is not theirs", () => {
  const spokenTo = spokenToOthers("Ayla", () => ["Tom"]);
  assert.equal(spokenTo(chat("Steve", "Ayla, go")), false);
  assert.equal(spokenTo(chat("Steve", "and fast")), false, "its last naming line named Ayla");
  assert.equal(spokenToOthers("Ayla", () => ["Tom"])(chat("Steve", "and fast")), false, "alone, it is not theirs");
});

test("spokenToOthers: a naming line to another character is its follow-up for exactly 60 s", () => {
  const clock = { now: 1_000 };
  const spokenTo = spokenToOthers("Ayla", () => ["Tom"], () => clock.now);
  assert.equal(spokenTo(chat("Steve", "Tom, go")), true);
  clock.now += 60_000;
  assert.equal(spokenTo(chat("Steve", "and fast")), true, "exactly 60 s is still within the window");
  clock.now += 1;
  assert.equal(spokenTo(chat("Steve", "and again")), false);
});

test("lastNamedIsOther: the newest of the lines naming a character names another one and not this one, recording nothing", () => {
  const who = new WhoWasNamed("Ayla", () => ["Vex"]);
  const said = (...texts: string[]) => texts.map((text) => line("Steve", text));
  assert.equal(who.lastNamedIsOther(said("Vex, come here")), true);
  assert.equal(who.lastNamedIsOther(said("Vex, come here", "and quickly")), true, "a line naming nobody follows it");
  assert.equal(who.lastNamedIsOther(said("Vex, come here", "Ayla, you too")), false, "the newest naming a character names her");
  assert.equal(who.lastNamedIsOther(said("Ayla and Vex, come here")), false, "it names her too");
  assert.equal(who.lastNamedIsOther(said("stop")), false);
  assert.equal(who.lastNamedIsOther([line("Vex", "Vex, hello")]), false, "a speaker naming themselves names no other");
  assert.equal(who.peek(line("Steve", "thanks"), 1_000), undefined, "nothing was recorded");
});

test("peek returns what note would and records nothing", () => {
  const who = new WhoWasNamed("Ayla", () => ["Vex"]);
  who.note(line("Steve", "Vex, come here"), 1_000);
  assert.deepEqual(who.peek(line("Steve", "stop"), 4_000), { name: "Vex", secondsAgo: 3 });
  assert.equal(who.peek(line("Steve", "Ayla, stop"), 5_000), undefined, "a line naming her follows nothing");
  assert.deepEqual(who.peek(line("Steve", "stop"), 6_000), { name: "Vex", secondsAgo: 5 }, "peeking a line naming her did not replace Vex");
  assert.deepEqual(who.note(line("Steve", "thanks"), 7_000), { name: "Vex", secondsAgo: 6 }, "and peeking did not move the note");
});
