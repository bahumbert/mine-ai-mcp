// Tests of the words kept about a player who would live on a village's land, and of the village note that holds them.
import assert from "node:assert/strict";
import test from "node:test";
import { villageMemorySchema, villageNoteOf, type VillageNote } from "./memory-note.ts";
import { liveWords, mergeWords, wordOf, type PlayerWord } from "./player-words.ts";

const NOON = Date.parse("2026-12-29T12:00:00Z");
const NO_MS = 60 * 60_000;
const YES_MS = 1440 * 60_000;

/** A word of `name`, said `agoMs` before noon. */
function word(name: string, answer: PlayerWord["answer"], agoMs = 0, built?: true): PlayerWord {
  return { name, answer, at: new Date(NOON - agoMs).toISOString(), ...(built && { built }) };
}

test("mergeWords: per name in any case, a built yes beats all, the village's yes or no beats a silence or a decline, else the newer", () => {
  const cases: ReadonlyArray<readonly [string, PlayerWord, PlayerWord, PlayerWord["answer"]]> = [
    ["a built yes beats a newer no", word("Tester", "yes", 5000, true), word("tester", "no"), "yes"],
    ["a yes beats a newer unanswered", word("Tester", "yes", 5000), word("Tester", "unanswered"), "yes"],
    ["a no beats a newer declined", word("Tester", "no", 5000), word("Tester", "declined"), "no"],
    ["a newer no beats an older unbuilt yes", word("Tester", "yes", 5000), word("TESTER", "no"), "no"],
    ["of a silence and a decline, the newer", word("Tester", "unanswered", 5000), word("Tester", "declined"), "declined"],
  ];
  for (const [name, older, newer, answer] of cases) {
    for (const [mine, told] of [[older, newer], [newer, older]] as const) {
      assert.deepEqual(mergeWords([mine], [told]).map((kept) => kept.answer), [answer], name);
    }
  }
});

test("mergeWords: a name only one side knows is kept, in mine's order then the new ones", () => {
  assert.deepEqual(mergeWords([word("Tester", "yes")], [word("Nyx", "no"), word("tester", "yes")]).map((kept) => kept.name), ["Tester", "Nyx"]);
});

test("liveWords: a no, a decline and a silence last noMs, an unbuilt yes yesMs, a built yes for good", () => {
  const kept = (words: readonly PlayerWord[]) => liveWords(words, NOON, { noMs: NO_MS, yesMs: YES_MS }).map((one) => one.name);
  for (const answer of ["no", "declined", "unanswered"] as const) {
    assert.deepEqual(kept([word("In", answer, NO_MS), word("Out", answer, NO_MS + 1)]), ["In"], answer);
  }
  assert.deepEqual(kept([word("In", "yes", YES_MS), word("Out", "yes", YES_MS + 1), word("Built", "yes", 9 * YES_MS, true)]), ["In", "Built"]);
});

test("wordOf: the word of a name in any case, none for a name with none", () => {
  const words = [word("Tester", "yes")];
  assert.equal(wordOf(words, "tester"), words[0]);
  assert.equal(wordOf(words, "Nyx"), undefined);
});

/** A note as a restart reads it: written as JSON, checked by the schema, given back by `villageNoteOf`. */
function restarted(note: VillageNote): VillageNote {
  return villageNoteOf(villageMemorySchema.parse(JSON.parse(JSON.stringify({ kind: "village", ...note }))));
}

test("the village note keeps the players' words, the players seen and the agents known across a restart", () => {
  const note: VillageNote = { pending: null, refusedBy: null, players: [word("Tester", "yes", 0, true), word("Nyx", "declined")], seenPlayers: ["Tester"], knownAgents: ["Bo"] };
  assert.deepEqual(restarted(note), note);
});

test("a village note without the players' fields is given back without them", () => {
  assert.deepEqual(restarted({ pending: null, refusedBy: null }), { pending: null, refusedBy: null });
});
