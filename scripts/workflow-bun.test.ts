import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// check-reads: .github/workflows/*, packaging/manifest.json

// Every workflow that installs Bun takes the version the setup ships (packaging/manifest.json bun.url), through a step
// `bun-pin` that reads it. A literal version or `latest` here runs the suite on another Bun than the PC and the
// shipped runtime (plan 2027-01-02-full-suite-on-github, Task 1).
const ROOT = resolve(import.meta.dir, "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");
const PIN = "${{ steps.bun-pin.outputs.version }}";

type Step = { id?: string; uses?: string; run?: string; with?: Record<string, unknown> };
type Job = { steps?: Step[] };

const manifestBun = /bun-v(\d+\.\d+\.\d+)\//u.exec(
  JSON.parse(readFileSync(join(ROOT, "packaging", "manifest.json"), "utf8")).bun.url,
)?.[1];

const workflowFiles = readdirSync(WORKFLOWS)
  .filter((name) => /\.ya?ml$/u.test(name))
  .map((name) => join(WORKFLOWS, name));

// Every job of every workflow, with its file name for the failure message.
const jobs = workflowFiles.flatMap((file) => {
  const document = Bun.YAML.parse(readFileSync(file, "utf8")) as { jobs?: Record<string, Job> };
  return Object.entries(document.jobs ?? {}).map(([name, job]) => ({ label: `${file}: ${name}`, steps: job.steps ?? [] }));
});

test("every setup-bun step in every workflow takes the version of the bun-pin step before it", () => {
  let setupSteps = 0;
  for (const job of jobs) {
    const setupIndexes = job.steps.flatMap((step, index) => (step.uses?.startsWith("oven-sh/setup-bun@") ? [index] : []));
    for (const setupIndex of setupIndexes) {
      setupSteps++;
      const setup = job.steps[setupIndex] as Step;
      expect({ job: job.label, version: setup.with?.["bun-version"] }).toEqual({ job: job.label, version: PIN });
      const pinIndex = job.steps.findIndex((step) => step.id === "bun-pin");
      expect({ job: job.label, pinHasRun: typeof job.steps[pinIndex]?.run === "string" }).toEqual({
        job: job.label,
        pinHasRun: true,
      });
      expect({ job: job.label, pinBeforeSetup: pinIndex >= 0 && pinIndex < setupIndex }).toEqual({
        job: job.label,
        pinBeforeSetup: true,
      });
      const checkoutIndex = job.steps.findIndex((step) => step.uses?.startsWith("actions/checkout@"));
      expect({ job: job.label, checkoutBeforePin: checkoutIndex >= 0 && checkoutIndex < pinIndex }).toEqual({
        job: job.label,
        checkoutBeforePin: true,
      });
    }
  }
  expect(setupSteps).toBeGreaterThanOrEqual(3);
});

test("the bun-pin step of each job writes the manifest's version to GITHUB_OUTPUT", () => {
  const folder = mkdtempSync(join(tmpdir(), "workflow-bun-"));
  try {
    for (const job of jobs) {
      const pin = job.steps.find((step) => step.id === "bun-pin");
      if (!pin) continue;
      expect({ job: job.label, pinHasRun: typeof pin.run === "string" }).toEqual({ job: job.label, pinHasRun: true });
      const output = join(folder, `output-${jobs.indexOf(job)}.txt`);
      const run = typeof pin.run === "string" ? pin.run : "";
      const result = Bun.spawnSync(["bash", "-c", run], {
        cwd: ROOT,
        env: { ...process.env, GITHUB_OUTPUT: output },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect({ job: job.label, exit: result.exitCode }).toEqual({ job: job.label, exit: 0 });
      expect({ job: job.label, written: readFileSync(output, "utf8") }).toEqual({
        job: job.label,
        written: `version=${manifestBun}\n`,
      });
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
