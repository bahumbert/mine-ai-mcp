import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// The pull request report of .github/workflows/pr-checks.yml: tokscan's tables and the comment built from them.
const SCRIPTS = resolve(import.meta.dir, "../.github/scripts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function folder(): string {
  const root = mkdtempSync(join(tmpdir(), "pr-report-"));
  roots.push(root);
  return root;
}

/** Runs a command in `root`, away from any repository the caller's git variables name; its output, or a failure with it. */
function run(root: string, command: string[], env: Record<string, string> = {}): string {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  const done = Bun.spawnSync(command, { cwd: root, env: { ...inherited, ...env }, stdout: "pipe", stderr: "pipe" });
  if (done.exitCode !== 0) throw new Error(`${command.join(" ")}: ${done.stderr.toString()}`);
  return done.stdout.toString();
}

function write(root: string, path: string, lines: number): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), Array.from({ length: lines }, (_, index) => `${path} line ${index}\n`).join(""));
}

function scan(root: string, ...args: string[]): { markdown: string; json: any } {
  run(root, ["python3", join(SCRIPTS, "tokscan.py"), ".", "--no-home", "--no-init", ...args, "--markdown", "out.md", "--json", "out.json"]);
  return { markdown: readFileSync(join(root, "out.md"), "utf8"), json: JSON.parse(readFileSync(join(root, "out.json"), "utf8")) };
}

/** A repository whose last commit and working tree differ: a file grown, one new, one removed, one renamed as it was. */
function changedRepository(): string {
  const root = folder();
  write(root, "src/deep/grown.ts", 1000);
  write(root, "src/removed.ts", 20);
  write(root, "docs/old-name.md", 40);
  run(root, ["git", "init", "-q"]);
  run(root, ["git", "add", "-A"]);
  run(root, ["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "before"]);
  write(root, "src/deep/grown.ts", 1500);
  write(root, "tests/new.test.ts", 60);
  run(root, ["git", "rm", "-q", "src/removed.ts"]);
  run(root, ["git", "mv", "docs/old-name.md", "docs/new-name.md"]);
  run(root, ["git", "add", "-A"]);
  return root;
}

test("a comparison shows the lines as it shows the tokens: the total, each folder, the files that changed most", () => {
  const { markdown, json } = scan(changedRepository(), "--compare", "HEAD");
  expect(markdown).toContain("**1,600 lines** vs `HEAD`: +540 (+50.94%), was 1,060.");
  expect(markdown).toContain(
    [
      "| Folder (lines) | Before | After | Delta |",
      "|---|--:|--:|--:|",
      "| `src/deep/` | 1,000 | 1,500 | +500 |",
      "| `src/` | 1,020 | 1,500 | +480 |",
      "| `tests/` | 0 | 60 | +60 |",
    ].join("\n"),
  );
  expect(markdown).toContain(
    ["<details><summary>Top file changes (lines)</summary>", "", "- `src/deep/grown.ts` +500 (modified)", "- `tests/new.test.ts` +60 (new)", "- `src/removed.ts` -20 (removed)", "", "</details>"].join("\n"),
  );
  expect(json.comparison.lines).toMatchObject({ before: 1060, after: 1600, delta: 540 });
  expect(json.comparison).toMatchObject({ files_added: 1, files_removed: 1, files_changed: 3 });
});

test("a report with no comparison gives each folder's lines beside its tokens", () => {
  const { markdown } = scan(changedRepository());
  expect(markdown).toMatch(/\*\*[\d,]+ tokens\*\*, \*\*1,600 lines\*\* in 3 files/);
  expect(markdown).toMatch(/\| `docs\/` \| [\d,]+ \| 40 \|/);
});

function comment(root: string): string {
  return run(root, ["bash", join(SCRIPTS, "post-pr-report.sh"), "owner/repository", "7", "The tests are running."], { REPORT_DRY_RUN: "1" });
}

test("the comment is posted before the tests with the token report, and again with their coverage", () => {
  const root = folder();
  writeFileSync(join(root, "tokscan.md"), "TOKENS AND LINES\n");
  const early = comment(root);
  expect(early).toStartWith("<!-- pr-checks-report -->\n## PR report\nTOKENS AND LINES\n");
  expect(early).toEndWith("### Coverage (bun test --coverage)\nThe tests are running.\n");
  mkdirSync(join(root, "coverage"));
  writeFileSync(join(root, "coverage/summary.md"), "| 25.0 % |\n");
  const late = comment(root);
  expect(late).toEndWith("### Coverage (bun test --coverage)\n| 25.0 % |\n");
  expect(late).not.toContain("The tests are running.");
});

/** Posts with a fake `gh` first on the path, which logs its arguments and answers the comment lookup with `lookup` (a shell line). */
function post(lookup: string): { exitCode: number; calls: string[] } {
  const root = folder();
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${root}/calls.log"\ncase "$*" in *--paginate*) ${lookup};; esac\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, REPORT_DRY_RUN: "" };
  const { exitCode } = Bun.spawnSync(["bash", join(SCRIPTS, "post-pr-report.sh"), "owner/repository", "7", "No coverage data."], { cwd: root, env, stderr: "pipe" });
  return { exitCode, calls: readFileSync(join(root, "calls.log"), "utf8").trimEnd().split("\n").slice(1) };
}

test("the comment goes over the pull request's first report, or is a new one when there is none", () => {
  expect(post("printf '11\\n22\\n'")).toEqual({ exitCode: 0, calls: ["api -X PATCH repos/owner/repository/issues/comments/11 -F body=@report.md"] });
  expect(post(":")).toEqual({ exitCode: 0, calls: ["pr comment 7 --repo owner/repository --body-file report.md"] });
});

test("a failed lookup of the earlier comment fails the step and posts nothing", () => {
  const { exitCode, calls } = post("exit 1");
  expect(exitCode).not.toBe(0);
  expect(calls).toEqual([]);
});

test("a comment with no token report says so", () => {
  expect(comment(folder())).toContain("## PR report\nNo token report.\n");
});
