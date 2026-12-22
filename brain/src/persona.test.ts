import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { skillUsage } from "./actions.ts";
import { STYLES } from "./building/styles.ts";
import { workSystemPrompt } from "./llm-mind.ts";
import { ENGINE_SETTINGS } from "./engine-settings.ts";
import { loadPersona, personaSchema, personaSkills, preferencesSchema, type Persona } from "./persona.ts";

/** The characters are not shipped with the code (`personas/`): checked only where they are present. */
const PERSONAS = new URL("../../personas/", import.meta.url);
const PERSONAS_DIR = fileURLToPath(PERSONAS);
const noPersonas = { skip: existsSync(PERSONAS) ? false : "no personas/ in this checkout" };

test("sign line length defaults to 15", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  assert.equal(personaSchema.parse(base).settings.signLineChars, 15);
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
    assert.equal(persona.id, name.split("/").at(-1));
    assert.ok(persona.style !== undefined && STYLES.has(persona.style), `${name} style ${persona.style}`);
  }
});

test("a persona with an impossible Minecraft username is rejected", () => {
  const result = personaSchema.safeParse({
    username: "no spaces allowed", stance: "companion", description: "d", voice: "v",
  });
  assert.equal(result.success, false);
});

test("preferences name four different activities: one loved, one liked, one disliked, one hated", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const preferences = { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" };
  assert.deepEqual(personaSchema.parse({ ...base, preferences }).preferences, preferences);
  assert.equal(personaSchema.parse(base).preferences, undefined);
  assert.equal(personaSchema.safeParse({ ...base, preferences: { ...preferences, hates: "farming" } }).success, false, "the same activity twice");
  assert.equal(personaSchema.safeParse({ ...base, preferences: { loves: "farming", likes: "building", dislikes: "mob_combat" } }).success, false, "all four");
  assert.equal(personaSchema.safeParse({ ...base, preferences: { ...preferences, loves: "knitting" } }).success, false, "an activity of ours");
  assert.equal(personaSchema.safeParse({ ...base, preferences: { ...preferences, hates: "travelling" } }).success, false, "travelling is neutral");
  assert.equal(personaSchema.parse({ ...base, preferences: { ...preferences, loves: "following" } }).preferences?.loves, "following");
  assert.equal(personaSchema.safeParse({ ...base, aptitudes: { farmer: 0.5 } }).success, false, "aptitudes are gone");
  for (const slot of ["loves", "hates"] as const) {
    assert.equal(personaSchema.parse({ ...base, preferences: { ...preferences, [slot]: "caring" } }).preferences?.[slot], "caring");
  }
});

test("sheltering cannot be a preference", () => {
  const result = preferencesSchema.safeParse({ loves: "sheltering", likes: "building", dislikes: "farming", hates: "mining" });
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.error.issues[0]?.message, "travelling and sheltering are nobody's love or hate: name another activity");
});

test("the characters live differently: Ayla farms and builds", noPersonas, async () => {
  const load = (name: string) => loadPersona(fileURLToPath(new URL(`${name}.json`, PERSONAS)));
  assert.deepEqual((await load("ayla")).preferences, { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" });
});

test("D6: three personas love caring and three hate it, one slot each; the rest of each persona is kept", noPersonas, async () => {
  const load = (name: string) => loadPersona(fileURLToPath(new URL(`${name}.json`, PERSONAS)));
  assert.deepEqual((await load("anselm")).preferences, { loves: "caring", likes: "crafting", dislikes: "mob_combat", hates: "exploring" });
  assert.deepEqual((await load("mira")).preferences, { loves: "caring", likes: "farming", dislikes: "mining", hates: "mob_combat" });
  assert.deepEqual((await load("nora")).preferences, { loves: "caring", likes: "hunting", dislikes: "mining", hates: "exploring" });
  assert.deepEqual((await load("vex")).preferences, { loves: "mining", likes: "exploring", dislikes: "building", hates: "caring" });
  assert.deepEqual((await load("lena")).preferences, { loves: "hunting", likes: "mob_combat", dislikes: "building", hates: "caring" });
  assert.deepEqual((await load("finn")).preferences, { loves: "mining", likes: "crafting", dislikes: "woodcutting", hates: "caring" });
  const boldness = { anselm: "cautious", mira: "cautious", nora: "cautious", vex: "bold", lena: "bold", finn: "bold" } as const;
  for (const [name, level] of Object.entries(boldness)) assert.equal((await load(name)).boldness, level, `${name} boldness is kept`);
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
    sociability: 0.3, checkEverySeconds: 30, pairCooldownMinutes: 10, maxLines: 24, maxMinutes: 6, outOfRangeSeconds: 20,
    silenceSeconds: 60, groupReplyJitterMs: [1_000, 4_000], openingDistance: 16, stayingDistance: 32, gistLines: 60,
  };
  assert.deepEqual(personaSchema.parse(base).settings.conversation, defaults);
  assert.equal(personaSchema.safeParse({ ...base, settings: { conversation: { sociability: 1.5 } } }).success, false);
  assert.deepEqual(personaSchema.parse({ ...base, settings: { conversation: { sociability: 0.6 } } }).settings.conversation, { ...defaults, sociability: 0.6 });
});

test("relations settings default", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const defaults = {
    enabled: true, payBackMinutes: 10, startMinutes: 3, handoffDistance: 4, offersForgetMinutes: 60, maxOpenTrades: 3, tradeReach: 32, seekReach: 64,
    obey: { halfAt: -4, spread: 4, moodMinutes: 5, rerollOnChange: 10 },
    temperament: { firstImpression: 0, sensitivity: 1, forgiveness: 5 },
    score: {
      amounts: { tradeDone: 8, keptLate: 3, promiseBroken: -20, giftReceived: 10, requestHelped: 6, requestRefused: -3, requestIgnored: -5, hurt: -25 },
      nudgeMax: 10, ledgerSize: 10, bands: { enemy: -60, dislike: -20, like: 20, friend: 60 }, requestAnswerMinutes: 2, hurtDebounceSeconds: 60,
    },
  };
  assert.deepEqual(personaSchema.parse(base).settings.relations, defaults);
  assert.deepEqual(personaSchema.parse({ ...base, settings: { relations: { temperament: { sensitivity: 2 } } } }).settings.relations, { ...defaults, temperament: { ...defaults.temperament, sensitivity: 2 } });
});

test("temperament is bounded", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const ok = (relations: object) => personaSchema.safeParse({ ...base, settings: { relations } }).success;
  assert.equal(ok({ temperament: { sensitivity: 0.1 } }), false);
  assert.equal(ok({ temperament: { firstImpression: 31 } }), false);
  assert.equal(ok({ temperament: { forgiveness: 51 } }), false);
  assert.equal(ok({ temperament: { firstImpression: -30, sensitivity: 3, forgiveness: 0 } }), true);
});

const BOLDNESS_VALUES = ["cautious", "steady", "bold"];
const fixtureBase = { username: "Xena", stance: "companion", description: "d", voice: "v" };

const TMPFS_DIRECTORY = "/dev/shm";

/** A temporary folder for fixture personas on tmpfs when the machine has one, removed when the test ends (the private catalog is never written). */
async function withFixtureFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const parent = existsSync(TMPFS_DIRECTORY) ? TMPFS_DIRECTORY : tmpdir();
  const folder = await mkdtemp(join(parent, "persona-test-"));
  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test("boldness defaults to steady", () => {
  assert.equal(personaSchema.parse(fixtureBase).boldness, "steady");
});

test("boldness takes cautious, steady or bold", () => {
  for (const boldness of BOLDNESS_VALUES) {
    assert.equal(personaSchema.parse({ ...fixtureBase, boldness }).boldness, boldness);
  }
});

test("the loader takes cautious and bold, and refuses another boldness", () => withFixtureFolder(async (folder) => {
  assert.equal(personaSchema.safeParse({ ...fixtureBase, boldness: "steady" }).success, true, "a listed value is accepted");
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

test("every persona file in the private catalog states its boldness itself, one of the three values", noPersonas, async () => {
  const files = catalogFiles();
  assert.ok(files.length > 0, "the catalog has files");
  for (const file of files) {
    assert.ok(Object.hasOwn(JSON.parse(readFileSync(file, "utf8")), "boldness"), file);
    assert.ok(BOLDNESS_VALUES.includes((await loadPersona(file)).boldness), file);
  }
});

test("safety settings: trusted names default to none, each bound refused one step past it", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  const safety = (value: Record<string, unknown>) => personaSchema.safeParse({ ...base, settings: { safety: value } }).success;
  assert.deepEqual(personaSchema.parse(base).settings.safety, { untrustedShare: 0.25, untrustedWindowMinutes: 30 });
  assert.equal(personaSchema.parse({ ...base, settings: {} }).settings.safety.trusted, undefined, "a file without safety parses");
  const names = (count: number) => Array.from({ length: count }, (_, index) => `Player${index}`);
  assert.equal(safety({ trusted: names(16) }), true);
  assert.equal(safety({ trusted: names(17) }), false);
  assert.equal(safety({ trusted: ["A".repeat(16)] }), true);
  assert.equal(safety({ trusted: ["A".repeat(17)] }), false);
  assert.equal(safety({ trusted: [""] }), false);
  assert.equal(safety({ trusted: [] }), true, "trusting nobody is a choice");
  assert.equal(safety({ trustAll: true }), false, "a setting of ours only");
});

/** A persona fixture with its own combat stances and, optionally, its start stance; the safe parse only. */
function personaWithStances(combatStances: Record<string, Record<string, unknown>>, combatStance?: string) {
  return personaSchema.safeParse({ ...fixtureBase, combatStances, ...(combatStance === undefined ? {} : { settings: { combatStance } }) });
}

/** `count` stance fields named field01..fieldNN, each a number. */
function fields(count: number): Record<string, number> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`field${String(index + 1).padStart(2, "0")}`, 1]));
}

/** `count` own stances named own1..ownN, each one field. */
function stances(count: number): Record<string, Record<string, unknown>> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`own${index + 1}`, { hide: "never" }]));
}

test("a persona with no stance fields starts balanced", () => {
  const parsed = personaSchema.parse(fixtureBase);
  assert.equal(parsed.combatStances, undefined);
  assert.equal(parsed.settings.combatStance, "balanced");
});

test("a persona's own stance parses and its start stance may name it", () => {
  const parsed = personaWithStances({ brawler: { engage_min_health: 14, recover_to_health: 18 } }, "brawler");
  assert.equal(parsed.success, true);
  assert.equal(parsed.data?.settings.combatStance, "brawler");
});

test("a start stance naming no stance is refused; a built-in or its normalised name is accepted", () => {
  assert.equal(personaWithStances({}, "ghost").success, false, "unknown start");
  assert.equal(personaWithStances({}, "defend_and_run").success, true, "built-in start");
  assert.equal(personaWithStances({}, "DefendAndRun").success, true, "normalised built-in start");
});

test("six own stances are accepted, seven are refused", () => {
  assert.equal(personaWithStances(stances(6)).success, true, "six");
  assert.equal(personaWithStances(stances(7)).success, false, "seven");
});

test("twenty fields in one stance are accepted, twenty-one are refused", () => {
  assert.equal(personaWithStances({ brawler: fields(20) }).success, true, "twenty");
  assert.equal(personaWithStances({ brawler: fields(21) }).success, false, "twenty-one");
});

test("a stance name of 2 or 24 characters is accepted, 1 or 25 refused", () => {
  const name = (length: number) => `a${"b".repeat(length - 1)}`;
  assert.equal(personaWithStances({ [name(2)]: { hide: "never" } }).success, true, "2 characters");
  assert.equal(personaWithStances({ [name(24)]: { hide: "never" } }).success, true, "24 characters");
  assert.equal(personaWithStances({ [name(1)]: { hide: "never" } }).success, false, "1 character");
  assert.equal(personaWithStances({ [name(25)]: { hide: "never" } }).success, false, "25 characters");
});

test("a stance name must be lower-case snake case starting with a letter", () => {
  assert.equal(personaWithStances({ brawler_x: { hide: "never" } }).success, true, "snake case");
  assert.equal(personaWithStances({ Brawler: { hide: "never" } }).success, false, "capital letter");
  assert.equal(personaWithStances({ "1brawler": { hide: "never" } }).success, false, "digit first");
  assert.equal(personaWithStances({ "brawler-x": { hide: "never" } }).success, false, "hyphen");
});

test("two own stances equal after normalisation are refused", () => {
  assert.equal(personaWithStances({ defend_run: { hide: "never" }, defendrun: { hide: "never" } }).success, false, "defend_run and defendrun");
  assert.equal(personaWithStances({ balanced: { hide: "never" } }).success, true, "a built-in name is replaced, not a duplicate");
});

test("a stance naming engage_min_health above recover_to_health is refused; equal or below is accepted", () => {
  assert.equal(personaWithStances({ brawler: { engage_min_health: 14, recover_to_health: 13 } }).success, false, "recover below engage");
  assert.equal(personaWithStances({ brawler: { engage_min_health: 14, recover_to_health: 14 } }).success, true, "recover equal to engage");
  assert.equal(personaWithStances({ brawler: { engage_min_health: 14, recover_to_health: 18 } }).success, true, "recover above engage");
});

test("the block that lights a home defaults to torch, may be another, and takes no spacing key (plan 2026-12-11-l6-light-at-home Task 3, owner O2)", () => {
  const base = { username: "Xena", stance: "companion", description: "d", voice: "v" };
  assert.deepEqual(personaSchema.parse(base).settings.light, { block: "torch" });
  assert.deepEqual(personaSchema.parse({ ...base, settings: {} }).settings.light, { block: "torch" });
  assert.deepEqual(personaSchema.parse({ ...base, settings: { light: { block: "lantern" } } }).settings.light, { block: "lantern" });
  assert.equal(personaSchema.safeParse({ ...base, settings: { light: { block: "" } } }).success, false, "an empty block name");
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

test("a persona file names no fixed value but the seven it may repeat", () => {
  const paths = leafPaths(ENGINE_SETTINGS);
  assert.equal(paths.length, 58);
  const repeatable = new Set(["goalCallsPerMinute", "digStraightDown", "feelingMultipliers.loves", "feelingMultipliers.likes", "feelingMultipliers.neutral", "feelingMultipliers.dislikes", "feelingMultipliers.hates"]);
  let accepted = 0;
  for (const path of paths) {
    const pick = path.reduce<unknown>((inner, key) => (inner as Record<string, unknown>)[key], ENGINE_SETTINGS);
    const parses = personaSchema.safeParse({ ...fixtureBase, settings: settingsAt(path, pick) }).success;
    assert.equal(parses, repeatable.has(path.join(".")), `a file naming ${path.join(".")} is ${repeatable.has(path.join(".")) ? "accepted" : "refused"}`);
    if (parses) accepted += 1;
  }
  assert.equal(accepted, 7);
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

test("a persona file sets its sociability, temperament and trusted names, and keeps the fixed values", () => {
  const parsed = personaSchema.parse({
    ...fixtureBase,
    settings: { conversation: { sociability: 0.6 }, relations: { temperament: { firstImpression: -30, sensitivity: 3, forgiveness: 0 } }, safety: { trusted: ["Mia"] } },
  });
  assert.deepEqual(parsed.settings.conversation, { ...ENGINE_SETTINGS.conversation, sociability: 0.6 });
  assert.deepEqual(parsed.settings.relations, { ...ENGINE_SETTINGS.relations, temperament: { firstImpression: -30, sensitivity: 3, forgiveness: 0 } });
  assert.deepEqual(parsed.settings.safety, { ...ENGINE_SETTINGS.safety, trusted: ["Mia"] });
  assert.deepEqual(parsed.settings.chat, ENGINE_SETTINGS.chat);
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
const named = { ...bare, id: "dark-knight", displayName: "Dark_Knight" };

function issuesOf(file: unknown): { path: PropertyKey[]; message: string }[] {
  const result = personaSchema.safeParse(file);
  return result.success ? [] : result.error.issues.map((issue) => ({ path: [...issue.path], message: issue.message }));
}

test("id and displayName come from the username", () => {
  const parsed = personaSchema.parse(bare);
  assert.equal(parsed.id, "dark-knight");
  assert.equal(parsed.displayName, "Dark_Knight");
});

test("an id and displayName a file still carries must be the derived ones", () => {
  const parsed = personaSchema.parse(named);
  assert.equal(parsed.id, "dark-knight");
  assert.equal(parsed.displayName, "Dark_Knight");
  const badId = issuesOf({ ...named, id: "dark_knight" });
  assert.equal(badId.length, 1);
  assert.deepEqual(badId[0]?.path, ["id"]);
  assert.equal(badId[0]?.message, 'id is derived from username ("dark-knight") now: delete the line');
  const numberId = issuesOf({ ...named, id: 5 });
  assert.equal(numberId.length, 1, "a non-string id is refused too");
  assert.deepEqual(numberId[0]?.path, ["id"]);
  assert.equal(numberId[0]?.message, 'id is derived from username ("dark-knight") now: delete the line');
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
