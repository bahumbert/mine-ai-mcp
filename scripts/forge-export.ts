/**
 * The export the persona forge reads (spec 2026-12-23-persona-forge, part A): the offered persona keys as JSON schema
 * (a top-level key without a description is left out; a key marked old or hidden is left out at any depth), the checkout's commit, changes and
 * release tag, the activity and style lists, the packaged personas, and the bundled persona rules (the same
 * `personaSchema` as the brain, its three lists of actions, activities and styles frozen into literals; a leaf module
 * such as risk-score.ts is bundled as it is).
 *
 * `bun scripts/forge-export.ts` prints the export as JSON; `bun scripts/forge-export.ts --out <dir>` writes
 * `<dir>/export.json` and `<dir>/persona-rules.js`.
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BunPlugin } from "bun";
import { z } from "zod";
import { FEELINGS, personaPreferencesSchema, personaSchema } from "../brain/src/persona.ts";
import { ACTIVITIES, NEUTRAL_ACTIVITIES, describeActivity } from "../brain/src/activities.ts";
import { SKILL_NAMES } from "../brain/src/actions.ts";
import { STYLES } from "../brain/src/building/styles.ts";

export type JsonProperty = Record<string, unknown>;

export interface ForgeExport {
  format: 2;
  commit: string;
  dirty: boolean;
  version: string | null;
  schema: { type: "object"; properties: Record<string, JsonProperty>; required: string[]; additionalProperties: false };
  activities: { id: string; words: string }[];
  styles: { id: string; description: string }[];
  personas: Record<string, unknown>[];
}

const ROOT = resolve(import.meta.dir, "..");
const PERSONAS_DIRECTORY = join(ROOT, "packaging", "personas");
const PERSONA_RULES_ENTRY = join(ROOT, "brain", "src", "persona.ts");
const RULES_LIMIT_BYTES = 2_000_000;

/**
 * The three modules whose values the bundle carries as literals, built from the values the real modules export: they
 * import the runtime, which the bundle must not carry. A leaf module (no import of the runtime) is bundled as it is.
 */
const FROZEN: ReadonlyMap<string, string> = new Map([
  [join(ROOT, "brain", "src", "actions.ts"), `export const SKILL_NAMES = ${JSON.stringify(SKILL_NAMES)};\n`],
  [
    join(ROOT, "brain", "src", "activities.ts"),
    `export const ACTIVITIES = ${JSON.stringify(ACTIVITIES)};\nexport const NEUTRAL_ACTIVITIES = new Set(${JSON.stringify([...NEUTRAL_ACTIVITIES])});\n`,
  ],
  [join(ROOT, "brain", "src", "building", "styles.ts"), `export const STYLES = new Map(${JSON.stringify([...STYLES])});\n`],
]);

const frozen: BunPlugin = {
  name: "frozen",
  setup(build) {
    build.onLoad({ filter: /\/(actions|activities|styles)\.ts$/u }, (args) => {
      const contents = FROZEN.get(resolve(args.path));
      return contents === undefined ? undefined : { contents, loader: "js" };
    });
  },
};

/** The answer of one git command: `ok` is false when it failed (it is never thrown), `out` is its trimmed stdout. */
export interface GitAnswer {
  ok: boolean;
  out: string;
}

/**
 * Runs `git --no-optional-locks <args>` in `where.cwd` with `where.env` (this process's when absent). The flag keeps a
 * read from rewriting `.git/index`; a failed command is answered with ok: false, never thrown.
 */
export function git(args: string[], where: { cwd: string; env?: Record<string, string | undefined> } = { cwd: ROOT }): GitAnswer {
  const result = Bun.spawnSync(["git", "--no-optional-locks", ...args], {
    cwd: where.cwd,
    env: where.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return { ok: result.exitCode === 0, out: result.stdout.toString().trim() };
}

/**
 * The checkout's fields of the export from git's three answers: the head's commit, the status of the exported folders
 * (any output is a change), the release tag. A failed head or status throws: a failed read is not a clean checkout.
 */
export function checkoutStamp(head: GitAnswer, status: GitAnswer, tag: GitAnswer): { commit: string; dirty: boolean; version: string | null } {
  if (!head.ok) throw new Error("[EXPORT_COMMIT] git rev-parse HEAD failed");
  if (!status.ok) throw new Error("[EXPORT_STATUS] git status failed");
  return { commit: head.out, dirty: status.out !== "", version: tag.ok ? tag.out : null };
}

/** The one test of a hidden key: marked old (`deprecated`) or not offered by the forge (`forge: false`). */
function isHidden(property: JsonProperty): boolean {
  return property.deprecated === true || property.forge === false;
}

/**
 * The offered keys: the top-level ones with a description and not hidden, and inside each of them, at any depth, no
 * hidden child (its name also leaves that object's `required`). Every other member of a property is copied as it is.
 */
export function offeredProperties(all: Record<string, JsonProperty>): Record<string, JsonProperty> {
  const offered: Record<string, JsonProperty> = {};
  for (const [key, property] of Object.entries(all)) {
    if ("description" in property && !isHidden(property)) offered[key] = withoutHiddenChildren(property);
  }
  return offered;
}

/** A copy of the property without its hidden children, at any depth (see offeredProperties). */
function withoutHiddenChildren(property: JsonProperty): JsonProperty {
  const children = property.properties as Record<string, JsonProperty> | undefined;
  if (children === undefined) return property;
  const kept: Record<string, JsonProperty> = {};
  for (const [key, child] of Object.entries(children)) {
    if (isHidden(child)) continue;
    kept[key] = withoutHiddenChildren(child);
  }
  const copy: JsonProperty = { ...property, properties: kept };
  if (Array.isArray(property.required)) {
    copy.required = (property.required as string[]).filter((name) => kept[name] !== undefined);
  }
  return copy;
}

/**
 * The export's schema: the offered keys of the persona schema (see offeredProperties), the lists the export owns set
 * explicitly.
 */
function offeredSchema(): ForgeExport["schema"] {
  const full = z.toJSONSchema(personaSchema, { io: "input", unrepresentable: "any" }) as {
    properties: Record<string, JsonProperty>;
    required?: string[];
  };
  const properties = offeredProperties(full.properties);
  const offered = Object.keys(properties);
  const preferences = properties.preferences as { properties: Record<string, JsonProperty> };
  const slotValues = ACTIVITIES.filter((activity) => !NEUTRAL_ACTIVITIES.has(activity));
  for (const slot of FEELINGS) {
    const list = (preferences.properties[slot] as { anyOf?: JsonProperty[] }).anyOf?.find((branch) => branch.type === "array") as
      | { maxItems?: number }
      | undefined;
    if (list?.maxItems === undefined) throw new Error(`[EXPORT_PREFERENCES] the ${slot} slot has no list branch with a maxItems`);
    preferences.properties[slot] = { type: "array", items: { type: "string", enum: slotValues }, maxItems: list.maxItems };
  }
  properties.style = { ...properties.style, type: "string", enum: [...STYLES.keys()] };
  return {
    type: "object",
    properties,
    required: (full.required ?? []).filter((key) => offered.includes(key)),
    additionalProperties: false,
  };
}

/** The packaged personas as the brain reads them: each feeling a list, and no `preferences` when all four are empty. */
function packagedPersonas(): Record<string, unknown>[] {
  return readdirSync(PERSONAS_DIRECTORY)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => {
      const file = JSON.parse(readFileSync(join(PERSONAS_DIRECTORY, name), "utf8")) as Record<string, unknown>;
      const preferences = personaPreferencesSchema.parse(file.preferences);
      const persona: Record<string, unknown> = { ...file, preferences };
      if (preferences === undefined) delete persona.preferences;
      return persona;
    });
}

/** The whole export: the offered schema, the lists, the packaged personas and the checkout's stamp (see checkoutStamp). */
export function forgeExport(): ForgeExport {
  const stamp = checkoutStamp(
    git(["rev-parse", "HEAD"]),
    git(["status", "--porcelain", "--", "brain", "src", "packaging/personas", "scripts"]),
    git(["describe", "--tags", "--exact-match", "--match", "pre-alpha-*"]),
  );
  return {
    format: 2,
    ...stamp,
    schema: offeredSchema(),
    activities: ACTIVITIES.map((id) => ({ id, words: describeActivity(id) })),
    styles: [...STYLES].map(([id, style]) => ({ id, description: style.description })),
    personas: packagedPersonas(),
  };
}

/** The messages of a failed build: Bun throws an error holding `errors`, a failed result holds `logs`. */
function buildMessages(source: unknown): string {
  const record = source as { errors?: unknown[]; logs?: unknown[]; message?: string };
  const items = record.errors ?? record.logs ?? [];
  const messages = items.map((item) => (item as { message?: string }).message ?? String(item));
  return messages.length > 0 ? messages.join("; ") : String(record.message ?? source);
}

/** Bundles the brain's persona rules (or the given entry) into one file, the three lists frozen (see FROZEN). */
export async function buildPersonaRules(outFile: string, entrypoint = PERSONA_RULES_ENTRY): Promise<void> {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    target: "bun",
    format: "esm",
    plugins: [frozen],
    minify: { whitespace: true },
  }).catch((error: unknown) => {
    throw new Error(`[RULES_BUILD] ${buildMessages(error)}`);
  });
  if (!result.success) throw new Error(`[RULES_BUILD] ${buildMessages(result)}`);
  const text = await result.outputs[0]!.text();
  if (Buffer.byteLength(text) > RULES_LIMIT_BYTES) {
    throw new Error(`[RULES_TOO_BIG] the bundled rules are over ${RULES_LIMIT_BYTES} bytes`);
  }
  writeFileSync(outFile, text);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const outIndex = args.indexOf("--out");
  if (outIndex === -1) {
    console.log(JSON.stringify(forgeExport(), null, 2));
  } else {
    const dir = args[outIndex + 1];
    if (dir === undefined) throw new Error("--out needs a folder");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "export.json"), `${JSON.stringify(forgeExport(), null, 2)}\n`);
    await buildPersonaRules(join(dir, "persona-rules.js"));
  }
}
