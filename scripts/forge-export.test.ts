import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ADDRESSEE_WORDS, CONSOLE_NAME, personaSchema } from "../brain/src/persona.ts";
import { ACTIVITIES, NEUTRAL_ACTIVITIES } from "../brain/src/activities.ts";
import { STYLES } from "../brain/src/building/styles.ts";
import { buildPersonaRules, forgeExport } from "./forge-export.ts";

type JsonObject = Record<string, unknown>;

const PACKAGED_DIRECTORY = join(import.meta.dir, "..", "packaging", "personas");

function schemaOf(): JsonObject {
  return z.toJSONSchema(personaSchema, { io: "input", unrepresentable: "any" }) as JsonObject;
}

function propertiesOf(node: JsonObject): Record<string, JsonObject> {
  return node.properties as Record<string, JsonObject>;
}

test("each property a file may set is offered or an old form", () => {
  const schema = schemaOf();
  const topLevel = propertiesOf(schema);
  const temperament = propertiesOf(topLevel.temperament as JsonObject);
  const checked: [string, JsonObject][] = [
    ...Object.entries(topLevel).map(([key, property]): [string, JsonObject] => [key, property]),
    ...Object.entries(temperament).map(([key, property]): [string, JsonObject] => [`temperament.${key}`, property]),
  ];
  for (const [path, property] of checked) {
    const described = "description" in property;
    const deprecated = property.deprecated === true;
    const message = `${path}: add .meta({ description, group }) (offered) or .meta({ deprecated: true }) (old form) in brain/src/persona.ts; then the persona forge needs a new \`bun run sync\``;
    expect(described !== deprecated, message).toBe(true);
    if (described && !path.includes(".")) {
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

test("preference slots leave out the neutral activities", () => {
  const { schema } = forgeExport();
  const preferences = schema.properties.preferences as JsonObject;
  const loves = propertiesOf(preferences).loves as JsonObject;
  const values = loves.enum as string[];
  expect(values).toContain("mob_combat");
  expect(values).not.toContain("travelling");
  expect(values).not.toContain("sheltering");
  expect(values).toEqual(ACTIVITIES.filter((activity) => !NEUTRAL_ACTIVITIES.has(activity)));
  expect((schema.properties.style as JsonObject).enum).toEqual([...STYLES.keys()]);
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
  const cases: unknown[] = [
    { username: "you", description: "d" },
    { username: "Bob", description: "d", style: "futuristic" },
    { username: "Bob", description: "d", preferences: { loves: "mob_combat", likes: "mob_combat", dislikes: "farming", hates: "trading" } },
    { username: "Bob", description: "d", colour: 1 },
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
