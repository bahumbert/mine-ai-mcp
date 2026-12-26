// The word tables of the persona settings (spec 2026-12-23-temperament-words sections 1 and 5): every word has its number and its phrase, and a file's word or number parses to the number (plan 2026-12-23-temperament-words Task 2).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { WORD_SETTINGS, type WordSetting } from "./persona-words.ts";
import { personaSchema } from "./persona.ts";
import { bigPersona } from "./prompt-fixtures.ts";

const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };

/** The parsed temperament of a file that writes `temperament` at the top level. */
function temperamentOf(temperament: Record<string, unknown>) {
  return personaSchema.parse({ ...base, temperament }).settings.relations.temperament;
}

/** The refusal of a file's temperament: its issues. */
function refusalOf(temperament: Record<string, unknown>) {
  const parsed = personaSchema.safeParse({ ...base, temperament });
  assert.equal(parsed.success, false, `${JSON.stringify(temperament)} is refused`);
  return parsed.error!.issues.map((issue) => ({ path: issue.path, message: issue.message }));
}

const settingNames = Object.keys(WORD_SETTINGS) as Array<keyof typeof WORD_SETTINGS>;

test("every word table names its default, and every other word has a number and a phrase", () => {
  const phrases = new Map<string, string>();
  for (const name of settingNames) {
    const setting: WordSetting = WORD_SETTINGS[name];
    const words = Object.entries(setting.words);
    assert.ok(setting.words[setting.byDefault], `${name}: the default ${setting.byDefault} is one of its words`);
    assert.equal(setting.words[setting.byDefault]!.phrase, null, `${name}: the default word prints no phrase`);
    const numbers = new Set<number>();
    for (const [word, entry] of words) {
      assert.ok(Number.isFinite(entry.number), `${name}.${word}: its number is finite`);
      assert.ok(entry.number >= setting.min && entry.number <= setting.max, `${name}.${word}: ${entry.number} is inside ${setting.min}..${setting.max}`);
      if (setting.whole) assert.ok(Number.isInteger(entry.number), `${name}.${word}: ${entry.number} is a whole number`);
      assert.ok(!numbers.has(entry.number), `${name}.${word}: ${entry.number} is no other word's number`);
      numbers.add(entry.number);
      if (entry.phrase === null) continue;
      assert.ok(entry.phrase.trim().length > 0, `${name}.${word}: the phrase is not empty`);
      assert.ok(!entry.phrase.includes(","), `${name}.${word}: the phrase has no comma`);
      assert.ok(!phrases.has(entry.phrase), `${name}.${word}: the phrase "${entry.phrase}" is no other word's phrase`);
      phrases.set(entry.phrase, `${name}.${word}`);
    }
  }
});

test("absent settings give the defaults, as numbers", () => {
  assert.deepEqual(temperamentOf({}), { defaultOpinion: 0, sensitivity: 1, forgiveness: 5, gratitude: 5, trustfulness: 1 });
});

test("every word of the four speed and scale settings parses to its number", () => {
  for (const name of ["trustfulness", "sensitivity", "forgiveness", "gratitude", "defaultOpinion"] as const) {
    for (const [word, entry] of Object.entries(WORD_SETTINGS[name].words)) {
      const parsed = temperamentOf({ [name]: word });
      assert.equal(parsed[name], entry.number, `temperament.${name}: "${word}" is ${entry.number}`);
    }
  }
});

test("numbers parse unchanged inside their bounds", () => {
  assert.deepEqual(
    { sensitivity: temperamentOf({ sensitivity: 0.2 }).sensitivity, other: temperamentOf({ sensitivity: 1.2 }).sensitivity, top: temperamentOf({ sensitivity: 3 }).sensitivity },
    { sensitivity: 0.2, other: 1.2, top: 3 },
  );
  assert.equal(temperamentOf({ forgiveness: 0 }).forgiveness, 0);
  assert.equal(temperamentOf({ forgiveness: 4 }).forgiveness, 4);
  assert.equal(temperamentOf({ forgiveness: 50 }).forgiveness, 50);
  assert.equal(temperamentOf({ gratitude: 0 }).gratitude, 0);
  assert.equal(temperamentOf({ gratitude: 7 }).gratitude, 7);
  assert.equal(temperamentOf({ gratitude: 50 }).gratitude, 50);
  assert.equal(temperamentOf({ trustfulness: 0.2 }).trustfulness, 0.2);
  assert.equal(temperamentOf({ defaultOpinion: -100 }).defaultOpinion, -100);
  assert.equal(temperamentOf({ defaultOpinion: 100 }).defaultOpinion, 100);
  assert.equal(temperamentOf({ trustfulness: 3 }).trustfulness, 3);
});

test("a number in forgiveness with no gratitude sets both speeds; a written gratitude wins; a word sets its own side", () => {
  const pairs: Array<[Record<string, unknown>, number, number]> = [
    [{ forgiveness: 2 }, 2, 2],
    [{ forgiveness: 0 }, 0, 0],
    [{ forgiveness: "unforgiving" }, 2, 5],
    [{ gratitude: "devoted" }, 5, 2],
    [{ gratitude: 3 }, 5, 3],
    [{ forgiveness: 2, gratitude: "appreciative" }, 2, 5],
    [{ forgiveness: 8, gratitude: 3 }, 8, 3],
  ];
  for (const [written, forgiveness, gratitude] of pairs) {
    const parsed = temperamentOf(written);
    assert.deepEqual([parsed.forgiveness, parsed.gratitude], [forgiveness, gratitude], `${JSON.stringify(written)} gives forgiveness ${forgiveness}, gratitude ${gratitude}`);
  }
});

test("a number pair and its words give the same temperament", () => {
  assert.deepEqual(temperamentOf({ sensitivity: 0.7, forgiveness: 2 }), temperamentOf({ sensitivity: "calm", forgiveness: "unforgiving", gratitude: "devoted" }));
  assert.deepEqual(temperamentOf({ sensitivity: 1.4, forgiveness: 8 }), temperamentOf({ sensitivity: "sensitive", forgiveness: "forgiving", gratitude: "forgetful" }));
});

const REFUSALS = {
  sensitivity: "temperament.sensitivity takes one of stoic, calm, even, sensitive, intense or a number from 0.2 to 3",
  forgiveness: "temperament.forgiveness takes one of unforgiving, resentful, tolerant, forgiving, carefree or a number from 0 to 50",
  gratitude: "temperament.gratitude takes one of ungrateful, forgetful, appreciative, grateful, devoted or a number from 0 to 50",
  trustfulness: "temperament.trustfulness takes one of suspicious, wary, measured, trusting, naive or a number from 0.2 to 3",
  defaultOpinion: "temperament.defaultOpinion takes one of enemy, dislike, neutral, like, friend or a whole number from -100 to 100",
} as const;

test("a word or number outside its setting is refused at its key with the words and the range", () => {
  for (const [key, value] of [["sensitivity", "Calm"], ["sensitivity", 4], ["sensitivity", 0.1], ["forgiveness", 51], ["forgiveness", -1], ["forgiveness", "slow"], ["forgiveness", "devoted"], ["gratitude", "resentful"], ["gratitude", 51], ["gratitude", -1], ["trustfulness", "open"], ["trustfulness", 0.1], ["trustfulness", 3.1], ["defaultOpinion", 101], ["defaultOpinion", 0.5]] as const) {
    assert.deepEqual(refusalOf({ [key]: value }), [{ path: ["temperament", key], message: REFUSALS[key] }], `${key}=${value}`);
  }
});

test("a word or a number out of range under the old key firstImpression is refused with one rename text; a whole number from -100 to 100 still loads", () => {
  const RENAME = "temperament.firstImpression is temperament.defaultOpinion now: rename it (it takes a word or a whole number from -100 to 100)";
  for (const value of ["friend", 101, -101, 0.5]) {
    assert.deepEqual(refusalOf({ firstImpression: value }), [{ path: ["temperament", "firstImpression"], message: RENAME }], `firstImpression=${value}`);
  }
  for (const value of [-100, 0, 100]) assert.equal(temperamentOf({ firstImpression: value }).defaultOpinion, value, `firstImpression=${value} loads`);
});

// check-reads: brain/README.md
test("brain/README.md names every word of every setting, defaults included, in backticks", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  for (const [name, setting] of Object.entries(WORD_SETTINGS)) {
    for (const word of Object.keys(setting.words)) assert.ok(readme.includes(`\`${word}\``), `${name}: \`${word}\` is named in brain/README.md`);
  }
});

test("the budget fixture's worst persona carries the longest phrase of each word setting, boldness included", () => {
  const longest = Object.values(WORD_SETTINGS).map((setting) =>
    Object.values(setting.words).map((word) => word.phrase).filter((phrase): phrase is string => phrase !== null).reduce((a, b) => (b.length > a.length ? b : a)),
  );
  assert.deepEqual(bigPersona().wordTraits, longest);
});
