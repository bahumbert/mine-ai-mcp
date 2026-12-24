/**
 * Git and fixture repositories of the verdict store's tests: git run without the caller's GIT_* variables (a fixture
 * never touches the repository the tests run in), and a repository of files in a temporary folder.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** The environment without the GIT_* variables: under a git hook they would point the children at the outer repository. */
export function withoutGit(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of Object.keys(copy)) if (name.startsWith("GIT_")) delete copy[name];
  return copy;
}

/** Runs git in `root` without the caller's GIT_* variables; throws with its stderr when it fails. `timeoutMs` turns a hang into that throw. */
export function gitIn(root: string, args: readonly string[], timeoutMs?: number): void {
  const done = Bun.spawnSync(["git", ...args], { cwd: root, env: withoutGit(process.env), stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
  if (done.exitedDueToTimeout) throw new Error(`git ${args.join(" ")} ran past ${timeoutMs} ms`);
  if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr.toString()}`);
}

/**
 * A fixture repository in a new temporary folder named `prefix`: `git init -q` and the `files` (path -> text), with no
 * commit (each caller commits as its test needs). The caller removes the folder; when `git init` or a write throws, the
 * folder is removed here first, so a failed fixture leaves nothing behind.
 */
export function fixtureRepo(prefix: string, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    gitIn(root, ["init", "-q"]);
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return root;
}
