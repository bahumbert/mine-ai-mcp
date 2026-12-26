import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { FEELINGS, personaPreferencesSchema, personaSchema } from "../brain/src/persona.ts";
import { WORD_SETTINGS } from "../brain/src/persona-words.ts";
import { ACTIVITIES, NEUTRAL_ACTIVITIES } from "../brain/src/activities.ts";
import { SKILL_NAMES } from "../brain/src/actions.ts";
import { STYLES } from "../brain/src/building/styles.ts";
import { buildPersonaRules, checkoutStamp, forgeExport, git, offeredProperties } from "./forge-export.ts";

type JsonObject = Record<string, unknown>;

const PACKAGED_DIRECTORY = join(import.meta.dir, "..", "packaging", "personas");

function schemaOf(): JsonObject {
  return z.toJSONSchema(personaSchema, { io: "input", unrepresentable: "any" }) as JsonObject;
}

function propertiesOf(node: JsonObject): Record<string, JsonObject> {
  return node.properties as Record<string, JsonObject>;
}

/** The keys of a schema node's properties, nested ones included, whose `draw` mark is `false`. */
function undrawnIn(node: JsonObject): string[] {
  const properties = (node.properties ?? {}) as Record<string, JsonObject>;
  return Object.entries(properties).flatMap(([key, property]) => [
    ...(property.draw === false ? [key] : []),
    ...undrawnIn(property),
  ]);
}

test("each property a file may set carries one mark", () => {
  // The walk: the top level, then at any depth the properties of every described object. `preferences` is one field
  // of the form whose four feelings carry no mark of their own, so the walk leaves an object named by FEELINGS out.
  const checked: string[] = [];
  const walk = (node: JsonObject, prefix: string): void => {
    const properties = (node.properties ?? {}) as Record<string, JsonObject>;
    const isFeelings = Object.keys(properties).sort().join() === [...FEELINGS].sort().join();
    if (isFeelings) return;
    for (const [key, property] of Object.entries(properties)) {
      const path = prefix === "" ? key : `${prefix}.${key}`;
      const marks = [
        "description" in property,
        property.deprecated === true,
        property.forge === false,
      ].filter(Boolean).length;
      const message = `${path}: add exactly one .meta of brain/src/persona.ts: { description, group } (offered), { deprecated: true } (old form) or { forge: false } (current, not offered by the forge); then run bun run sync`;
      expect(marks, message).toBe(1);
      if ("description" in property && prefix === "") {
        expect(typeof property.group, message).toBe("string");
      }
      checked.push(path);
      if ("description" in property) walk(property, path);
    }
  };
  walk(schemaOf(), "");
  expect(checked.some((path) => path.includes(".")), "at least one nested path was checked").toBe(true);
});

test("the export offers the keys that carry a description and are not hidden, and requires username and description", () => {
  const { schema } = forgeExport();
  const topLevel = propertiesOf(schemaOf());
  const offered = Object.keys(topLevel).filter(
    (key) => "description" in topLevel[key]! && topLevel[key]!.deprecated !== true && topLevel[key]!.forge !== false,
  );
  expect(Object.keys(schema.properties).sort()).toEqual(offered.sort());
  expect(schema.required).toEqual(["username", "description"]);
});

test("the skills help sentence says what the list does", () => {
  const { schema } = forgeExport();
  expect((schema.properties.skills as JsonObject).description).toBe(
    "The only things it may choose to do. Waiting is always allowed, and building a house also allows looking after it. Choose none to allow everything.",
  );
});

test("a preference slot is a list without the neutral activities", () => {
  const { schema } = forgeExport();
  const slotValues = ACTIVITIES.filter((activity) => !NEUTRAL_ACTIVITIES.has(activity));
  const offeredSlots = propertiesOf(schema.properties.preferences as JsonObject);
  const fullSlots = propertiesOf(propertiesOf(schemaOf()).preferences as JsonObject);
  for (const slot of FEELINGS) {
    const property = offeredSlots[slot] as JsonObject;
    const fullArray = (fullSlots[slot] as { anyOf: JsonObject[] }).anyOf.find((branch) => branch.type === "array");
    expect(fullArray, slot).toBeDefined();
    expect(property.type, slot).toBe("array");
    expect((property.items as JsonObject).enum, slot).toEqual(slotValues);
    expect(property.maxItems, slot).toBe(fullArray!.maxItems);
    expect(property.anyOf, slot).toBeUndefined();
  }
  expect(slotValues).toContain("mob_combat");
  expect(slotValues).not.toContain("travelling");
  expect(slotValues).not.toContain("sheltering");
  expect((schema.properties.style as JsonObject).enum).toEqual([...STYLES.keys()]);
});

test("chatSafety, hungryAt and maxFruitlessExplores are current keys the forge does not offer", () => {
  const { schema } = forgeExport();
  const topLevel = propertiesOf(schemaOf());
  for (const key of ["chatSafety", "hungryAt", "maxFruitlessExplores"]) {
    const property = topLevel[key] as JsonObject;
    expect(property.forge, key).toBe(false);
    expect("description" in property, key).toBe(false);
    expect(property.deprecated, key).toBeUndefined();
    expect(Object.keys(schema.properties), key).not.toContain(key);
  }
  const file = { username: "Bob", description: "d", chatSafety: false, hungryAt: 0, maxFruitlessExplores: 50 };
  expect(personaSchema.safeParse(file).success).toBe(true);
});

test("a property marked draw: false keeps the mark in the export, at any depth", () => {
  const fixture = z.strictObject({
    quiet: z.number().optional().meta({ description: "q", group: "g", draw: false }),
    box: z
      .strictObject({
        still: z.number().optional().meta({ description: "s", draw: false }),
        moves: z.number().optional().meta({ description: "m" }),
      })
      .optional()
      .meta({ description: "b", group: "g" }),
  });
  const schema = z.toJSONSchema(fixture, { io: "input", unrepresentable: "any" }) as JsonObject;
  const offered = offeredProperties(propertiesOf(schema));
  expect(undrawnIn({ properties: offered })).toEqual(["quiet", "still"]);
});

test("a nested old or hidden key and a hidden top-level key are not offered, and a word-or-number key is copied whole", () => {
  const word = z.union([z.enum(["low", "high"]), z.number().min(0).max(4)]);
  const fixture = z.strictObject({
    drive: word.meta({ words: { low: 1, high: 3 }, byDefault: "low" }).optional().meta({ description: "d", group: "g" }),
    box: z
      .strictObject({
        mood: word.optional().meta({ description: "m" }),
        was: z.number().optional().meta({ deprecated: true }),
        off: z.number().meta({ forge: false }),
        keep: word.meta({ description: "k" }),
        inner: z.strictObject({ gone: z.number().meta({ forge: false }), stay: z.number() }),
      })
      .optional()
      .meta({ description: "b", group: "g" }),
    shut: z.number().optional().meta({ description: "s", group: "g", forge: false }),
    plain: z.number().optional(),
  });
  const schema = z.toJSONSchema(fixture, { io: "input", unrepresentable: "any" }) as JsonObject;
  const offered = offeredProperties(propertiesOf(schema));
  expect(Object.keys(offered).sort()).toEqual(["box", "drive"]);
  expect(offered.drive).toEqual({
    description: "d",
    group: "g",
    words: { low: 1, high: 3 },
    byDefault: "low",
    anyOf: [
      { type: "string", enum: ["low", "high"] },
      { type: "number", minimum: 0, maximum: 4 },
    ],
  });
  const box = offered.box as JsonObject;
  expect(Object.keys(propertiesOf(box))).toEqual(["mood", "keep", "inner"]);
  expect(box.required).toEqual(["keep", "inner"]);
  const inner = propertiesOf(box).inner as JsonObject;
  expect(Object.keys(propertiesOf(inner))).toEqual(["stay"]);
  expect(inner.required).toEqual(["stay"]);
});

test("the export is format 2 and has no boldness, username pattern or refused-name list", () => {
  const exported = forgeExport() as unknown as JsonObject;
  expect(exported.format).toBe(2);
  for (const key of ["boldness", "usernamePattern", "refusedNames"]) expect(key in exported, key).toBe(false);
  expect(propertiesOf(exported.schema as JsonObject).boldness).toBeDefined();
});

test("a word-or-number key is exported with its words, their numbers and its default; the old firstImpression is not offered", () => {
  const offered = propertiesOf(forgeExport().schema as unknown as JsonObject);
  const temperament = propertiesOf(offered.temperament as JsonObject);
  expect("firstImpression" in temperament).toBe(false);
  for (const [name, setting] of Object.entries(WORD_SETTINGS)) {
    const property = (offered[name] ?? temperament[name]) as JsonObject;
    expect(property.words, name).toEqual(Object.fromEntries(Object.entries(setting.words).map(([word, { number }]) => [word, number])));
    expect(property.byDefault, name).toBe(setting.byDefault);
    expect(property.anyOf, name).toEqual([
      { type: "string", enum: Object.keys(setting.words) },
      { type: "whole" in setting ? "integer" : "number", minimum: setting.min, maximum: setting.max },
    ]);
  }
});

test("the exported personas hold each feeling as a list", () => {
  const { personas } = forgeExport();
  const packaged = readdirSync(PACKAGED_DIRECTORY).filter((name) => name.endsWith(".json")).sort()
    .map((name) => JSON.parse(readFileSync(join(PACKAGED_DIRECTORY, name), "utf8")) as JsonObject);
  expect(personas).toEqual(packaged.map((file) => expect.objectContaining({ username: file.username })));
  let checked = 0;
  for (const [index, file] of packaged.entries()) {
    const exported = personas[index] as JsonObject;
    if (!("preferences" in file)) continue;
    checked += 1;
    const expected = personaPreferencesSchema.parse(file.preferences);
    expect(exported.preferences, String(file.username)).toEqual(expected);
    if (expected === undefined) continue;
    for (const value of Object.values(exported.preferences as JsonObject)) expect(Array.isArray(value)).toBe(true);
    const others = Object.keys(file).filter((key) => key !== "preferences");
    expect(Object.fromEntries(others.map((key) => [key, exported[key]])), String(file.username)).toEqual(
      Object.fromEntries(others.map((key) => [key, file[key]])),
    );
  }
  expect(checked).toBeGreaterThan(0);
});

let sharedBundle: Promise<{ dir: string; rules: any }> | undefined;

/** One bundle build shared by the tests that need it. */
function bundledRules(): Promise<{ dir: string; rules: any }> {
  sharedBundle ??= (async () => {
    const dir = mkdtempSync(join(tmpdir(), "forge-export-test-"));
    await buildPersonaRules(join(dir, "persona-rules.js"));
    return { dir, rules: await import(pathToFileURL(join(dir, "persona-rules.js")).href) };
  })();
  return sharedBundle;
}

afterAll(async () => {
  if (sharedBundle === undefined) return;
  const { dir } = await sharedBundle;
  rmSync(dir, { recursive: true, force: true });
});

test("a packaged persona sets only exported keys and passes the bundled rules", async () => {
  const { schema } = forgeExport();
  const { rules } = await bundledRules();
  const files = readdirSync(PACKAGED_DIRECTORY).filter((name) => name.endsWith(".json")).sort();
  expect(files.length).toBeGreaterThan(0);
  for (const name of files) {
    const file = JSON.parse(readFileSync(join(PACKAGED_DIRECTORY, name), "utf8")) as JsonObject;
    for (const key of Object.keys(file)) expect(Object.keys(schema.properties), `${name} sets ${key}`).toContain(key);
    expect(rules.personaSchema.safeParse(file).success, name).toBe(true);
  }
});

test("the bundled rules answer as the brain's", async () => {
  const { rules } = await bundledRules();
  const nine = ACTIVITIES.filter((activity) => !NEUTRAL_ACTIVITIES.has(activity)).slice(0, 9);
  const neutral = [...NEUTRAL_ACTIVITIES][0];
  const cases: unknown[] = [
    { username: "you", description: "d" },
    { username: "Bob", description: "d", style: "futuristic" },
    { username: "Bob", description: "d", preferences: { loves: "mob_combat", likes: "mob_combat", dislikes: "farming", hates: "trading" } },
    { username: "Bob", description: "d", colour: 1 },
    { username: "Bob", description: "d", preferences: { loves: ["farming"], likes: ["farming"], dislikes: [], hates: [] } },
    { username: "Bob", description: "d", preferences: { loves: nine.slice(0, 4), likes: [], dislikes: [], hates: [] } },
    { username: "Bob", description: "d", preferences: { loves: nine.slice(0, 3), likes: nine.slice(3, 6), dislikes: nine.slice(6, 9), hates: [] } },
    { username: "Bob", description: "d", preferences: { loves: [neutral], likes: [], dislikes: [], hates: [] } },
    { username: "Bob", description: "d", hungryAt: 13 },
    { username: "Bob", description: "d", maxFruitlessExplores: 0 },
    { username: "Bob", description: "d", chatSafety: "no" },
    { username: "Bob", description: "d", skills: ["nope"] },
  ];
  const accepted: unknown[] = [
    { username: "Bob", description: "d", skills: [...SKILL_NAMES] },
    { username: "Bob", description: "d", hungryAt: 0, maxFruitlessExplores: 50, chatSafety: false },
  ];
  for (const input of accepted) {
    expect(personaSchema.safeParse(input).success, JSON.stringify(input)).toBe(true);
    expect(rules.personaSchema.safeParse(input).success, JSON.stringify(input)).toBe(true);
  }
  for (const input of cases) {
    const own = personaSchema.safeParse(input);
    const bundled = rules.personaSchema.safeParse(input);
    expect(bundled.success).toBe(own.success);
    expect(bundled.success).toBe(false);
    const ownMessages = own.error?.issues.map((issue) => [issue.path, issue.message]);
    const bundledMessages = bundled.error?.issues.map((issue: { path: unknown; message: string }) => [issue.path, issue.message]);
    expect(bundledMessages).toEqual(ownMessages);
  }
});

test("the exported username property carries the game's pattern", () => {
  const { schema } = forgeExport();
  const pattern = (schema.properties.username as JsonObject).pattern;
  expect(typeof pattern).toBe("string");
  const regex = new RegExp(pattern as string);
  expect(regex.test("abc")).toBe(true);
  expect(regex.test("a".repeat(16))).toBe(true);
  expect(regex.test("ab")).toBe(false);
  expect(regex.test("a".repeat(17))).toBe(false);
});

test("the export names its commit", () => {
  const exported = forgeExport();
  expect(exported.commit).toMatch(/^[0-9a-f]{40}$/u);
  expect(exported.version === null || exported.version.startsWith("pre-alpha-")).toBe(true);
});

test("the checkout's commit, changes and release tag come from git's three answers", () => {
  const head = { ok: true, out: "a".repeat(40) };
  expect(checkoutStamp(head, { ok: true, out: "" }, { ok: false, out: "" })).toEqual({
    commit: "a".repeat(40),
    dirty: false,
    version: null,
  });
  expect(checkoutStamp(head, { ok: true, out: "M scripts/x.ts" }, { ok: true, out: "pre-alpha-9.9.9" })).toEqual({
    commit: "a".repeat(40),
    dirty: true,
    version: "pre-alpha-9.9.9",
  });
});

test("a failed git command is not exported", () => {
  const head = { ok: true, out: "a".repeat(40) };
  const answered = { ok: true, out: "" };
  expect(() => checkoutStamp(head, { ok: false, out: "" }, answered)).toThrow("[EXPORT_STATUS]");
  expect(() => checkoutStamp({ ok: false, out: "" }, answered, answered)).toThrow("[EXPORT_COMMIT]");
});

test("a git read of the export rewrites no index", () => {
  const dir = mkdtempSync(join(tmpdir(), "forge-export-index-"));
  try {
    // No GIT_ name: a GIT_DIR would point these commands at this repository.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
    const where = { cwd: dir, env };
    expect(git(["init", "-q"], where).ok).toBe(true);
    writeFileSync(join(dir, "f"), "x\n");
    expect(git(["add", "f"], where).ok).toBe(true);
    utimesSync(join(dir, "f"), new Date("2000-01-01"), new Date("2000-01-01"));
    const indexBefore = readFileSync(join(dir, ".git", "index"));
    expect(git(["status", "--porcelain"], where).ok).toBe(true);
    expect(readFileSync(join(dir, ".git", "index")).equals(indexBefore)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the bundle holds no path of this machine", async () => {
  const { dir } = await bundledRules();
  const text = readFileSync(join(dir, "persona-rules.js"), "utf8");
  expect(text).not.toContain("/home/");
  expect(text).not.toContain("/mnt/");
  expect(text).not.toContain("C:\\");
  expect(text).not.toContain("process.env.HOME");
});

test("the bundle names no file", async () => {
  const { dir } = await bundledRules();
  const text = readFileSync(join(dir, "persona-rules.js"), "utf8");
  expect(text.match(/^\/\/ .*$/gmu)).toEqual(["// @bun"]);
  expect(text).not.toContain("../");
});

test("the bundle is the same from any working folder", async () => {
  const { dir } = await bundledRules();
  const other = mkdtempSync(join(tmpdir(), "forge-export-cwd-"));
  try {
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, "forge-export.ts"), "--out", other], {
      cwd: other,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(child.exitCode, child.stderr.toString()).toBe(0);
    expect(readFileSync(join(other, "persona-rules.js"), "utf8")).toBe(readFileSync(join(dir, "persona-rules.js"), "utf8"));
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

/** Builds a bundle from a one-line entry module written to a temporary folder, then runs `use` on the result. */
async function withEntry<T>(prefix: string, line: string, use: (dir: string, entry: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    const entry = join(dir, "entry.ts");
    await Bun.write(entry, line);
    return await use(dir, entry);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the bundle takes all a leaf module exports", async () => {
  const riskScore = join(import.meta.dir, "..", "src", "world", "risk-score.ts");
  const line = `export * from ${JSON.stringify(riskScore)};\n`;
  const names = await withEntry("forge-export-leaf-", line, async (dir, entry) => {
    await buildPersonaRules(join(dir, "rules.js"), entry);
    return Object.keys(await import(pathToFileURL(join(dir, "rules.js")).href)).sort();
  });
  const expected = Object.keys(await import(pathToFileURL(riskScore).href)).sort();
  expect(names).toEqual(expected);
  expect(names).toContain("CAUTION_CURVE_VERSION");
});

test("a name a frozen module lacks is named", async () => {
  const activities = join(import.meta.dir, "..", "brain", "src", "activities.ts");
  const line = `export { NOT_THERE, ALSO_MISSING } from ${JSON.stringify(activities)};\n`;
  const failure = await withEntry("forge-export-missing-", line, (dir, entry) =>
    buildPersonaRules(join(dir, "rules.js"), entry).then(
      () => "built",
      (error: Error) => error.message,
    ),
  );
  expect(failure).toContain("[RULES_BUILD]");
  expect(failure).toContain("NOT_THERE");
  expect(failure).toContain("ALSO_MISSING");
});

test("a bundle over the size limit is refused and writes nothing", async () => {
  await withEntry("forge-export-big-", `export const big = ${JSON.stringify("x".repeat(2_000_001))};\n`, async (dir, entry) => {
    const out = join(dir, "rules.js");
    const failure = await buildPersonaRules(out, entry).then(
      () => "built",
      (error: Error) => error.message,
    );
    expect(failure).toContain("[RULES_TOO_BIG]");
    expect(existsSync(out)).toBe(false);
  });
});
