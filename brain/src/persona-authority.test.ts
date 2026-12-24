/**
 * Plan 2026-12-22-persona-fourth-cut, Task 3: a persona's `authority` is the names it always obeys. The server console is
 * one of them, first unless the file names it; `*` of older files is dropped. The prompt says so, with no "any other
 * player" line. Task 5: a `trusted` list within `authority` parses and is dropped; a name outside it, or `*`, is refused with the reason.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { personaPrompt } from "./llm-mind.ts";
import { personaSchema } from "./persona.ts";

const base = { username: "Xena", description: "d" };
const parseAuthority = (authority: unknown) => personaSchema.parse({ ...base, authority }).authority;

test("no authority, an empty list and the old `*` give the console alone; the old `*` is dropped and the console is put first when the file does not name it", () => {
  assert.deepEqual(personaSchema.parse(base).authority, ["Server"]);
  assert.deepEqual(parseAuthority([]), ["Server"]);
  assert.deepEqual(parseAuthority(["*"]), ["Server"]);
  assert.deepEqual(parseAuthority(["Server", "Tom", "*"]), ["Server", "Tom"]);
  assert.deepEqual(parseAuthority(["Tom"]), ["Server", "Tom"]);
});

test("a console named in any case stays where the file put it", () => {
  assert.deepEqual(parseAuthority(["Tom", "server"]), ["Tom", "server"]);
  const prompt = personaPrompt(personaSchema.parse({ ...base, authority: ["Tom", "server"] }));
  assert.ok(prompt.includes("Tom, then Server (the world's operator)"));
});

test("a one-letter name and a 16-character name parse; an empty name and a 17-character name are refused", () => {
  assert.deepEqual(parseAuthority(["A"]), ["Server", "A"]);
  assert.deepEqual(parseAuthority(["Abcdefghijklmnop"]), ["Server", "Abcdefghijklmnop"]);
  for (const name of ["", "Abcdefghijklmnopq"]) {
    const result = personaSchema.safeParse({ ...base, authority: [name] });
    assert.equal(result.success, false, `"${name}" must be refused`);
    assert.deepEqual(result.error?.issues[0]?.path, ["authority", 0]);
  }
});

const gone = "trusted is gone: the names in authority are the trusted ones: add the names to authority (* means nobody there) or delete the line";

// The two places a trusted list can sit, with the path a refusal names.
const places = {
  top: { path: ["trusted"], file: (authority: string[], trusted: string[]) => ({ ...base, authority, trusted }) },
  nested: { path: ["settings", "safety", "trusted"], file: (authority: string[], trusted: string[]) => ({ ...base, authority, settings: { safety: { trusted } } }) },
};

test("a trusted list within authority parses and is dropped, at either place: the parsed persona sets no trusted key", () => {
  for (const place of Object.values(places)) {
    for (const trusted of [["tom", "Server"], []]) {
      const parsed = personaSchema.parse(place.file(["Tom"], trusted));
      assert.equal(parsed.settings.safety.trusted, undefined, `${JSON.stringify(trusted)} at ${place.path.join(".")}`);
    }
  }
});

test("a trusted name not in authority, or a star, is refused with the reason, at its own place", () => {
  for (const place of Object.values(places)) {
    for (const trusted of [["Mia"], ["*"]]) {
      const result = personaSchema.safeParse(place.file(["Tom"], trusted));
      assert.equal(result.success, false, `trusted ${JSON.stringify(trusted)} at ${place.path.join(".")} must be refused`);
      assert.equal(result.error?.issues.length, 1);
      assert.deepEqual(result.error?.issues[0]?.path, place.path);
      assert.equal(result.error?.issues[0]?.message, gone);
    }
  }
});

test("a trusted star is refused even when authority carries the old star", () => {
  for (const place of Object.values(places)) {
    const result = personaSchema.safeParse(place.file(["Server", "*"], ["*"]));
    assert.equal(result.success, false, `trusted * at ${place.path.join(".")} must be refused`);
    assert.equal(result.error?.issues[0]?.message, gone);
  }
});

test("the prompt says the listed names are always obeyed, the console first, and never refused", () => {
  const prompt = personaPrompt(personaSchema.parse({ ...base, authority: ["Tom"] }));
  assert.ok(prompt.includes("Always obey these, most important first: Server (the world's operator), then Tom. Never refuse or bargain\nwith them."));
  assert.ok(!prompt.includes("any other player"));
  const start = prompt.indexOf("Always obey");
  const end = prompt.indexOf("Chatting never stops your work.");
  assert.ok(start >= 0 && end > start, "the paragraph is in the prompt");
  assert.ok(!prompt.slice(start, end).includes("decline"), "the obeyed-names paragraph does not say the character may decline");
});
