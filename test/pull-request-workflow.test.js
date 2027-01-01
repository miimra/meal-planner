"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const WORKFLOWS = path.join(ROOT, ".github", "workflows");
const { FULL_CI, TYPES, fullCiPart } = require("./ci-full-run");
const workflowFile = fs.readFileSync(path.join(WORKFLOWS, "pull-request.yml"), "utf8");
const text = fullCiPart(workflowFile);

test("the full CI runs on request, behind one gate that covers it", () => {
  assert.ok(workflowFile.includes(TYPES));
  for (const job of ["test", "build"]) assert.ok(workflowFile.includes(`\n  ${job}:\n    if: ${FULL_CI}\n`), job);
  const gate = workflowFile.split("\n  gate:\n")[1];
  assert.match(gate, /needs: \[test, build\]/);
  assert.match(gate, /'CI gate' \|\| 'CI gate \(not requested\)'/);
});

// The one entry point that cuts a workflow's text into its jobs; the real file and every mutated copy use it.
const splitJobs = (workflowText) => workflowText
  .slice(workflowText.indexOf("\njobs:") + 1)
  .split(/\n(?=  (?:[A-Za-z_][\w-]*|'[^'\n]+'|"[^"\n]+"):[ \t]*(?:#.*)?\n)/)
  .slice(1);
const allJobs = splitJobs(text);

function jobText(name) {
  const jobs = allJobs;
  const job = jobs.find((j) => new RegExp(`^\\s*name: ${name}$`, "m").test(j));
  assert.ok(job, `job ${name} exists`);
  return job;
}

function steps(job) {
  const at = job.indexOf("\n    steps:");
  if (at < 0) return [];
  const body = job.slice(at + 1);
  return body.split(/\n(?=      - )/).slice(1);
}

const testJob = jobText("Test");
const buildJob = jobText("Production build");
const testSteps = steps(testJob);
// Inline `run: cmd` or the whole body of a block scalar.
const run = (s) => {
  const lines = s.split("\n");
  const i = lines.findIndex((l) => /^(?: {6}- | {8})run:/.test(l));
  if (i < 0) return undefined;
  const rest = /run:\s*(.*)$/.exec(lines[i])[1].trim();
  if (!/^[|>][+-]?$/.test(rest)) return rest;
  const body = [];
  for (let j = i + 1; j < lines.length && (/^ {10,}\S/.test(lines[j]) || lines[j].trim() === ""); j++) {
    if (!lines[j].trim().startsWith("#")) body.push(lines[j].trim());
  }
  return body.join("\n").trim();
};
// The run script exactly as GitHub Actions receives it: only a literal (`|`) block scalar,
// with just the block's own indentation removed. Relative indentation and comment lines stay.
// A folded (`>`) or inline script returns undefined, so a test that runs it fails.
const script = (s) => {
  const lines = s.split("\n");
  const i = lines.findIndex((l) => /^(?: {6}- | {8})run:\s*\|[+-]?\s*$/.test(l));
  if (i < 0) return undefined;
  const block = [];
  for (let j = i + 1; j < lines.length && (/^ {10,}\S/.test(lines[j]) || lines[j].trim() === ""); j++) block.push(lines[j]);
  const first = block.find((l) => l.trim() !== "");
  if (!first) return "";
  const indent = /^ */.exec(first)[0].length;
  return block.map((l) => l.slice(Math.min(indent, /^ */.exec(l)[0].length))).join("\n").replace(/\n+$/, "") + "\n";
};
// Step-level keys only: `- key:` on the marker line or `key:` at the step's own indent.
const field = (s, key) => {
  // A key may be written bare or quoted in YAML.
  const m = new RegExp(`^(?: {6}- | {8})(?:${key}|'${key}'|"${key}"): (.+)$`, "m").exec(s);
  return m && m[1].trim().replace(/^(['"])(.*)\1$/, "$2");
};
// Inputs of the step's own `with:` mapping, never the env or other mappings.
const input = (s, key) => {
  const lines = s.split("\n");
  const start = lines.findIndex((l) => /^(?: {6}- | {8})with:\s*$/.test(l));
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length && /^ {10}\S/.test(lines[i]); i++) {
    const m = new RegExp(`^ {10}${key}: (.+)$`).exec(lines[i]);
    if (m) return m[1].trim();
  }
  return null;
};
const unwrap = (c) => (c || "").replace(/^\$\{\{\s*(.*?)\s*\}\}$/, "$1");
const idx = (pred) => testSteps.findIndex(pred);
const iTest = idx((s) => run(s) === "npm test");
const GATE = "Abaniumbay/quality-gate@latest";
const iGate = idx((s) => field(s, "uses") === GATE);
const pipInstalls = (s) => commands(run(s)).filter((c) => /\bpip3?\b.*\binstall\b/.test(c));
const allSteps = allJobs.flatMap(steps);
const uploads = allSteps.filter((s) => /uses: actions\/upload-artifact@/.test(s));
// Executable commands of a run script: split on newlines and shell separators, so
// text that is only echoed or quoted never counts as a command.
const commands = (r) => (r || "").replace(/\\\n\s*/g, " ").split(/\n|&&|\|\||;|\|/).map((c) => c.trim()).filter(Boolean);
function section(block, key) {
  const m = new RegExp(`\\n  ${key}:\\n((?:    .*\\n?)*)`).exec(block);
  return m && m[1].split("\n").map((l) => l.trim()).filter(Boolean);
}

test("AC-1.1 the quality gate action follows the latest release and runs after npm test", () => {
  assert.equal(testSteps.filter((s) => (field(s, "uses") || "").startsWith("Abaniumbay/quality-gate")).length, 1);
  assert.ok(iTest >= 0);
  assert.ok(iGate > iTest);
  const others = allSteps.map((s) => field(s, "uses")).filter((u) => u && u !== GATE);
  assert.deepEqual([...new Set(others)].sort(), ["actions/checkout@v7.0.1", "actions/setup-node@v7.2.0"]);
});

test("AC-1.1 a comment above the gate line explains following the newest release", () => {
  const lines = workflowFile.split("\n");
  const at = lines.indexOf(`      - uses: ${GATE}`);
  assert.ok(at > 0);
  let from = at;
  while (from > 0 && /^\s*#/.test(lines[from - 1])) from--;
  const comment = lines.slice(from, at).join(" ");
  assert.ok(comment);
  assert.match(comment, /newest/i);
  assert.match(comment, /@v2\.0\.1/);
  assert.match(comment, /one version/i);
});

test("AC-1.2 one workflow file and no quality wiring in the build job", () => {
  assert.deepEqual(fs.readdirSync(WORKFLOWS), ["pull-request.yml"]);
  for (const s of ["quality-gate", "quality-report", "quality-baseline"]) assert.ok(!buildJob.includes(s), s);
});

test("AC-2.1 the quality gate runs after a failed npm test and is skipped only on cancel", () => {
  assert.ok(iGate >= 0);
  assert.equal(unwrap(field(testSteps[iGate], "if")), "!cancelled()");
});

test("AC-2.2 the quality gate is not made non-blocking and the job is not narrowed", () => {
  assert.ok(iGate >= 0);
  assert.ok(!/continue-on-error|\|\| true/.test(testSteps[iGate]));
  assert.ok(!/continue-on-error/.test(testJob.split("\n    steps:")[0]));
  assert.ok(!/^    if:/m.test(testJob));
  assert.ok(workflowFile.includes(`\n  test:\n    if: ${FULL_CI}\n`));
});

test("AC-3.1 no event or ref condition skips the quality gate on a push to main", () => {
  assert.ok(iGate >= 0);
  assert.doesNotMatch(field(testSteps[iGate], "if"), /github\.event_name|github\.ref|push|pull_request/);
});

test("AC-4.1 history for the merge base is available before the quality gate", () => {
  assert.ok(iGate >= 0);
  const checkout = testSteps.find((s) => /uses: actions\/checkout@/.test(s));
  assert.ok(checkout);
  assert.ok(testSteps.indexOf(checkout) < iGate);
  assert.equal(input(checkout, "ref"), "${{ github.event.pull_request.head.sha }}");
  assert.equal(input(checkout, "fetch-depth"), "0");
  assert.equal(field(checkout, "if"), null);
});

test("AC-5.1 triggers on pull_request and push to main only", () => {
  const on = text.slice(text.indexOf("\non:"), text.indexOf("\npermissions:"));
  assert.deepEqual([...on.matchAll(/^  (\S+):$/gm)].map((m) => m[1]).sort(), ["pull_request", "push"]);
  assert.deepEqual(section(on, "push"), ["branches:", "- main"]);
  assert.deepEqual(section(on, "pull_request"), ["branches:", "- main"]);
});

test("AC-6.1 the action uploads the report and the baseline, so the workflow has no upload or download step", () => {
  assert.ok(iGate >= 0);
  assert.deepEqual(uploads, []);
  assert.doesNotMatch(text, /upload-artifact|download-artifact|gh run download|gh api/);
  assert.ok(!text.includes(["coverage", "baseline"].join("-")));
  assert.equal(input(testSteps[iGate], "report-artifact"), null, "the default report artifact is quality-report");
  assert.equal(input(testSteps[iGate], "baseline-artifact"), null, "the default baseline artifact is quality-baseline");
});

test("AC-5.1 permissions are read-only with actions: read", () => {
  const perms = text.slice(text.indexOf("\npermissions:"), text.indexOf("\njobs:"));
  assert.deepEqual(
    perms.split("\n").map((l) => l.trim()).filter(Boolean),
    ["permissions:", "actions: read", "contents: read"],
  );
  // A job-level block would replace the workflow-level permissions.
  for (const j of allJobs) assert.ok(!/^    permissions:/m.test(j.split("\n    steps:")[0]));
});

const PINNED = /@([0-9a-f]{40}|v?\d+\.\d+\.\d+)$/;
// Every `uses:` reference of every job must be pinned to a SHA or an exact release.
function assertActionsPinned(workflowText) {
  // Only block-style YAML is understood; anything else could hide a reference, so it is rejected.
  assert.doesNotMatch(workflowText, /^jobs:[ \t]*[^\s#]/m, "flow-style jobs are not supported");
  let seen = 0;
  for (const job of splitJobs(workflowText)) {
    const header = job.split("\n    steps:")[0];
    assert.doesNotMatch(job, /^ {4}steps:[ \t]*[^\s#]/m, "flow-style steps are not supported");
    const jobUses = /^ {4}(?:uses|'uses'|"uses"):[ \t]*(\S+)/m.exec(header);
    if (jobUses) {
      seen++;
      assert.match(jobUses[1].replace(/^(['"])(.*)\1$/, "$2"), PINNED);
    }
    for (const s of steps(job)) {
      assert.match(s, /^ {6}- (?![{\[])/, "flow-style steps are not supported");
      // The step's own `uses:` key, not a `uses:` that merely appears inside a name or comment.
      const u = field(s, "uses");
      if (!u) continue;
      seen++;
      // Only the shared quality gate may follow the moving `latest` branch.
      if (u.slice(0, u.lastIndexOf("@")) === "Abaniumbay/quality-gate" && u.endsWith("@latest")) continue;
      assert.match(u, PINNED);
    }
  }
  return seen;
}

test("AC-8.1 added actions are pinned", () => {
  assert.equal(assertActionsPinned(text), 5);
});

test("AC-7.2 the pinning check rejects unpinned references, including the former exemptions", () => {
  assert.doesNotThrow(() => assertActionsPinned(text));
  // Each former exemption (checkout and setup-node) is mutated in the Test and in the Production build job separately.
  for (const [jobName, job] of [["Test", testJob], ["Production build", buildJob]]) {
    for (const action of ["checkout", "setup-node"]) {
      const re = new RegExp(`actions/${action}@\\S+`);
      assert.match(job, re, `${jobName} uses actions/${action}`);
      for (const bad of ["v6", "main", "v7", "latest"]) {
        const mutated = text.replace(job, job.replace(re, `actions/${action}@${bad}`));
        assert.notEqual(mutated, text);
        assert.throws(() => assertActionsPinned(mutated), assert.AssertionError, `${jobName} ${action}@${bad}`);
      }
    }
  }
  // The shared action may follow `latest` or an exact release tag; any other moving or partial reference is rejected.
  for (const ok of ["latest", "v2.0.1"]) {
    assert.doesNotThrow(() => assertActionsPinned(text.replace(GATE, `Abaniumbay/quality-gate@${ok}`)), ok);
  }
  for (const bad of ["v1", "main", "v1.1"]) {
    const mutated = text.replace(GATE, `Abaniumbay/quality-gate@${bad}`);
    assert.notEqual(mutated, text);
    assert.throws(() => assertActionsPinned(mutated), assert.AssertionError, bad);
  }
  for (const name of ["Abaniumbay/quality-gate-extra", "Abaniumbay/quality-gate/sub"]) {
    assert.throws(() => assertActionsPinned(text.replace(GATE, `${name}@latest`)), assert.AssertionError, name);
  }
  // A pinned reference in a step name must not stand in for the step's real `uses:`.
  const decoy = text.replace("      - uses: actions/checkout@", "      - name: Checkout uses: actions/checkout@v7.0.1 here\n        uses: actions/checkout@main\n      - uses: actions/checkout@");
  assert.notEqual(decoy, text);
  assert.throws(() => assertActionsPinned(decoy), assert.AssertionError);
  // Flow-style steps and jobs cannot be read, so they are rejected rather than skipped.
  assert.throws(() => assertActionsPinned(text.replace("      - uses: actions/checkout@", "      - { uses: actions/checkout@main }\n      - uses: actions/checkout@")), assert.AssertionError, "flow-style step");
  assert.throws(() => assertActionsPinned(text.replace("\n    steps:\n", "\n    steps: [{ uses: actions/checkout@main }]\n    xsteps:\n")), assert.AssertionError, "flow-style steps");
  for (const key of ["uses", "'uses'", '"uses"']) {
    const reusable = text.replace(testJob, testJob.replace(/^[^\n]*\n/, `$&    ${key}: octo/repo/.github/workflows/w.yml@main\n`));
    assert.notEqual(reusable, text);
    assert.throws(() => assertActionsPinned(reusable), assert.AssertionError, `job ${key}`);
  }
  // A quoted `uses` key is still a reference and must be pinned.
  for (const key of ["'uses'", '"uses"']) {
    const quoted = text.replace("      - uses: actions/checkout@", `      - ${key}: actions/checkout@main\n      - uses: actions/checkout@`);
    assert.notEqual(quoted, text);
    assert.throws(() => assertActionsPinned(quoted), assert.AssertionError, key);
  }
});

test("AC-1.1 both jobs set up Node 26 and no other node-version exists", () => {
  for (const job of [testJob, buildJob]) {
    const nodes = steps(job).filter((s) => (field(s, "uses") || "").startsWith("actions/setup-node@"));
    assert.equal(nodes.length, 1);
    assert.equal(input(nodes[0], "node-version"), "26");
  }
  const all = [...text.matchAll(/node-version: (.+)/g)];
  assert.equal(all.length, 2);
  for (const m of all) assert.equal(m[1].trim(), "26");
});

test("AC-12.1 AC-13.1 PocketBase is installed through the verifying script before npm test and cannot be skipped", () => {
  const install = testSteps.findIndex((s) => field(s, "name") === "Install PocketBase");
  const npmTest = testSteps.findIndex((s) => run(s) === "npm test");
  assert.ok(install >= 0 && npmTest > install);
  const step = testSteps[install];
  assert.equal(field(step, "continue-on-error"), null);
  assert.equal(field(step, "if"), null);
  assert.equal(field(step, "shell"), null, "the default `bash -e` shell");
  const sh = script(step);
  // The verification and extraction live in the shared script; the step only calls it as a plain command
  // and makes the result executable.
  assert.deepEqual(sh.trim().split("\n"), [
    'sh scripts/install-pocketbase.sh "${POCKETBASE_VERSION}" amd64 "$(dirname "$POCKETBASE_BIN")"',
    'chmod +x "$POCKETBASE_BIN"',
  ]);
  assert.doesNotMatch(text, /github\.com\/pocketbase|\bunzip\b|\bcurl .*pocketbase|\|\|/);
  const pinned = /^ARG PB_VERSION=(.*)$/m.exec(fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8"))[1];
  assert.match(testJob, new RegExp(`^ {6}POCKETBASE_VERSION: ${pinned.replace(/\./g, "\\.")}$`, "m"));
  assert.match(testJob, /^ {6}POCKETBASE_BIN: \$\{\{ github\.workspace \}\}\/\.pocketbase\/pocketbase$/m);
});

test("AC-13.2 the Install PocketBase step fails on a mismatching archive and leaves nothing extracted", (t) => {
  const step = testSteps.find((s) => field(s, "name") === "Install PocketBase");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-install-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(ROOT, "scripts"), path.join(dir, "scripts"), { recursive: true });
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  // PATH-level curl stub: serves a fixed archive whose digest is not the pin.
  fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do case "$1" in --output) out="$2"; shift ;; esac; shift; done\ncp "${path.join(ROOT, "test", "fixtures", "pocketbase-download", "fixture.zip")}" "$out"\n`, { mode: 0o755 });
  const pocketbase = path.join(dir, ".pocketbase", "pocketbase");
  const version = /^ARG PB_VERSION=(.*)$/m.exec(fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8"))[1];
  const r = spawnSync("bash", ["-e", "-c", script(step)], {
    cwd: dir, encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, POCKETBASE_VERSION: version, POCKETBASE_BIN: pocketbase },
  });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr, /SHA-256 mismatch/);
  assert.equal(fs.existsSync(pocketbase), false);
});

test("AC-8.2 installed tools are pinned", () => {
  const runs = allSteps.map((s) => run(s) || "").join("\n");
  // AC-25.1: the shared action sets up its own Python, so the workflow has no Python setup or pip install.
  assert.deepEqual(allSteps.flatMap(pipInstalls), []);
  assert.ok(!allSteps.some((s) => /uses: actions\/setup-python@/.test(s)));
  assert.doesNotMatch(text, /python-version/);
  for (const raw of commands(runs)) {
    const c = raw.replace(/^(?:(?:env|sudo|command|exec)(?:\s+(?:-\S+|\w+=\S*))*\s+)+/, "");
    assert.ok(!(/^npm\b/.test(c) && /\b(install|i|add)\b/.test(c) && /(^|\s)(?:(?:-g|--global)(?:\s|=|$)|--location(?:=|\s+)["']?global["']?(?:\s|$))/.test(c)), c);
  }
  assert.ok(!/\bnpx\b|apt-get install|gh extension install/.test(runs));
  assert.match(testJob, /^ {6}POCKETBASE_VERSION: \d+\.\d+\.\d+$/m);
});

test("AC-4.1 no tracked text names the former gate version", () => {
  const former = new RegExp(["v1", "1", "0"].join("\\."));
  const files = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\0")
    .filter((f) => f && !/(^|\/)package-lock\.json$/.test(f) && /\.(js|cjs|mjs|ts|tsx|md|yml|yaml|toml|json|sh)$/.test(f));
  assert.ok(files.length > 10);
  assert.deepEqual(files.filter((f) => former.test(fs.readFileSync(path.join(ROOT, f), "utf8"))), []);
});
