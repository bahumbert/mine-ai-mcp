import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// check-reads: .github/workflows/pr-checks.yml, .github/scripts/*

// The suite runs on a push too, unless an open pull request merges cleanly at the pushed commit: that pull request runs it
// (plan 2027-01-02-full-suite-on-github, Task 2). The gate script answers suite=true or suite=false; the workflow reads it.
const ROOT = resolve(import.meta.dir, "..");
const WORKFLOW = join(ROOT, ".github", "workflows", "pr-checks.yml");
const SCRIPT = join(ROOT, ".github", "scripts", "push-suite-needed.sh");
const SHA = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
const OLDER_SHA = "0000111122223333444455556666777788889999";

type RunCase = {
  event: string;
  branch?: string;
  // One line per gh call, in order: the first is the list of open pull requests, then one per pull request asked.
  responses?: string[];
};
type RunResult = { stdout: string; exitCode: number; calls: string[] };

// A stub gh on PATH: it logs its arguments and prints the next response line; `EXIT:<n>` makes it exit with n.
function runGate(testCase: RunCase): RunResult {
  const folder = mkdtempSync(join(tmpdir(), "pr-checks-gate-"));
  try {
    const shim = join(folder, "shim");
    const callsFile = join(folder, "calls.log");
    const responsesFile = join(folder, "responses.txt");
    mkdirSync(shim);
    writeFileSync(
      join(shim, "gh"),
      [
        "#!/usr/bin/env bash",
        "count=0",
        'if [ -f "$STUB_CALLS" ]; then count=$(wc -l < "$STUB_CALLS"); fi',
        'printf \'%s\\n\' "$*" >> "$STUB_CALLS"',
        'line=$(sed -n "$((count + 1))p" "$STUB_RESPONSES")',
        'case "$line" in EXIT:*) exit "${line#EXIT:}";; esac',
        'printf \'%s\\n\' "$line"',
        "",
      ].join("\n"),
    );
    chmodSync(join(shim, "gh"), 0o755);
    writeFileSync(responsesFile, (testCase.responses ?? []).join("\n") + "\n");

    const result = Bun.spawnSync(["bash", SCRIPT], {
      cwd: ROOT,
      env: {
        ...process.env,
        PATH: `${shim}:${process.env.PATH ?? ""}`,
        GH_TOKEN: "stub-token",
        EVENT: testCase.event,
        REPOSITORY: "example/mine-ai-mcp",
        BRANCH: testCase.branch ?? "claude/x",
        SHA,
        RETRY_SLEEP_S: "0",
        STUB_CALLS: callsFile,
        STUB_RESPONSES: responsesFile,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const calls = existsSync(callsFile) ? readFileSync(callsFile, "utf8").split("\n").filter(Boolean) : [];
    return { stdout: result.stdout.toString().trim(), exitCode: result.exitCode, calls };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test("a pull request run does not ask GitHub and runs the suite", () => {
  const result = runGate({ event: "pull_request" });
  expect({ stdout: result.stdout, exitCode: result.exitCode, calls: result.calls }).toEqual({
    stdout: "suite=true",
    exitCode: 0,
    calls: [],
  });
});

test("a push with no open pull request runs the suite and lists the open pull requests of its branch", () => {
  const result = runGate({ event: "push", responses: [""] });
  expect(result.stdout).toBe("suite=true");
  expect(result.exitCode).toBe(0);
  expect(result.calls).toHaveLength(1);
  expect(result.calls[0]).toContain("state=open&head=example:claude/x");
});

test("a push whose open pull request merges cleanly at this commit leaves the suite to that pull request", () => {
  const result = runGate({ event: "push", responses: ["7", `true ${SHA}`] });
  expect(result.stdout).toBe("suite=false");
  expect(result.exitCode).toBe(0);
});

test("a push whose open pull request has a conflict at this commit runs the suite", () => {
  const result = runGate({ event: "push", responses: ["7", `false ${SHA}`] });
  expect(result.stdout).toBe("suite=true");
  expect(result.exitCode).toBe(0);
});

test("a push asks again while GitHub has not computed the merge, then reads the answer", () => {
  const result = runGate({ event: "push", responses: ["7", `null ${SHA}`, `true ${SHA}`] });
  expect(result.stdout).toBe("suite=false");
  expect(result.calls).toHaveLength(3);
});

test("a push whose merge stays uncomputed after five asks runs the suite", () => {
  const result = runGate({ event: "push", responses: ["7", ...Array(5).fill(`null ${SHA}`)] });
  expect(result.stdout).toBe("suite=true");
  expect(result.exitCode).toBe(0);
  expect(result.calls).toHaveLength(6);
});

test("a push whose pull request answers for an older commit five times runs the suite", () => {
  const result = runGate({ event: "push", responses: ["7", ...Array(5).fill(`true ${OLDER_SHA}`)] });
  expect(result.stdout).toBe("suite=true");
  expect(result.exitCode).toBe(0);
  expect(result.calls).toHaveLength(6);
});

test("a push whose gh call fails runs the suite and exits 0", () => {
  const result = runGate({ event: "push", responses: ["EXIT:1"] });
  expect(result.stdout).toBe("suite=true");
  expect(result.exitCode).toBe(0);
});

// The workflow file: the triggers, the concurrency, the conditions of the jobs and the gate job's inputs.
type Step = { id?: string; name?: string; uses?: string; run?: string; env?: Record<string, string> };
type Job = { "runs-on"?: string; needs?: string | string[]; if?: string; outputs?: Record<string, string>; steps?: Step[] };
type Workflow = {
  on?: Record<string, { branches?: string[] } | null>;
  concurrency?: { group?: string; "cancel-in-progress"?: boolean };
  jobs: Record<string, Job>;
};

const workflow = Bun.YAML.parse(readFileSync(WORKFLOW, "utf8")) as Workflow;

// A condition written as `${{ expression }}` or as a bare expression: the same expression.
const expression = (value: string | undefined) => (value ?? "").replace(/^\$\{\{\s*/u, "").replace(/\s*\}\}$/u, "").trim();

test("the workflow runs on pull requests and on pushes to main and to claude branches", () => {
  expect(Object.keys(workflow.on ?? {}).sort()).toEqual(["pull_request", "push"]);
  expect(workflow.on?.push?.branches).toEqual(["main", "claude/**"]);
});

test("a newer run of the same pull request or branch cancels the older one", () => {
  expect(workflow.concurrency?.group).toBe("pr-checks-${{ github.event.pull_request.number || github.ref }}");
  expect(workflow.concurrency?.["cancel-in-progress"]).toBe(true);
});

test("the size report and the quality gate run on pull requests only", () => {
  expect(expression(workflow.jobs.size?.if)).toBe("github.event_name == 'pull_request'");
  expect(expression(workflow.jobs["quality-gate"]?.if)).toBe("github.event_name == 'pull_request'");
});

test("the suite waits for the gate and runs unless the gate says a pull request holds it", () => {
  expect(workflow.jobs.test?.needs).toEqual(["gate", "size"]);
  expect(expression(workflow.jobs.test?.if)).toBe("!cancelled() && needs.gate.outputs.suite != 'false'");
});

test("the report runs on pull requests only", () => {
  expect(expression(workflow.jobs.report?.if)).toBe("!cancelled() && github.event_name == 'pull_request'");
});

test("the gate job runs the script with its inputs in env, and passes the suite decision on", () => {
  const gate = workflow.jobs.gate;
  expect(gate?.["runs-on"]).toBe("ubuntu-latest");
  expect(gate?.outputs?.suite).toBe("${{ steps.gate.outputs.suite }}");
  const step = gate?.steps?.find((candidate) => candidate.id === "gate");
  expect(step?.run).toBe('bash .github/scripts/push-suite-needed.sh >> "$GITHUB_OUTPUT"');
  expect(step?.env).toEqual({
    GH_TOKEN: "${{ github.token }}",
    EVENT: "${{ github.event_name }}",
    REPOSITORY: "${{ github.repository }}",
    BRANCH: "${{ github.ref_name }}",
    SHA: "${{ github.sha }}",
  });
});

test("the gate's branch name reaches the script through env only, never inside run", () => {
  expect(workflow.jobs.gate).toBeDefined();
  const runs = (workflow.jobs.gate?.steps ?? []).map((step) => step.run ?? "");
  expect(runs.some((run) => run.includes("github.ref_name") || run.includes("github.head_ref"))).toBe(false);
});
