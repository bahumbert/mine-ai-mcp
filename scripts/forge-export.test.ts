import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ADDRESSEE_WORDS, CONSOLE_NAME, FEELINGS, personaPreferencesSchema, personaSchema } from "../brain/src/persona.ts";
import { ACTIVITIES, NEUTRAL_ACTIVITIES } from "../brain/src/activities.ts";
import { HUNGRY_AT_DEFAULT } from "../brain/src/agent/hunger-watch.ts";
import { STYLES } from "../brain/src/building/styles.ts";
import { buildPersonaRules, forgeExport, offeredProperties } from "./forge-export.ts";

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
  const schema = schemaOf();
  const topLevel = propertiesOf(schema);
  const temperament = propertiesOf(topLevel.temperament as JsonObject);
  const checked: [string, JsonObject][] = [
    ...Object.entries(topLevel).map(([key, property]): [string, JsonObject] => [key, property]),
    ...Object.entries(temperament).map(([key, property]): [string, JsonObject] => [`temperament.${key}`, property]),
  ];
  for (const [path, property] of checked) {
    const marks = [
      "description" in property,
      property.deprecated === true,
      property.forge === false,
    ].filter(Boolean).length;
    const message = `${path}: add exactly one .meta of brain/src/persona.ts: { description, group } (offered), { deprecated: true } (old form) or { forge: false } (current, not offered by the forge); then run bun run sync`;
    expect(marks, message).toBe(1);
    if ("description" in property && !path.includes(".")) {
      expect(typeof property.group, message).toBe("string");
    }
  }
});

test("the export offers the keys that carry a description and no deprecated mark", () => {
  const { schema } = forgeExport();
  const topLevel = propertiesOf(schemaOf());
  const offered = Object.keys(topLevel).filter((key) => "description" in topLevel[key]! && topLevel[key]!.deprecated !== true);
  expect(Object.keys(schema.properties).sort()).toEqual(offered.sort());
});

test("the export holds no list of persona names of its own", async () => {
  const source = readFileSync(join(import.meta.dir, "forge-export.ts"), "utf8");
  expect(source).not.toMatch(/\[[^\]]*"(username|loves)"[^\]]*\]/u);
});

test("the skills help sentence says what the list does", () => {
  const { schema } = forgeExport();
  expect((schema.properties.skills as JsonObject).description).toBe("The only things its body may do. Choose none to allow everything.");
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

test("the habits are offered in a group of their own, chatSafety is not", () => {
  const { schema } = forgeExport();
  const grouped = Object.keys(schema.properties).filter((key) => (schema.properties[key] as JsonObject).group === "Habits");
  expect(grouped).toEqual(["hungryAt", "maxFruitlessExplores"]);
  expect(Object.keys(schema.properties)).not.toContain("chatSafety");
});

test("only the habits are not drawn", () => {
  const { schema } = forgeExport();
  expect(undrawnIn(schema as unknown as JsonObject)).toEqual(["hungryAt", "maxFruitlessExplores"]);
});

test("a habit's sentence states the schema's bounds and the brain's default", () => {
  const { schema } = forgeExport();
  const defaults: Record<string, number> = {
    hungryAt: HUNGRY_AT_DEFAULT,
    maxFruitlessExplores: personaSchema.parse({ username: "Bob", description: "d" }).settings.maxFruitlessExplores,
  };
  for (const key of ["hungryAt", "maxFruitlessExplores"]) {
    const property = schema.properties[key] as JsonObject;
    expect(property.description as string, key).toContain(`From ${property.minimum} to ${property.maximum}, and ${defaults[key]} when left empty.`);
  }
});

test("the export is format 2 and has no boldness list", () => {
  const exported = forgeExport();
  expect(exported.format).toBe(2);
  expect("boldness" in exported).toBe(false);
  expect(exported.schema.properties.boldness).toBeDefined();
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
  const cases: unknown[] = [
    { username: "you", description: "d" },
    { username: "Bob", description: "d", style: "futuristic" },
    { username: "Bob", description: "d", preferences: { loves: "mob_combat", likes: "mob_combat", dislikes: "farming", hates: "trading" } },
    { username: "Bob", description: "d", colour: 1 },
    { username: "Bob", description: "d", preferences: { loves: ["farming"], likes: ["farming"], dislikes: [], hates: [] } },
    { username: "Bob", description: "d", preferences: { loves: nine.slice(0, 4), likes: [], dislikes: [], hates: [] } },
    { username: "Bob", description: "d", preferences: { loves: nine.slice(0, 3), likes: nine.slice(3, 6), dislikes: nine.slice(6, 9), hates: [] } },
    { username: "Bob", description: "d", hungryAt: 13 },
    { username: "Bob", description: "d", maxFruitlessExplores: 0 },
    { username: "Bob", description: "d", chatSafety: "no" },
  ];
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

test("the username pattern is the schema's", () => {
  const { schema, usernamePattern } = forgeExport();
  expect(usernamePattern).toBe((schema.properties.username as JsonObject).pattern as string);
  const pattern = new RegExp(usernamePattern);
  expect(pattern.test("abc")).toBe(true);
  expect(pattern.test("a".repeat(16))).toBe(true);
  expect(pattern.test("ab")).toBe(false);
  expect(pattern.test("a".repeat(17))).toBe(false);
});

test("the export names its commit", () => {
  const exported = forgeExport();
  expect(exported.commit).toMatch(/^[0-9a-f]{40}$/u);
  expect(exported.version === null || exported.version.startsWith("pre-alpha-")).toBe(true);
  expect(exported.refusedNames).toEqual([...ADDRESSEE_WORDS, CONSOLE_NAME]);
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

test("a nested old or hidden key is not offered, and a word-or-number key is copied whole", () => {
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
  const line = `export { CAUTION_CURVE_VERSION } from ${JSON.stringify(riskScore)};\n`;
  const exported = await withEntry("forge-export-leaf-", line, async (dir, entry) => {
    await buildPersonaRules(join(dir, "rules.js"), entry);
    return (await import(pathToFileURL(join(dir, "rules.js")).href)).CAUTION_CURVE_VERSION;
  });
  expect(exported).toBe("overworld-v1");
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

