import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { skillUsage } from "./actions.ts";
import { STYLES } from "./building/styles.ts";
import { chatSystemPrompt, describePreferences, workSystemPrompt } from "./llm-mind.ts";
import { ENGINE_SETTINGS } from "./engine-settings.ts";
import { WORD_SETTINGS } from "./persona-words.ts";
import { BOLDNESS, loadPersona, personaSchema, personaSkills, preferencesSchema, type Persona } from "./persona.ts";

test("personaSkills leaves out farm only when it is not offered", () => {
  const persona = personaSchema.parse({ username: "Xena", stance: "companion", description: "d", voice: "v" });
  assert.ok(personaSkills(persona).includes("farm"));
  assert.deepEqual(personaSkills(persona, false), personaSkills(persona).filter((skill) => skill !== "farm"));
});

/** The characters are not shipped with the code (`personas/`): checked only where they are present. */
const PERSONAS = new URL("../../personas/", import.meta.url);
const PERSONAS_DIR = fileURLToPath(PERSONAS);
const noPersonas = { skip: existsSync(PERSONAS) ? false : "no personas/ in this checkout" };

test("sign line length defaults to 15", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  assert.equal(personaSchema.parse(base).settings.signLineChars, 15);
});

test("fruitless explores before an objective ends default to 4 and accept whole numbers from 1 to 50", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  assert.equal(personaSchema.parse(base).settings.maxFruitlessExplores, 4);
  for (const ok of [1, 50]) assert.equal(personaSchema.parse({ ...base, settings: { maxFruitlessExplores: ok } }).settings.maxFruitlessExplores, ok);
  for (const bad of [0, 51, 2.5]) assert.equal(personaSchema.safeParse({ ...base, settings: { maxFruitlessExplores: bad } }).success, false, String(bad));
});

test("a file may repeat the fixed food reserve and sets no other", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const parsed = personaSchema.safeParse({ ...base, foodReserve: 20 });
  assert.equal(parsed.success, true);
  assert.equal("foodReserve" in (parsed.data ?? {}), false, "the parsed persona carries no file food reserve");
  for (const foodReserve of [19, 21, 0, "20"]) {
    const refused = personaSchema.safeParse({ ...base, foodReserve });
    assert.equal(refused.success, false, `foodReserve ${String(foodReserve)} refused`);
    assert.deepEqual(refused.error?.issues.map((issue) => [issue.path.join("."), issue.message]), [
      ["foodReserve", "foodReserve is fixed at 20 for every character now: delete the line"],
    ]);
  }
});

test("the personas are valid and build in a shipped style", noPersonas, async () => {
  for (const name of ["ayla", "vex", "real-world/ayla", "real-world/vex"]) {
    const persona = await loadPersona(fileURLToPath(new URL(`${name}.json`, PERSONAS)));
    assert.equal(persona.username.toLowerCase(), name.split("/").at(-1));
    assert.ok(persona.style !== undefined && STYLES.has(persona.style), `${name} style ${persona.style}`);
  }
});

test("a persona with an impossible Minecraft username is rejected", () => {
  const result = personaSchema.safeParse({
    username: "no spaces allowed", stance: "companion", description: "d", voice: "v",
  });
  assert.equal(result.success, false);
});

test("legacy preference words normalize while invalid and duplicate activities are rejected", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const preferences = { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" };
  assert.deepEqual(personaSchema.parse({ ...base, preferences }).preferences, { loves: ["farming"], likes: ["building"], dislikes: ["mob_combat"], hates: ["mining"] });
  assert.equal(personaSchema.parse(base).preferences, undefined);
  assert.equal(personaSchema.safeParse({ ...base, preferences: { ...preferences, hates: "farming" } }).success, false, "the same activity twice");
  assert.equal(personaSchema.safeParse({ ...base, preferences: { loves: "farming", likes: "building", dislikes: "mob_combat" } }).success, false, "all four");
  assert.equal(personaSchema.safeParse({ ...base, preferences: { ...preferences, loves: "knitting" } }).success, false, "an activity of ours");
  assert.equal(personaSchema.safeParse({ ...base, preferences: { ...preferences, hates: "travelling" } }).success, false, "travelling is neutral");
  assert.deepEqual(personaSchema.parse({ ...base, preferences: { ...preferences, loves: "following" } }).preferences?.loves, ["following"]);
  assert.deepEqual(personaSchema.parse({ ...base, preferences: { ...preferences, loves: "ranching" } }).preferences?.loves, ["ranching"], "ranching is an activity any persona may love");
  assert.equal(personaSchema.safeParse({ ...base, aptitudes: { farmer: 0.5 } }).success, false, "aptitudes are gone");
  for (const slot of ["loves", "hates"] as const) {
    assert.deepEqual(personaSchema.parse({ ...base, preferences: { ...preferences, [slot]: "caring" } }).preferences?.[slot], ["caring"]);
  }
  for (const duplicate of [
    { loves: ["farming", "farming"], likes: [], dislikes: [], hates: [] },
    { loves: ["farming"], likes: ["farming"], dislikes: [], hates: [] },
  ]) {
    const result = preferencesSchema.safeParse(duplicate);
    assert.equal(result.success, false);
    if (!result.success) assert.ok(result.error.issues.some((issue) => issue.message === "an activity stands in one feeling only: farming"));
  }
});

test("sheltering cannot be a preference", () => {
  const result = preferencesSchema.safeParse({ loves: "sheltering", likes: "building", dislikes: "farming", hates: "mining" });
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.error.issues[0]?.message, "travelling and sheltering are nobody's love or hate: name another activity");
});

test("the characters live differently: Ayla farms and builds", noPersonas, async () => {
  const load = (name: string) => loadPersona(fileURLToPath(new URL(`${name}.json`, PERSONAS)));
  assert.deepEqual((await load("ayla")).preferences, { loves: ["farming"], likes: ["building"], dislikes: ["mob_combat"], hates: ["mining"] });
});

test("D6: three personas love caring and three hate it, one slot each; the rest of each persona is kept", noPersonas, async () => {
  const load = (name: string) => loadPersona(fileURLToPath(new URL(`${name}.json`, PERSONAS)));
  assert.deepEqual((await load("anselm")).preferences, { loves: ["caring"], likes: ["crafting"], dislikes: ["mob_combat"], hates: ["exploring"] });
  assert.deepEqual((await load("mira")).preferences, { loves: ["caring"], likes: ["farming", "ranching"], dislikes: ["mining"], hates: ["mob_combat"] });
  assert.deepEqual((await load("nora")).preferences, { loves: ["caring", "ranching"], likes: ["hunting"], dislikes: ["mining"], hates: ["exploring"] });
  assert.deepEqual((await load("vex")).preferences, { loves: ["mining"], likes: ["exploring"], dislikes: ["building"], hates: ["caring"] });
  assert.deepEqual((await load("lena")).preferences, { loves: ["hunting"], likes: ["mob_combat"], dislikes: ["building", "ranching"], hates: ["caring"] });
  assert.deepEqual((await load("finn")).preferences, { loves: ["mining"], likes: ["crafting"], dislikes: ["woodcutting", "ranching"], hates: ["caring"] });
  const boldness = { anselm: "cautious", mira: "cautious", nora: "cautious", vex: "bold", lena: "bold", finn: "bold" } as const;
  for (const [name, level] of Object.entries(boldness)) assert.equal((await load(name)).boldness, level, `${name} boldness is kept`);
});

test("preference lists accept three per level and eight in total", () => {
  const eight = { loves: ["farming", "building", "mining"], likes: ["crafting", "cooking", "foraging"], dislikes: ["caring"], hates: ["hunting"] };
  assert.deepEqual(preferencesSchema.parse(eight), eight);
  assert.equal(preferencesSchema.safeParse({ loves: [...eight.loves, "digging"], likes: [], dislikes: [], hates: [] }).success, false);
  const nine = preferencesSchema.safeParse({ ...eight, hates: ["hunting", "digging"] });
  assert.equal(nine.success, false);
  if (!nine.success) assert.ok(nine.error.issues.some((issue) => issue.message === "at most 8 activities across the four feelings"));
});

test("empty feelings are allowed and all-empty preferences become none", () => {
  const preferences = { loves: [], likes: ["building"], dislikes: [], hates: [] };
  assert.deepEqual(personaSchema.parse({ ...fixtureBase, preferences }).preferences, preferences);
  const allEmpty = personaSchema.parse({ ...fixtureBase, preferences: { loves: [], likes: [], dislikes: [], hates: [] } });
  assert.equal(allEmpty.preferences, undefined);
  assert.equal(chatSystemPrompt(allEmpty), chatSystemPrompt(personaSchema.parse(fixtureBase)));
  assert.equal(preferencesSchema.safeParse({ ...preferences, dislikes: ["travelling"] }).success, false);
  assert.equal(preferencesSchema.safeParse({ ...preferences, hates: ["sheltering"] }).success, false);
});

test("prompt feelings list every activity and omit empty levels", () => {
  const persona = personaSchema.parse({ ...fixtureBase, preferences: { loves: [], likes: ["building", "farming"], dislikes: [], hates: ["mining"] } });
  assert.match(describePreferences(persona), /You like building and farming; you hate mining\./u);
  assert.match(chatSystemPrompt(persona), /you like building and farming, hate mining/u);
  assert.doesNotMatch(chatSystemPrompt(persona), /you love undefined/u);
});

test("prompt feelings join lists and leave empty clauses out", () => {
  const cases = [
    { preferences: { loves: ["farming", "ranching"], likes: ["building"], dislikes: [], hates: ["mining"] }, sentence: "You love farming and raising animals and like building; you hate mining.", short: "you love farming and raising animals, like building, hate mining" },
    { preferences: { loves: ["farming", "ranching", "building"], likes: [], dislikes: ["mob_combat"], hates: [] }, sentence: "You love farming, raising animals and building; you dislike fighting monsters.", short: "you love farming, raising animals and building, dislike fighting monsters" },
    { preferences: { loves: [], likes: [], dislikes: [], hates: ["mining"] }, sentence: "You hate mining.", short: "you hate mining" },
    { preferences: { loves: [], likes: [], dislikes: [], hates: [] }, sentence: "", short: "" },
  ];
  for (const { preferences, sentence, short } of cases) {
    const persona = personaSchema.parse({ ...fixtureBase, preferences });
    const description = describePreferences(persona);
    if (sentence === "") {
      assert.equal(description, "");
      assert.doesNotMatch(chatSystemPrompt(persona), /Your feelings show whenever work comes up/u);
    } else {
      assert.ok(description.startsWith(`${sentence} Your feelings show whenever work comes up:\n`), description);
      assert.ok(chatSystemPrompt(persona).includes(`(${short})`));
    }
  }
});

test("a persona file that still carries the removed step time limit parses; the setting does nothing", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  assert.equal(personaSchema.parse(base).settings.maxStepMinutes, undefined);
  assert.equal(personaSchema.safeParse({ ...base, settings: { maxStepMinutes: 10 } }).success, true);
});

test("a file may repeat a fixed feeling multiplier and sets no other (spec 2026-10-09-activity-draw; fixed 2026-12-22)", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const defaults: Record<string, number> = { loves: 2, likes: 1.5, neutral: 1, dislikes: 0.6, hates: 0.3 };
  assert.deepEqual(personaSchema.parse(base).settings.feelingMultipliers, defaults);
  assert.deepEqual(personaSchema.parse({ ...base, settings: { feelingMultipliers: {} } }).settings.feelingMultipliers, defaults);
  assert.deepEqual(personaSchema.parse({ ...base, settings: { feelingMultipliers: { loves: 2 } } }).settings.feelingMultipliers, defaults);
  assert.deepEqual(personaSchema.parse({ ...base, settings: { feelingMultipliers: defaults } }).settings.feelingMultipliers, defaults);
  for (const [name, value] of [["loves", 5], ["likes", 1], ["neutral", 0], ["dislikes", 0.5], ["hates", 0]] as const) {
    const issues = issuesOf({ ...base, settings: { feelingMultipliers: { [name]: value } } });
    assert.equal(issues.length, 1, name);
    assert.deepEqual(issues[0]?.path, ["settings", "feelingMultipliers", name], name);
    assert.equal(issues[0]?.message, `feelingMultipliers.${name} is fixed at ${defaults[name]} for every character now: delete the line`, name);
  }
  const unknown = issuesOf({ ...base, settings: { feelingMultipliers: { adores: 3 } } });
  assert.deepEqual(unknown, [{ path: ["settings", "feelingMultipliers"], message: "feelingMultipliers is fixed for every character now: delete the line" }], "a feeling of ours");
});

test("the settings that left the file: a file may repeat the fixed value, anything else is refused with the reason", () => {
  const parsed = personaSchema.parse({ ...fixtureBase, settings: { digStraightDown: false, goalCallsPerMinute: 6 }, models: {} });
  assert.equal(parsed.settings.digStraightDown, false);
  assert.equal(parsed.settings.goalCallsPerMinute, 6);
  assert.deepEqual(parsed.models, {});
  assert.deepEqual(personaSchema.parse(fixtureBase).models, {});
  assert.equal("lowHealthAt" in parsed.settings, false);
  const refusals: [Record<string, unknown>, string[], string][] = [
    [{ settings: { digStraightDown: true } }, ["settings", "digStraightDown"], "digStraightDown is fixed at false for every character now: delete the line"],
    [{ settings: { goalCallsPerMinute: 2 } }, ["settings", "goalCallsPerMinute"], "goalCallsPerMinute is not a persona setting now: delete the line, and set MINE_AI_GOAL_CALLS_PER_MINUTE (or --goal-calls-per-minute) for every bot"],
    [{ settings: { lowHealthAt: 6 } }, ["settings", "lowHealthAt"], "lowHealthAt is gone: the runtime's critical health applies: delete the line"],
    [{ models: { chat: "m" } }, ["models"], "models is not a persona setting now: delete the line, and set MINE_AI_LLM_<TIER>_MODEL (or --<tier>-model) for every bot"],
    [{ models: { dialogue: "rules" } }, ["models"], "models is not a persona setting now: delete the line, and set MINE_AI_LLM_<TIER>_MODEL (or --<tier>-model) for every bot"],
  ];
  for (const [extra, path, message] of refusals) {
    const issues = issuesOf({ ...fixtureBase, ...extra });
    assert.equal(issues.length, 1, JSON.stringify(extra));
    assert.deepEqual(issues[0]?.path, path, JSON.stringify(extra));
    assert.equal(issues[0]?.message, message, JSON.stringify(extra));
  }
});

test("a persona allowed to build may improve its house, give it up and look up other families' houses too", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  assert.deepEqual(personaSkills(personaSchema.parse({ ...base, skills: ["go_to", "build"] })), ["go_to", "build", "improve_house", "abandon_house", "list_houses", "wait"]);
  assert.deepEqual(personaSkills(personaSchema.parse({ ...base, skills: ["go_to"] })), ["go_to", "wait"]);
  assert.deepEqual(personaSkills(personaSchema.parse({ ...base, skills: ["build", "abandon_house"] })), ["build", "abandon_house", "improve_house", "list_houses", "wait"]);
  assert.ok(personaSkills(personaSchema.parse(base)).includes("list_houses"));
  assert.ok(personaSkills(personaSchema.parse(base)).includes("abandon_house"));
  assert.ok(personaSkills(personaSchema.parse(base)).includes("improve_house"));
});

test("every character may wait, whatever its own list says, and its work prompt shows how", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const own = personaSchema.parse({ ...base, skills: ["build", "go_to"] });
  assert.ok(workSystemPrompt(own, false).includes(`- ${skillUsage("wait", "europe")}`));
  // A list that names it, and the whole catalog, hold it once.
  assert.deepEqual(personaSkills(personaSchema.parse({ ...base, skills: ["wait", "go_to"] })), ["wait", "go_to"]);
  assert.equal(personaSkills(personaSchema.parse(base)).filter((skill) => skill === "wait").length, 1);
});

test("conversation settings default", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const defaults = {
    sociability: 0.15, checkEverySeconds: 30, pairCooldownMinutes: 10, declineCooldownMinutes: 5, maxLines: 24, maxMinutes: 6, outOfRangeSeconds: 20,
    silenceSeconds: 60, groupReplyJitterMs: [1_000, 4_000], openingDistance: 16, stayingDistance: 32, gistLines: 60,
  };
  assert.deepEqual(personaSchema.parse(base).settings.conversation, defaults);
  assert.equal(personaSchema.safeParse({ ...base, settings: { conversation: { sociability: 1.5 } } }).success, false);
  assert.deepEqual(personaSchema.parse({ ...base, settings: { conversation: { sociability: 0.6 } } }).settings.conversation, { ...defaults, sociability: 0.6 });
});

test("sociability takes a word or a number at the top level and in its old place", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  for (const [word, { number }] of Object.entries(WORD_SETTINGS.sociability.words)) {
    assert.equal(personaSchema.parse({ ...base, sociability: word }).settings.conversation.sociability, number, `${word} at the top level`);
    assert.equal(personaSchema.parse({ ...base, settings: { conversation: { sociability: word } } }).settings.conversation.sociability, number, `${word} in its old place`);
  }
  for (const number of [0, 0.6, 1]) {
    assert.equal(personaSchema.parse({ ...base, sociability: number }).settings.conversation.sociability, number, `${number} parses unchanged`);
  }
  const refusal = "sociability takes one of solitary, reserved, approachable, talkative, gregarious or a number from 0 to 1";
  for (const sociability of [1.5, "shy"]) {
    const parsed = personaSchema.safeParse({ ...base, sociability });
    assert.equal(parsed.success, false, `${String(sociability)} is refused`);
    assert.equal(parsed.error?.issues[0]?.message, refusal, `${String(sociability)} is refused with the words and the range`);
  }
});

test("the words a file writes give wordTraits: their phrases, in the table's order; defaults, numbers and boldness give none", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const traitsOf = (written: Record<string, unknown>) => personaSchema.parse({ ...base, ...written }).wordTraits;
  assert.deepEqual(traitsOf({ temperament: { forgiveness: "resentful" } }), ["slow to forgive a wrong"]);
  assert.deepEqual(traitsOf({ temperament: { forgiveness: 3, gratitude: 5 } }), []);
  assert.deepEqual(traitsOf({ temperament: { gratitude: "devoted", forgiveness: "resentful" } }), ["slow to forgive a wrong", "remembers a kindness for a very long time"]);
  assert.deepEqual(traitsOf({ boldness: "reckless" }), [], "boldness prints its own phrase in the prompt, never here");
  assert.deepEqual(traitsOf({ sociability: 0.6, temperament: { sensitivity: 1.4 } }), []);
  assert.deepEqual(personaSchema.parse({ ...base, settings: { relations: { temperament: { forgiveness: "resentful", gratitude: "devoted" } }, conversation: { sociability: "talkative" } } }).wordTraits,
    ["slow to forgive a wrong", "remembers a kindness for a very long time", "talkative"], "the old places give the same list");
  for (const [name, setting] of Object.entries(WORD_SETTINGS)) {
    if (name === "boldness") continue;
    const written = (word: string) => (name === "sociability" ? { sociability: word } : { temperament: { [name]: word } });
    for (const [word, entry] of Object.entries(setting.words)) {
      assert.deepEqual(traitsOf(written(word)), entry.phrase === null ? [] : [entry.phrase], `${name}: "${word}"`);
    }
    assert.deepEqual(traitsOf(written(setting.byDefault)), [], `${name}: its default word gives none`);
  }
});

test("the trait phrases follow the table's order of settings, whatever order the file writes its words in", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const written = { sociability: "talkative", temperament: { defaultOpinion: "like", gratitude: "devoted", forgiveness: "resentful", sensitivity: "intense", trustfulness: "wary" } };
  assert.deepEqual(personaSchema.parse({ ...base, ...written }).wordTraits,
    ["slow to trust", "takes everything to heart", "slow to forgive a wrong", "remembers a kindness for a very long time", "likes a stranger from the start", "talkative"]);
});

test("relations settings default", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const defaults = {
    enabled: true, payBackMinutes: 10, startMinutes: 3, helpQuietMinutes: 15, handoffDistance: 4, offersForgetMinutes: 60, goneForGoodMinutes: 1_440, maxOpenTrades: 3, tradeReach: 32, seekReach: 64, chestGrantMinutes: 10,
    obey: { zeroAt: -60, chanceAtZero: 0.7, fullAt: 100, moodMinutes: 5, rerollOnChange: 10 },
    temperament: { defaultOpinion: 0, sensitivity: 1, forgiveness: 5, gratitude: 5, trustfulness: 1 },
    score: {
      amounts: { tradeDone: 8, keptLate: 3, promiseBroken: -20, giftReceived: 12, requestHelped: 6, requestRefused: -3, requestIgnored: -5, orderFollowed: -2, stockGivenLeast: -1, stockGivenMost: -4 }, repeat: { minutes: 30, share: 0.5 },
      hit: { pointsPerHealth: 2, killPoints: 30, killerSeconds: 5, countMinutes: 10, countKept: 50, mergeSeconds: 60, firstStrikeMinutes: 5, startedShare: 0.5, settledShare: 0.5 },
      nudgeMax: 10, ledgerSize: 10, bands: { enemy: -60, dislike: -20, like: 20, friend: 60 }, take: { atFriend: 0.25, atTop: 0.5, atMember: 1 }, requestAnswerMinutes: 2,
    },
  };
  assert.deepEqual(personaSchema.parse(base).settings.relations, defaults);
  assert.deepEqual(personaSchema.parse({ ...base, settings: { relations: { temperament: { sensitivity: 2 } } } }).settings.relations, { ...defaults, temperament: { ...defaults.temperament, sensitivity: 2 } });
});

test("temperament is bounded", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const ok = (relations: object) => personaSchema.safeParse({ ...base, settings: { relations } }).success;
  assert.equal(ok({ temperament: { sensitivity: 0.1 } }), false);
  assert.equal(ok({ temperament: { forgiveness: 51 } }), false);
  assert.equal(ok({ temperament: { defaultOpinion: -100, sensitivity: 3, forgiveness: 0 } }), true);
});

const fixtureBase = { username: "Xena", stance: "companion", description: "d", voice: "v" };

/** A temporary folder for fixture personas, removed when the test ends (the private catalog is never written). */
async function withFixtureFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "persona-test-"));
  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test("boldness defaults to steady", () => {
  assert.equal(personaSchema.parse(fixtureBase).boldness, "steady");
});

test("boldness takes one of its five words or a number from 0 to 4, kept as written", () => {
  for (const boldness of [...BOLDNESS, 0, 2.5, 4]) {
    assert.equal(personaSchema.parse({ ...fixtureBase, boldness }).boldness, boldness);
  }
});

test("boldness refuses a number out of range or another word, and the refusal names the words and the range", () => {
  for (const boldness of [5, -1, "brave"]) {
    const result = personaSchema.safeParse({ ...fixtureBase, boldness });
    assert.equal(result.success, false, String(boldness));
    assert.ok(JSON.stringify(result.error?.issues).includes("boldness takes one of timid, cautious, steady, bold, reckless or a number from 0 to 4"), String(boldness));
  }
});

test("the loader takes cautious and bold, and refuses another boldness", () => withFixtureFolder(async (folder) => {
  for (const boldness of ["cautious", "bold"]) {
    const path = join(folder, `${boldness}.json`);
    await writeFile(path, JSON.stringify({ ...fixtureBase, boldness }));
    assert.equal((await loadPersona(path)).boldness, boldness);
  }
  const path = join(folder, "brave.json");
  await writeFile(path, JSON.stringify({ ...fixtureBase, boldness: "brave" }));
  await assert.rejects(loadPersona(path), /\[PERSONA_INVALID\]/u);
}));

test("an old shelterAtNight setting parses but does nothing", () => {
  assert.equal(personaSchema.parse({ ...fixtureBase, settings: { shelterAtNight: false } }).settings.shelterAtNight, false);
  assert.equal(personaSchema.parse(fixtureBase).settings.shelterAtNight, undefined);
});

/** Every persona file of the private catalog: `personas/*.json` and `personas/real-world/*.json`, where present. */
function catalogFiles(): string[] {
  const folders = [PERSONAS_DIR, join(PERSONAS_DIR, "real-world")].filter((folder) => existsSync(folder));
  return folders.flatMap((folder) => readdirSync(folder).filter((name) => name.endsWith(".json")).map((name) => join(folder, name)));
}

test("every persona file in the private catalog states its boldness itself, one of the five words", noPersonas, async () => {
  const files = catalogFiles();
  assert.ok(files.length > 0, "the catalog has files");
  for (const file of files) {
    assert.ok(Object.hasOwn(JSON.parse(readFileSync(file, "utf8")), "boldness"), file);
    assert.ok(BOLDNESS.includes((await loadPersona(file)).boldness as (typeof BOLDNESS)[number]), file);
  }
});

test("safety settings: no trusted list by default, a trusted list within authority parses, each bound refused one step past it", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  // `trusted` is gone: a name is trusted through `authority`. The accepted cases list their names there; a refused
  // bound case has no authority, so its reason is the bound itself (too_big, too_small), not the custom refusal.
  const safety = (value: Record<string, unknown>, authority?: string[]) => personaSchema.safeParse({ ...base, authority, settings: { safety: value } });
  const codes = (trusted: string[]): string[] => safety({ trusted }).error?.issues.map((issue) => issue.code) ?? [];
  assert.deepEqual(personaSchema.parse(base).settings.safety, { untrustedWindowMinutes: 30 });
  const names = (count: number) => Array.from({ length: count }, (_, index) => `Player${index}`);
  assert.equal(safety({ trusted: names(16) }, names(16)).success, true);
  assert.ok(codes(names(17)).includes("too_big"));
  assert.equal(safety({ trusted: ["A".repeat(16)] }, ["A".repeat(16)]).success, true);
  assert.ok(codes(["A".repeat(17)]).includes("too_big"));
  assert.ok(codes([""]).includes("too_small"));
  assert.equal(safety({ trusted: [] }).success, true, "an empty trusted list parses");
  assert.equal(safety({ trustAll: true }).success, false, "a setting of ours only");
});

test("a persona with no stance fields starts balanced", () => {
  const parsed = personaSchema.parse(fixtureBase);
  assert.equal(parsed.settings.combatStance, "balanced");
});

test("the block that lights a home is torch for every character, and takes no spacing key (plan 2026-12-11-l6-light-at-home Task 3, owner O2; plan 2026-12-22-persona-fourth-cut Task 1)", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  assert.deepEqual(personaSchema.parse(base).settings.light, { block: "torch" });
  assert.deepEqual(personaSchema.parse({ ...base, settings: {} }).settings.light, { block: "torch" });
  assert.deepEqual(personaSchema.parse({ ...base, settings: { light: { block: "torch" } } }).settings.light, { block: "torch" });
  for (const block of ["lantern", ""]) {
    const parsed = personaSchema.safeParse({ ...base, settings: { light: { block } } });
    assert.equal(parsed.success, false, `a light block of "${block}" is refused`);
    assert.equal(parsed.error?.issues.length, 1, `a light block of "${block}" gives one issue`);
    assert.deepEqual(parsed.error?.issues[0]?.path, ["settings", "light", "block"]);
    assert.equal(parsed.error?.issues[0]?.message, "lightBlock is torch for every character now: delete the line");
  }
  assert.equal(personaSchema.safeParse({ ...base, settings: { light: { spacingInterior: 6 } } }).success, false, "no interior spacing key");
  assert.equal(personaSchema.safeParse({ ...base, settings: { light: { spacingArea: 6 } } }).success, false, "no area spacing key");
});

/** Every leaf path of an engine-settings object; an array is one leaf. */
function leafPaths(value: unknown, prefix: string[] = []): string[][] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, [...prefix, key]));
}

/** A settings object holding one value at a path. */
function settingsAt(path: string[], value: unknown): Record<string, unknown> {
  return path.reduceRight<unknown>((inner, key) => ({ [key]: inner }), value) as Record<string, unknown>;
}

test("a persona file names no fixed value but the eight it may repeat", () => {
  const paths = leafPaths(ENGINE_SETTINGS);
  assert.equal(paths.length, 79);
  const repeatable = new Set(["goalCallsPerMinute", "digStraightDown", "light.block", "feelingMultipliers.loves", "feelingMultipliers.likes", "feelingMultipliers.neutral", "feelingMultipliers.dislikes", "feelingMultipliers.hates"]);
  let accepted = 0;
  for (const path of paths) {
    const pick = path.reduce<unknown>((inner, key) => (inner as Record<string, unknown>)[key], ENGINE_SETTINGS);
    const parses = personaSchema.safeParse({ ...fixtureBase, settings: settingsAt(path, pick) }).success;
    assert.equal(parses, repeatable.has(path.join(".")), `a file naming ${path.join(".")} is ${repeatable.has(path.join(".")) ? "accepted" : "refused"}`);
    if (parses) accepted += 1;
  }
  assert.equal(accepted, 8);
});

test("a file that names a budget that became fixed is told so", () => {
  const engine: Record<string, unknown> = ENGINE_SETTINGS;
  // goalCallsPerMinute is a number too, but its refusal has its own message (the test below).
  const fixedKeys = Object.keys(engine).filter((key) => typeof engine[key] === "number" && key !== "goalCallsPerMinute");
  assert.equal(fixedKeys.length, 7);
  for (const key of fixedKeys) {
    const result = personaSchema.safeParse({ ...fixtureBase, settings: { [key]: engine[key] } });
    assert.equal(result.success, false, key);
    if (result.success) continue;
    assert.equal(result.error.issues.length, 1, key);
    assert.deepEqual(result.error.issues[0]?.path, ["settings", key], key);
    assert.equal(result.error.issues[0]?.message, `${key} is fixed at ${engine[key]} for every character now: delete the line`, key);
  }
});

test("a file naming a fixed budget is refused by the loader with the reason", () => withFixtureFolder(async (folder) => {
  const path = join(folder, "fixed.json");
  await writeFile(path, JSON.stringify({ ...fixtureBase, settings: { chatBurstMs: 0 } }));
  await assert.rejects(loadPersona(path), /\[PERSONA_INVALID\].*chatBurstMs is fixed at 1500 for every character now: delete the line/su);
}));

test("a parsed persona holds the fixed budgets, whatever its file", () => {
  const settings = personaSchema.parse(fixtureBase).settings;
  assert.deepEqual(
    { signLineChars: settings.signLineChars, maxStepsPerObjective: settings.maxStepsPerObjective, maxSameStepInARow: settings.maxSameStepInARow, maxSkillFailuresInARow: settings.maxSkillFailuresInARow, restAfterStopSeconds: settings.restAfterStopSeconds, narrateEverySeconds: settings.narrateEverySeconds, chatBurstMs: settings.chatBurstMs, goalCallsPerMinute: settings.goalCallsPerMinute },
    { signLineChars: 15, maxStepsPerObjective: 40, maxSameStepInARow: 3, maxSkillFailuresInARow: 6, restAfterStopSeconds: 60, narrateEverySeconds: 30, chatBurstMs: 1_500, goalCallsPerMinute: 6 },
  );
  // Type level: a fixed budget of a parsed persona is a number, so the readers' arithmetic holds (checked by `bun run check`).
  const chatBurstIsNumber: Persona["settings"]["chatBurstMs"] extends number ? true : never = true;
  assert.equal(chatBurstIsNumber, true);
});

test("a persona file sets its sociability and temperament, a trusted list within authority is dropped, and the fixed values are kept", () => {
  const parsed = personaSchema.parse({
    ...fixtureBase,
    authority: ["Mia"],
    settings: { conversation: { sociability: 0.6 }, relations: { temperament: { defaultOpinion: -30, sensitivity: 3, forgiveness: 0 } }, safety: { trusted: ["Mia"] } },
  });
  assert.deepEqual(parsed.settings.conversation, { ...ENGINE_SETTINGS.conversation, sociability: 0.6 });
  assert.deepEqual(parsed.settings.relations, { ...ENGINE_SETTINGS.relations, temperament: { defaultOpinion: -30, sensitivity: 3, forgiveness: 0, gratitude: 0, trustfulness: 1 } });
  assert.deepEqual(parsed.settings.safety, ENGINE_SETTINGS.safety, "the trusted list is dropped: Mia is trusted through authority");
  assert.deepEqual(parsed.settings.chat, ENGINE_SETTINGS.chat);
});

/** The keys a character sets that came with the join with main: a value its nested form under `settings` also takes. */
const JOINED_KEYS = [["chatSafety", false], ["hungryAt", 3], ["maxFruitlessExplores", 9]] as const;

test("chatSafety, hungryAt and maxFruitlessExplores are written at the top level or in their old place, never both", () => {
  for (const [key, value] of JOINED_KEYS) {
    const top = personaSchema.parse({ ...fixtureBase, [key]: value });
    assert.equal(top.settings[key], value, `${key} at the top level`);
    assert.equal(key in top, false, `${key} leaves no top-level field`);
    assert.equal(personaSchema.parse({ ...fixtureBase, settings: { [key]: value } }).settings[key], value, `${key} under settings`);
    const both = personaSchema.safeParse({ ...fixtureBase, [key]: value, settings: { [key]: value } });
    assert.deepEqual(both.error?.issues.map((issue) => [issue.path.join("."), issue.message]), [[`settings.${key}`, `${key} is set twice: delete settings.${key}`]]);
  }
});

test("the top-level chatSafety, hungryAt and maxFruitlessExplores keep their bounds and defaults", () => {
  const { settings } = personaSchema.parse(fixtureBase);
  assert.equal(settings.chatSafety, true);
  assert.equal(settings.maxFruitlessExplores, 4);
  assert.equal("hungryAt" in settings, false, "no hungryAt unless a file gives one");
  const accepts = (key: string, value: unknown): boolean => personaSchema.safeParse({ ...fixtureBase, [key]: value }).success;
  for (const ok of [0, 12]) assert.equal(accepts("hungryAt", ok), true, `hungryAt ${ok}`);
  assert.equal(personaSchema.parse({ ...fixtureBase, hungryAt: 0 }).settings.hungryAt, 0, "0 is a value, not an absent one");
  for (const bad of [-1, 13, 2.5]) assert.equal(accepts("hungryAt", bad), false, `hungryAt ${bad}`);
  for (const ok of [1, 50]) assert.equal(accepts("maxFruitlessExplores", ok), true, `maxFruitlessExplores ${ok}`);
  for (const bad of [0, 51, 2.5]) assert.equal(accepts("maxFruitlessExplores", bad), false, `maxFruitlessExplores ${bad}`);
  assert.equal(accepts("chatSafety", "no"), false);
});

test("two personas share no settings object", () => {
  const file = { ...fixtureBase, settings: {} };
  const first = personaSchema.parse(file);
  const second = personaSchema.parse(file);
  (first.settings.conversation.groupReplyJitterMs as number[]).push(9);
  assert.deepEqual(second.settings.conversation.groupReplyJitterMs, [1_000, 4_000]);
  assert.deepEqual(ENGINE_SETTINGS.conversation.groupReplyJitterMs, [1_000, 4_000]);
});

test("an old empty listensTo parses and leaves no field; a list of names is refused", () => {
  assert.equal("listensTo" in personaSchema.parse(fixtureBase), false);
  assert.equal("listensTo" in personaSchema.parse({ ...fixtureBase, listensTo: [] }), false);
  const named = personaSchema.safeParse({ ...fixtureBase, listensTo: ["Steve"] });
  assert.equal(named.success, false);
  const issues = named.success ? [] : named.error.issues;
  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0]?.path, ["listensTo"]);
  assert.match(issues[0]?.message ?? "", /listensTo is gone: every player is heard; delete the line/u);
});

test("every packaged persona file loads", async () => {
  const folder = fileURLToPath(new URL("../../packaging/personas/", import.meta.url));
  const files = readdirSync(folder).filter((name) => name.endsWith(".json"));
  assert.ok(files.length > 0, "the packaged folder holds persona files");
  for (const file of files) await loadPersona(join(folder, file));
});

const bare = { username: "Dark_Knight", stance: "companion", description: "d", voice: "v" };
const named = { ...bare, id: "Dark_Knight", displayName: "Dark_Knight" };

function issuesOf(file: unknown): { path: PropertyKey[]; message: string }[] {
  const result = personaSchema.safeParse(file);
  return result.success ? [] : result.error.issues.map((issue) => ({ path: [...issue.path], message: issue.message }));
}

test("id and displayName come from the username", () => {
  const parsed = personaSchema.parse(bare);
  assert.equal(parsed.id, "Dark_Knight");
  assert.equal(parsed.displayName, "Dark_Knight");
});

test("an id and displayName a file still carries must be the username, or its old lower-case form", () => {
  const parsed = personaSchema.parse(named);
  assert.equal(parsed.id, "Dark_Knight");
  assert.equal(parsed.displayName, "Dark_Knight");
  for (const id of ["dark_knight", "dark-knight"]) {
    assert.equal(personaSchema.parse({ ...named, id }).id, "Dark_Knight", `${id} parses to the username`);
  }
  for (const id of ["DARK_KNIGHT", "knight", 5]) {
    const issues = issuesOf({ ...named, id });
    assert.equal(issues.length, 1, `${String(id)} is refused`);
    assert.deepEqual(issues[0]?.path, ["id"]);
    assert.equal(issues[0]?.message, 'id is the username ("Dark_Knight") now: delete the line');
  }
  const badName = issuesOf({ ...named, displayName: "Knight" });
  assert.equal(badName.length, 1);
  assert.deepEqual(badName[0]?.path, ["displayName"]);
  assert.equal(badName[0]?.message, 'displayName is the username ("Dark_Knight") now: delete the line');
  const numberName = issuesOf({ ...named, displayName: 5 });
  assert.equal(numberName.length, 1, "a non-string displayName is refused too");
  assert.deepEqual(numberName[0]?.path, ["displayName"]);
  assert.equal(numberName[0]?.message, 'displayName is the username ("Dark_Knight") now: delete the line');
  assert.equal(issuesOf({ ...named, username: "no spaces" }).some((issue) => issue.path[0] === "id" || issue.path[0] === "displayName"), false, "no id issue when the username is invalid");
});

test("a file with a displayName that is not the username is refused at load", () => withFixtureFolder(async (folder) => {
  const path = join(folder, "knight.json");
  await writeFile(path, JSON.stringify({ ...bare, displayName: "Knight" }));
  await assert.rejects(loadPersona(path), /\[PERSONA_INVALID\].*displayName is the username \("Dark_Knight"\) now: delete the line/su);
}));

test("a username that already means something else is refused", () => withFixtureFolder(async (folder) => {
  for (const username of ["You", "you", "Everyone", "UNCLEAR"]) {
    const issues = issuesOf({ ...bare, username });
    assert.equal(issues.length, 1, `${username} is refused`);
    assert.deepEqual(issues[0]?.path, ["username"]);
    assert.equal(issues[0]?.message, `username "${username}" is a word the chat reading uses for no particular player (everyone, unclear, you): choose another username`);
  }
  for (const username of ["Server", "server"]) {
    const issues = issuesOf({ ...bare, username });
    assert.equal(issues.length, 1, `${username} is refused`);
    assert.deepEqual(issues[0]?.path, ["username"]);
    assert.equal(issues[0]?.message, `username "${username}" is the name the server console speaks under: choose another username`);
  }
  for (const username of ["Youri", "Servers", "Steve"]) {
    assert.equal(personaSchema.safeParse({ ...bare, username }).success, true, `${username} parses`);
  }
  const path = join(folder, "server.json");
  await writeFile(path, JSON.stringify({ ...bare, username: "Server" }));
  await assert.rejects(loadPersona(path), /\[PERSONA_INVALID\].*username "Server" is the name the server console speaks under: choose another username/su);
}));

test("a file sets no combat stance: every character starts on balanced and picks in game", () => {
  for (const combatStance of ["balanced", "stand_and_fight", "ghost"]) {
    assert.deepEqual(issuesOf({ ...fixtureBase, settings: { combatStance } }), [
      { path: ["settings", "combatStance"], message: "combatStance is gone: every character starts on balanced and picks its stance in game: delete the line" },
    ], combatStance);
  }
  for (const combatStances of [{}, { brawler: { hide: "never" } }]) {
    assert.deepEqual(issuesOf({ ...fixtureBase, combatStances }), [
      { path: ["combatStances"], message: "combatStances is gone: every character has the three built-in stances and picks one in game: delete it" },
    ], JSON.stringify(combatStances));
  }
  const parsed = personaSchema.parse(fixtureBase);
  assert.equal(parsed.settings.combatStance, "balanced");
  assert.equal("combatStances" in parsed, false);
});

test("a file that names a combat stance is refused by the loader with the reason", () => withFixtureFolder(async (folder) => {
  const path = join(folder, "stance.json");
  await writeFile(path, JSON.stringify({ ...fixtureBase, settings: { combatStance: "balanced" } }));
  await assert.rejects(loadPersona(path), /\[PERSONA_INVALID\].*combatStance is gone: every character starts on balanced and picks its stance in game: delete the line/su);
}));

test("a style is one of the shipped ones", () => {
  for (const style of STYLES.keys()) assert.equal(personaSchema.parse({ ...named, style }).style, style);
  assert.equal(personaSchema.parse(named).style, undefined);
  const list = [...STYLES.keys()].join(", ");
  for (const style of ["gothic", "Medieval", ""]) {
    const issues = issuesOf({ ...named, style });
    assert.equal(issues.length, 1, `style "${style}" gives one issue`);
    assert.deepEqual(issues[0]?.path, ["style"]);
    assert.equal(issues[0]?.message, `style "${style}" is not a house style (shipped: ${list}): name one of them, or delete the line`);
  }
});
