import { afterEach, expect, test } from "bun:test";
import { chmodSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { auditId, linkedModule } from "./verdict-audit-id.ts";
import { ctimeOf, inputsOf, keyFormat, keyOf, setsRetry, workDone } from "./verdict-key.ts";
import { treeInputs, type Tree } from "./verdict-tree.ts";
import { baseFiles, DECLARED_FILES, keyFor, MARK, nestedRepo, removeRepos, repo, RUNTIME, TEST, testSource, TRACE_FILES, write } from "./test-support/verdict-fixture.ts";

const GLOBALS = ["bun.lock", "patches/x.patch", "bunfig.toml", "package.json", "tsconfig.json", "scripts/tsconfig.json", ".env.test", ".env"];

afterEach(() => removeRepos());

test("the key changes with the test's own content", () => {
  const root = repo(baseFiles());
  const before = keyFor(root);
  write(root, TEST, testSource(`const extra = 1;`));
  expect(keyFor(root)).not.toBe(before);
});

test("the key changes with a file two imports away", () => {
  const root = repo(baseFiles());
  const before = keyFor(root);
  write(root, "src/deep.ts", `export const deep = 1; // changed\n`);
  expect(keyFor(root)).not.toBe(before);
});

test("the key changes with a worker file a URL in an imported module names", () => {
  const files = { ...baseFiles(), "src/worker.ts": "export const w = 1;\n" };
  files["src/mod.ts"] = `import { deep } from "./deep.ts";\nexport const value: number = deep;\nexport const worker = new URL("./worker.ts", import.meta.url);\n`;
  const root = repo(files);
  const before = keyFor(root);
  write(root, "src/worker.ts", "export const w = 2;\n");
  expect(keyFor(root)).not.toBe(before);
});

test("the key changes with a file the test names in a string path", () => {
  const files = { ...baseFiles(), "src/probe.ts": "export const p = 1;\n" };
  files[TEST] = testSource(`const probe = "./probe.ts";`);
  const root = repo(files);
  const before = keyFor(root);
  write(root, "src/probe.ts", "export const p = 2;\n");
  expect(keyFor(root)).not.toBe(before);
});

test("the key changes when a declared data file is edited, then when one is added", () => {
  const files = { ...baseFiles(), "src/reader.ts": `// ${MARK}: data/*.yaml\nexport const rows = 1;\n`, "data/a.yaml": "a: 1\n" };
  files[TEST] = testSource(`import "./reader.ts";`);
  const root = repo(files);
  const before = keyFor(root);
  write(root, "data/a.yaml", "a: 2\n");
  const edited = keyFor(root);
  expect(edited).not.toBe(before);
  write(root, "data/b.yaml", "b: 1\n");
  expect(keyFor(root)).not.toBe(edited);
});

test("the key changes when a declared data file is made executable, then again when it is made 644", () => {
  const root = repo(DECLARED_FILES);
  const before = keyFor(root);
  chmodSync(join(root, "data/a.yaml"), 0o755);
  const executable = keyFor(root);
  expect(executable).not.toBe(before);
  chmodSync(join(root, "data/a.yaml"), 0o644);
  expect(keyFor(root)).toBe(before);
});

test("the key changes when a declared data file with a non-ASCII name is edited", () => {
  const files = { ...baseFiles(), "src/reader.ts": `// ${MARK}: data/*.yaml\nexport const rows = 1;\n`, "data/a.yaml": "a: 1\n", "data/é.yaml": "b: 1\n" };
  files[TEST] = testSource(`import "./reader.ts";`);
  const root = repo(files);
  const before = keyFor(root);
  write(root, "data/é.yaml", "b: 2\n");
  expect(keyFor(root)).not.toBe(before);
});

test.each([
  ["an array in [test]", `[test]\npreload = ["./src/preload.ts"]\n`],
  ["a string in [test]", `[test]\npreload = "./src/preload.ts"\n`],
  ["a top-level string", `preload = "./src/preload.ts"\n`],
])("the key changes with the preload file given as %s", (_form, bunfig) => {
  const files = { ...baseFiles(), "bunfig.toml": bunfig, "src/preload.ts": "export const pre = 1;\n" };
  const root = repo(files);
  const before = keyFor(root);
  write(root, "src/preload.ts", "export const pre = 2;\n");
  expect(keyFor(root)).not.toBe(before);
});

test.each(GLOBALS)("the key changes with the global input %s", (file) => {
  const root = repo(baseFiles());
  const before = keyFor(root);
  write(root, file, "changed\n");
  expect(keyFor(root)).not.toBe(before);
});

test("the key changes with the Bun version", () => {
  const root = repo(baseFiles());
  expect(keyFor(root, {}, [], "1.3.1")).not.toBe(keyFor(root, {}, [], "1.3.0"));
});

test.each([
  ["env.X", `const flag = process.env.MINE_FLAG;`, "MINE_FLAG"],
  ['env?.["X"] (a two-letter name, not a literal)', `const other = process.env?.["CI"];`, "CI"],
  ["a variable named by a constant", `const name = "CONST_FLAG";`, "CONST_FLAG"],
  ["a variable matching a prefix the test names", `const prefix = "MINE_";`, "MINE_ZED"],
])("the key changes with a variable read by %s", (_form, source, name) => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(source));
  expect(keyFor(root, { [name]: "1" })).not.toBe(keyFor(root, { [name]: "2" }));
});

test("an unset variable and an empty one give different keys", () => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(`const flag = process.env.MINE_FLAG;`));
  expect(keyFor(root, {})).not.toBe(keyFor(root, { MINE_FLAG: "" }));
});

test("a path in the test's source changes the key when the path appears", () => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(`const sample = "data/new.json";`));
  const before = keyFor(root);
  write(root, "data/new.json", "{}\n");
  expect(keyFor(root)).not.toBe(before);
});

test("a path after a slash outside strings on the same line still changes the key when it appears", () => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(`const r = ["a", /x/, "data/new.json"];`));
  const before = keyFor(root);
  write(root, "data/new.json", "{}\n");
  expect(keyFor(root)).not.toBe(before);
});

test.each([
  ["a destructured PROBE_MODE of process.env", `const { PROBE_MODE } = process.env;`, "PROBE_MODE"],
  ["a destructured key renamed, with a rest element, of env", `const { MINE_AI_X: trace, ...rest } = env;`, "MINE_AI_X"],
  ["a two-letter destructured key of process.env", `const { AB: v } = process.env;`, "AB"],
  ["a destructured key with a default", `const { PROBE_MODE = "x" } = process.env;`, "PROBE_MODE"],
  ["a destructured key of Bun.env", `const { PROBE_MODE } = Bun.env;`, "PROBE_MODE"],
  ["a destructured key of import.meta.env", `const { PROBE_MODE } = import.meta.env;`, "PROBE_MODE"],
  ["a line comment above a key in a multi-line destructuring", `const {\n  // the mode\n  PROBE_MODE,\n} = process.env;`, "PROBE_MODE"],
  ["a trailing comment after the key before it", `const {\n  AB, // first\n  PROBE_MODE,\n} = process.env;`, "PROBE_MODE"],
  ["a block comment inside the braces", `const { /* mode */ PROBE_MODE } = process.env;`, "PROBE_MODE"],
  ["a template default holding a brace", "const { PROBE_URL = `x${1}`, PROBE_MODE } = process.env;", "PROBE_MODE"],
  ["a multi-line type annotation", `const { PROBE_MODE }: {\n  PROBE_MODE?: string;\n} = process.env;`, "PROBE_MODE"],
])("the key changes with a variable read by destructuring: %s", (_form, source, name) => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(source));
  expect(keyFor(root, { [name]: "1" })).not.toBe(keyFor(root, { [name]: "2" }));
});

test("a path joined from a folder and '..' segments changes the key when the file appears", () => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(`const sample = join(import.meta.dir, "..", "data", "opt.json");`));
  const before = keyFor(root);
  write(root, "data/opt.json", "{}\n");
  expect(keyFor(root)).not.toBe(before);
});

test.each([
  ["a line comment between two arguments", `const sample = join(import.meta.dir, "..", "data", // the data folder\n  "opt.json");`],
  ["a block comment before an argument", `const sample = join(import.meta.dir, "..", "data", /* folder */ "opt.json");`],
  ["an apostrophe in a line comment", `const sample = join(import.meta.dir, "..", "data", // the test's folder\n  "opt.json");`],
])("a path joined across a comment changes the key when the file appears: %s", (_form, source) => {
  const root = repo(baseFiles());
  write(root, "data/.keep", "");
  write(root, TEST, testSource(source));
  const before = keyFor(root);
  write(root, "data/opt.json", "{}\n");
  expect(keyFor(root)).not.toBe(before);
});

test("the same literal in three imported modules changes the key when a file appears in one of their folders", () => {
  const reader = `import { existsSync } from "node:fs";\nexport const has = existsSync("data.json");\n`;
  const files = {
    ...baseFiles(),
    "src/a/r.ts": reader,
    "src/b/r.ts": reader,
    "src/c/r.ts": reader,
    "src/a/data.json": "{}\n",
  };
  files[TEST] = testSource(`import "./a/r.ts";\nimport "./b/r.ts";\nimport "./c/r.ts";`);
  const root = repo(files);
  const before = keyFor(root);
  write(root, "src/b/data.json", "{}\n");
  expect(keyFor(root)).not.toBe(before);
});

test("a path joined over three lines with path.dirname changes the key when the file appears", () => {
  const root = repo(baseFiles());
  write(
    root,
    TEST,
    testSource(`const sample = path.join(\n  path.dirname(fileURLToPath(import.meta.url)),\n  "..", "data", "opt.json",\n);`),
  );
  const before = keyFor(root);
  write(root, "data/opt.json", "{}\n");
  expect(keyFor(root)).not.toBe(before);
});

test.each([
  ["join(dir, \"opt.json\")", `const sample = join(dir, "opt.json");`],
  ["existsSync(\"opt.json\")", `const sample = existsSync("opt.json");`],
])("a file named by %s changes the key when it appears", (_form, source) => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(source));
  const before = keyFor(root);
  write(root, "opt.json", "{}\n");
  expect(keyFor(root)).not.toBe(before);
});

test("a file an imported module checks with existsSync changes the key when it appears", () => {
  const files = {
    ...baseFiles(),
    "src/reader.ts": `import { existsSync } from "node:fs";\nexport const has = existsSync("data/opt.json");\n`,
  };
  files[TEST] = testSource(`import "./reader.ts";`);
  const root = repo(files);
  const before = keyFor(root);
  write(root, "data/opt.json", "{}\n");
  expect(keyFor(root)).not.toBe(before);
});

test("the same path literal in an imported module with no file API leaves the key unchanged", () => {
  const files = { ...baseFiles(), "src/plain.ts": `export const sample = "data/opt.json";\n` };
  files[TEST] = testSource(`import "./plain.ts";`);
  const root = repo(files);
  const before = keyFor(root);
  write(root, "data/opt.json", "{}\n");
  expect(keyFor(root)).toBe(before);
});

test.each([
  ["under '.tmp'", ".tmp/x.json", "root"],
  ["that leaves the root", "../../outside.json", "parent"],
])("a path %s in the test leaves the key unchanged when the file appears", (_label, literal, where) => {
  const { root, parent } = nestedRepo(baseFiles());
  write(root, TEST, testSource(`const sample = "${literal}";`));
  const before = keyFor(root);
  write(where === "root" ? root : parent, literal.replace(/^(\.\.\/)+/, ""), "{}\n");
  expect(keyFor(root)).toBe(before);
});

test("a path resolved from the test's folder changes the key when it appears", () => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(`const sample = "data/new.json";`));
  const before = keyFor(root);
  write(root, "src/data/new.json", "{}\n");
  expect(keyFor(root)).not.toBe(before);
});

test("a file added to a listed folder changes the key", () => {
  const root = repo(baseFiles());
  const before = keyFor(root, {}, ["src/listed"]);
  write(root, "src/listed/a.txt", "a\n");
  const withOne = keyFor(root, {}, ["src/listed"]);
  expect(withOne).not.toBe(before);
  write(root, "src/listed/b.txt", "b\n");
  expect(keyFor(root, {}, ["src/listed"])).not.toBe(withOne);
});

test("an unrelated file, a type-only import and a variable the test does not read leave the key unchanged", () => {
  const root = repo(baseFiles());
  const before = keyFor(root, { UNREAD_VAR: "1" });
  write(root, "docs/notes.md", "changed\n");
  write(root, "src/unrelated.ts", "export const unrelated = 2;\n");
  write(root, "src/types.ts", "export type Shape = { a: number; b: number };\n");
  expect(keyFor(root, { UNREAD_VAR: "2" })).toBe(before);
});

test("a test importing an unresolved path has no key", () => {
  const root = repo(baseFiles());
  write(root, TEST, testSource(`import "./missing.ts";`));
  expect(keyOf(treeInputs(root), TEST, {}, [], RUNTIME)).toBeNull();
  expect(inputsOf(treeInputs(root), TEST).storable).toBe(false);
});

test("a test that is not in the tree has no key", () => {
  const root = repo(baseFiles());
  expect(keyOf(treeInputs(root), "src/absent.test.ts", {}, [], RUNTIME)).toBeNull();
});

test.each([
  ["a declared glob matching no file", { "src/reader.ts": `// ${MARK}: data/none/*.json\nexport const rows = 1;\n`, [TEST]: testSource(`import "./reader.ts";`) }],
  ["a closure file that does not parse", { "src/deep.ts": "export const deep = ;\n" }],
  ["a malformed declaration", { "src/deep.ts": `// ${MARK}: ../outside/*.json\nexport const deep = 1;\n` }],
  ["a relative import into a missing node_modules file", { ".gitignore": "node_modules\n", [TEST]: testSource(`import "../node_modules/pkg/absent.ts";`) }],
])("%s has no key", (_name, overlay) => {
  const root = repo({ ...baseFiles(), ...overlay });
  expect(keyOf(treeInputs(root), TEST, {}, [], RUNTIME)).toBeNull();
});

test("deleting x.ts beside x/index.ts changes the resolution and the key", () => {
  const files = { ...baseFiles(), "src/x.ts": "export const x = 'file';\n", "src/x/index.ts": "export const x = 'index';\n" };
  files[TEST] = testSource(`import { x } from "./x";`);
  const root = repo(files);
  const before = keyFor(root);
  unlinkSync(join(root, "src/x.ts"));
  expect(keyFor(root)).not.toBe(before);
});

test("two tests keyed on one tree each get their own inputs", () => {
  const root = repo({ ...baseFiles(), "src/other.test.ts": `import { b } from "./b.ts";\n`, "src/b.ts": "export const b = 1;\n" });
  const tree = treeInputs(root);
  expect(inputsOf(tree, TEST).files).toContain("src/mod.ts");
  const other = inputsOf(tree, "src/other.test.ts").files;
  expect(other).toContain("src/b.ts");
  expect(other).not.toContain("src/mod.ts");
});

test("the key format does not change with the trace module scripts/reads-watch.ts", () => {
  const root = repo({ ...baseFiles(), ...TRACE_FILES });
  const before = keyFormat(treeInputs(root));
  write(root, "scripts/reads-watch.ts", "export const changed = 2;\n");
  expect(keyFormat(treeInputs(root))).toBe(before);
});

test.each([
  "scripts/verdict-key.ts",
  "scripts/verdict-source-reads.ts",
  "scripts/verdict-tree.ts",
  "scripts/verdict-audit-id.ts",
  "scripts/verdict-decide.ts",
  "scripts/verdict-finish.ts",
  "scripts/verdict-unpass.ts",
  "scripts/verdict-report.ts",
])(
  "the key format changes with the key module %s",
  (module) => {
    const root = repo({ ...baseFiles(), [module]: "export const part = 1;\n" });
    const before = keyFormat(treeInputs(root));
    write(root, module, "export const part = 2;\n");
    expect(keyFormat(treeInputs(root))).not.toBe(before);
  },
);

test("the base key of a test is its key with no listed folder, whatever folders its audit lists", () => {
  const root = repo({ ...baseFiles(), "src/listed/x.txt": "1\n" });
  const listed = keyOf(treeInputs(root), TEST, {}, ["src/listed"], RUNTIME);
  const plain = keyOf(treeInputs(root), TEST, {}, [], RUNTIME);
  expect(listed).not.toBeNull();
  expect(plain).not.toBeNull();
  expect(listed?.key).not.toBe(plain?.key);
  expect(listed?.base).toBe(plain?.key);
});

/** Two tests that share a reader module (`node:fs`, so `auditId` hashes it) and a test-support helper, in one tree. */
const SHARED_TESTS = ["src/a.test.ts", "src/b.test.ts"];
const HELPER = "src/test-support/helper.ts";

function sharedTree(): Tree {
  const root = repo({
    "src/a.test.ts": `import { read } from "./reader.ts";\nimport { helper } from "./test-support/helper.ts";\nexport const a = [read, helper];\n`,
    "src/b.test.ts": `import { read } from "./reader.ts";\nimport { helper } from "./test-support/helper.ts";\nexport const b = [read, helper];\n`,
    "src/reader.ts": `import { readFileSync } from "node:fs";\n\nexport const read = (path: string): string => readFileSync(path, "utf8");\n`,
    [HELPER]: `export const helper: number = 1;\n`,
    "data/one.json": "{}\n",
    "package.json": `{"name":"fixture"}\n`,
    "bunfig.toml": "[test]\n",
  });
  return treeInputs(root);
}

/** Asks what an audit, a key, a retry check, a refusal's link check and its clock check ask, for both tests and the folder. */
function askAll(tree: Tree): void {
  for (const test of SHARED_TESTS) {
    auditId(tree, test, {});
    keyOf(tree, test, {}, ["data"], RUNTIME);
    linkedModule(tree, test);
    setsRetry(tree, test);
    ctimeOf(tree, test);
  }
  setsRetry(tree, HELPER);
  ctimeOf(tree, "data");
}

// The counts written out: each file or folder is computed once, however many questions ask it.
// digest: both tests, the reader, the helper, bunfig.toml and package.json (what the audits and the keys hash)
// fileApi: the reader and the helper (the closure files that are not a test)
// listing: data (one folder) · retry: both tests and the helper · ctime: both tests and data
// realPath: the root, both tests, the reader and the helper

test("a tree computes each file's and folder's facts once: the first round's counts are as listed, and a second round computes nothing", () => {
  const tree = sharedTree();
  askAll(tree);
  const once = workDone(tree);
  askAll(tree);
  expect(workDone(tree)).toEqual(once);
  expect(once).toEqual({ digest: 6, fileApi: 2, listing: 1, retry: 3, ctime: 3, realPath: 5, literals: 3 });
});
