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
const ALWAYS = /^(always\(\)|!cancelled\(\))$/;
const idx = (pred) => testSteps.findIndex(pred);
const iTest = idx((s) => run(s) === "npm test");
const iQuality = idx((s) => run(s) === "npm run quality");
const allSteps = allJobs.flatMap(steps);
const uploads = allSteps.filter((s) => /uses: actions\/upload-artifact@/.test(s));
const testUploads = testSteps.filter((s) => /uses: actions\/upload-artifact@/.test(s));
const upload = (name) => testUploads.find((s) => input(s, "name") === name);
const download = testSteps.find((s) => /gh run download/.test(run(s) || ""));
const iDownload = testSteps.indexOf(download);
// Executable commands of a run script: split on newlines and shell separators, so
// text that is only echoed or quoted never counts as a command.
const commands = (r) => (r || "").replace(/\\\n\s*/g, " ").split(/\n|&&|\|\||;|\|/).map((c) => c.trim()).filter(Boolean);
const PIP_CMD = "python -m pip install -r quality/requirements.txt";
// Any command that mentions pip and install, with or without options before the subcommand.
const pipInstalls = (s) => commands(run(s)).filter((c) => /\bpip3?\b.*\binstall\b/.test(c));
const runsAlways = (s) => {
  const cond = field(s, "if");
  return cond === null || ALWAYS.test(unwrap(cond));
};
const requirements = fs.readFileSync(path.join(ROOT, "quality", "requirements.txt"), "utf8");
const reqLines = requirements.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));

function section(block, key) {
  const m = new RegExp(`\\n  ${key}:\\n((?:    .*\\n?)*)`).exec(block);
  return m && m[1].split("\n").map((l) => l.trim()).filter(Boolean);
}

test("AC-1.1 quality step runs after npm test in the Test job", () => {
  assert.ok(iTest >= 0);
  assert.ok(iQuality > iTest);
});

test("AC-1.2 one workflow file and no quality wiring in the build job", () => {
  assert.deepEqual(fs.readdirSync(WORKFLOWS), ["pull-request.yml"]);
  for (const s of ["npm run quality", "quality-report", "coverage-baseline"]) {
    assert.ok(!buildJob.includes(s), s);
  }
});

test("AC-2.1 quality-report.json is produced and uploaded with if always()", () => {
  assert.ok(iQuality >= 0);
  const s = upload("quality-report");
  assert.ok(s);
  assert.equal(input(s, "path"), "quality-report.json");
  assert.match(unwrap(field(s, "if")), /^always\(\)$/);
  assert.ok(testSteps.indexOf(s) > iQuality);
  // The report-producing path must also survive a failed npm test.
  const python = idx((x) => /uses: actions\/setup-python@/.test(x));
  const pip = idx((x) => pipInstalls(x).length > 0);
  for (const i of [python, pip, iQuality]) {
    assert.ok(i >= 0);
    assert.match(unwrap(field(testSteps[i], "if")), ALWAYS);
  }
});

test("AC-2.2 quality-report upload is not narrowed", () => {
  const s = upload("quality-report");
  assert.ok(s);
  assert.ok(!/continue-on-error/.test(s));
  assert.ok(!/^    if:/m.test(testJob));
  assert.equal(unwrap(field(s, "if")), "always()");
});

test("AC-3.1 quality failure fails the job", () => {
  assert.ok(iQuality >= 0);
  assert.equal(run(testSteps[iQuality]), "npm run quality");
  const bad = /continue-on-error|\|\| true|\|\| exit 0|set \+e|; true/;
  assert.ok(!bad.test(testSteps[iQuality]));
  assert.ok(!/continue-on-error/.test(testJob.split("\n    steps:")[0]));
});

test("AC-3.2 quality step is not skipped on pull requests", () => {
  assert.ok(iQuality >= 0);
  const cond = field(testSteps[iQuality], "if");
  if (cond !== null) assert.match(unwrap(cond), ALWAYS);
});

test("AC-4.1 lizard is installed from the pinned requirements file", () => {
  assert.ok(iQuality >= 0);
  // Every pip install is the one pinned requirements install, as a standalone step.
  for (const s of testSteps) for (const c of pipInstalls(s)) assert.equal(c, PIP_CMD);
  const first = idx((s) => run(s) === PIP_CMD);
  assert.ok(first >= 0 && first < iQuality);
  assert.ok(runsAlways(testSteps[first]));
  assert.ok(reqLines.some((l) => /^lizard==\d+(\.\d+)+$/.test(l.trim())));
});

test("AC-4.2 history for the merge base is available", () => {
  assert.ok(iQuality >= 0);
  const checkout = testSteps.find((s) => /uses: actions\/checkout@/.test(s));
  assert.ok(checkout);
  // The full-history checkout has to run before quality reads origin/main.
  assert.ok(testSteps.indexOf(checkout) < iQuality);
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

test("AC-5.2 coverage baseline is uploaded on push only", () => {
  assert.ok(iTest >= 0);
  const s = upload("coverage-baseline");
  assert.ok(s);
  assert.equal(input(s, "path"), "lcov.info");
  assert.ok(testSteps.indexOf(s) > iTest);
  assert.equal(unwrap(field(s, "if")), "github.event_name == 'push'");
});

test("AC-5.3 exactly two uploads with unique names and paths", () => {
  const pairs = uploads.map((s) => `${input(s, "name")}=${input(s, "path")}`).sort();
  assert.deepEqual(pairs, ["coverage-baseline=lcov.info", "quality-report=quality-report.json"]);
});

test("AC-6.1 baseline is downloaded from the latest successful main run", () => {
  assert.ok(download);
  // A folded scalar would join the script's lines; it must be a literal block.
  assert.equal(typeof script(download), "string");
  assert.ok(iQuality >= 0 && iDownload < iQuality);
  assert.equal(unwrap(field(download, "if")), "github.event_name == 'pull_request' && !cancelled()");
  assert.match(download, /^\s+GH_TOKEN: \$\{\{ (github\.token|secrets\.GITHUB_TOKEN) \}\}$/m);
  assert.ok(!field(download, "shell"));
  // The download must land in the repository root, where the coverage check reads it.
  assert.ok(!field(download, "working-directory"));
  assert.ok(!/^\s+working-directory:|^\s*defaults:/m.test(text));
  assert.ok(!download.includes("github.run_id"));
});

// Runs the real download script from a repository-root working directory with a stub `gh`
// that serves fixture responses (no jq needed; the script filters with node) and records
// every call. Without --paginate and --slurp the artifact list returns its first page only.
function runDownload({ pages = [[]], runs = {}, runArtifacts = {}, downloadFails = [], listFails, goneRuns = [], goneRecheck = [] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dl-"));
  const bin = path.join(dir, "bin");
  const cwd = path.join(dir, "repo");
  fs.mkdirSync(bin);
  fs.mkdirSync(cwd);
  const fix = path.join(dir, "fix");
  fs.mkdirSync(fix);
  const log = path.join(dir, "calls.log");
  const fx = (name, value) => fs.writeFileSync(path.join(fix, name), JSON.stringify(value));
  const wrap = (list) => ({
    artifacts: list.map(({ id, expired = false }) => ({ expired, workflow_run: { id, head_branch: "main" } })),
  });
  fx("pages.json", pages.map(wrap));
  fx("page1.json", wrap(pages[0]));
  for (const [id, r] of Object.entries(runs)) fx(`run-${id}.json`, r);
  for (const [id, list] of Object.entries(runArtifacts)) fx(`runart-${id}.json`, { artifacts: list });
  fs.writeFileSync(
    path.join(bin, "gh"),
    `#!/usr/bin/env bash
echo "$*" >> "${log}"
fix="${fix}"
gone() { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
if [ "$1" = "run" ] && [ "$2" = "download" ]; then
  case " ${downloadFails.join(" ")} " in *" $3 "*) echo "download failed" >&2; exit 1;; esac
  while [ $# -gt 0 ]; do [ "$1" = "--dir" ] && target="$2"; shift; done
  mkdir -p "$target" && echo "TN:" > "$target/lcov.info"
  exit 0
fi
[ "$1" = "api" ] || exit 2
shift
url=""; paginate=""; slurp=""
while [ $# -gt 0 ]; do
  case "$1" in --paginate) paginate=1;; --slurp) slurp=1;; --jq) exit 6;; *) url="$1";; esac
  shift
done
case "$url" in
  "repos/o/r/actions/artifacts?name=coverage-baseline&per_page=100")
    ${listFails ? "exit 1" : ""}
    if [ -n "$paginate" ] && [ -n "$slurp" ]; then cat "$fix/pages.json"
    elif [ -z "$paginate" ]; then cat "$fix/page1.json"
    else exit 5; fi
    exit 0 ;;
  "repos/o/r/actions/runs/"*"/artifacts?name=coverage-baseline")
    id="\${url#repos/o/r/actions/runs/}"; id="\${id%%/*}"
    case " ${goneRecheck.join(" ")} " in *" $id "*) gone;; esac
    file="$fix/runart-$id.json" ;;
  "repos/o/r/actions/runs/"*)
    id="\${url#repos/o/r/actions/runs/}"
    case " ${goneRuns.join(" ")} " in *" $id "*) gone;; esac
    file="$fix/run-$id.json" ;;
  *) exit 3 ;;
esac
[ -f "$file" ] || exit 4
cat "$file"
`,
    { mode: 0o755 },
  );
  const r = spawnSync("bash", ["-e", "-c", script(download)], {
    cwd,
    encoding: "utf8",
    env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, GITHUB_REPOSITORY: "o/r" },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
  return {
    status: r.status,
    calls,
    downloads: calls.filter((c) => c.startsWith("run download")),
    landed: fs.existsSync(path.join(cwd, "quality-baseline", "lcov.info")),
  };
}

const WF = ".github/workflows/pull-request.yml@refs/heads/main";
const goodRun = (n, extra = {}) => ({ conclusion: "success", event: "push", head_branch: "main", path: WF, run_number: n, ...extra });
const DL = (id) => `run download ${id} --repo o/r --name coverage-baseline --dir quality-baseline`;
const arts = (...ids) => ids.map((id) => ({ id }));

test("AC-6.1 download script picks the newest eligible run whatever the artifact order", () => {
  const r = runDownload({
    pages: [arts(10, 20, 30, 40, 50, 60)],
    runs: {
      10: goodRun(5),
      20: goodRun(6),
      30: goodRun(9, { path: ".github/workflows/other.yml@refs/heads/main" }),
      40: goodRun(8, { conclusion: "failure" }),
      50: goodRun(7, { event: "pull_request" }),
      60: goodRun(10, { head_branch: "feature" }),
    },
  });
  assert.equal(r.status, 0);
  assert.deepEqual(r.downloads, [DL(20)]);
  // The artifact lands in quality-baseline/lcov.info under the repository root.
  assert.ok(r.landed);
});

test("AC-6.1 download script walks every page of retained artifacts", () => {
  const r = runDownload({
    pages: [arts(10), arts(20)],
    runs: { 10: goodRun(1), 20: goodRun(2) },
  });
  assert.equal(r.status, 0);
  assert.deepEqual(r.downloads, [DL(20)]);
});

test("AC-6.1 download script ignores expired artifacts", () => {
  const r = runDownload({ pages: [[{ id: 10, expired: true }]], runs: { 10: goodRun(5) } });
  assert.equal(r.status, 0);
  assert.deepEqual(r.downloads, []);
});

test("AC-6.2 permissions are read-only with actions: read", () => {
  const perms = text.slice(text.indexOf("\npermissions:"), text.indexOf("\njobs:"));
  assert.deepEqual(
    perms.split("\n").map((l) => l.trim()).filter(Boolean),
    ["permissions:", "actions: read", "contents: read"],
  );
  // A job-level block would replace the workflow-level permissions.
  for (const j of allJobs) assert.ok(!/^    permissions:/m.test(j.split("\n    steps:")[0]));
});

test("AC-7.1 a missing baseline does not fail the job, real errors do", () => {
  assert.ok(download);
  assert.ok(!/continue-on-error/.test(download));
  const none = runDownload({});
  assert.equal(none.status, 0);
  assert.deepEqual(none.downloads, []);
  const noSuccess = runDownload({ pages: [arts(5)], runs: { 5: goodRun(1, { conclusion: "failure" }) } });
  assert.equal(noSuccess.status, 0);
  assert.deepEqual(noSuccess.downloads, []);
  // A candidate that vanished after discovery falls through to the next one, then to no baseline.
  const gone = runDownload({
    pages: [arts(5, 6)],
    runs: { 5: goodRun(1), 6: goodRun(2) },
    runArtifacts: { 5: [], 6: [{ expired: true }] },
    downloadFails: [5, 6],
  });
  assert.equal(gone.status, 0);
  assert.deepEqual(gone.downloads, [DL(6), DL(5)]);
  const fallback = runDownload({
    pages: [arts(5, 6)],
    runs: { 5: goodRun(1), 6: goodRun(2) },
    runArtifacts: { 6: [] },
    downloadFails: [6],
  });
  assert.equal(fallback.status, 0);
  assert.deepEqual(fallback.downloads, [DL(6), DL(5)]);
  // A source run deleted before its metadata lookup is skipped.
  const goneMeta = runDownload({ pages: [arts(5, 6)], runs: { 5: goodRun(1) }, goneRuns: [6] });
  assert.equal(goneMeta.status, 0);
  assert.deepEqual(goneMeta.downloads, [DL(5)]);
  const onlyGoneMeta = runDownload({ pages: [arts(5)], goneRuns: [5] });
  assert.equal(onlyGoneMeta.status, 0);
  assert.deepEqual(onlyGoneMeta.downloads, []);
  // A source run deleted after a failed transfer is skipped.
  const goneRecheck = runDownload({
    pages: [arts(5, 6)],
    runs: { 5: goodRun(1), 6: goodRun(2) },
    downloadFails: [6],
    goneRecheck: [6],
  });
  assert.equal(goneRecheck.status, 0);
  assert.deepEqual(goneRecheck.downloads, [DL(6), DL(5)]);
  const onlyGoneRecheck = runDownload({ pages: [arts(5)], runs: { 5: goodRun(1) }, downloadFails: [5], goneRecheck: [5] });
  assert.equal(onlyGoneRecheck.status, 0);
  // Lookup, run metadata and transfer errors stay fatal.
  assert.notEqual(runDownload({ listFails: true }).status, 0);
  assert.notEqual(runDownload({ pages: [arts(5)] }).status, 0);
  const still = runDownload({
    pages: [arts(5)],
    runs: { 5: goodRun(1) },
    runArtifacts: { 5: [{ expired: false }] },
    downloadFails: [5],
  });
  assert.notEqual(still.status, 0);
  assert.deepEqual(still.downloads, [DL(5)]);
  const unknown = runDownload({ pages: [arts(5)], runs: { 5: goodRun(1) }, downloadFails: [5] });
  assert.notEqual(unknown.status, 0);
});

test("AC-7.2 the quality step does not depend on the download", () => {
  assert.ok(download && iQuality >= 0);
  const cond = field(testSteps[iQuality], "if") || "";
  assert.ok(!/steps|needs|outputs|outcome/.test(cond));
  assert.ok(!/needs/.test(testJob));
  assert.ok(ALWAYS.test(unwrap(cond)) || cond === "");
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
      assert.match(u, PINNED);
    }
  }
  return seen;
}

test("AC-8.1 added actions are pinned", () => {
  assert.ok(uploads.length > 0);
  assert.equal(assertActionsPinned(text), 7);
});

test("AC-7.2 the pinning check rejects unpinned references, including the former exemptions", () => {
  assert.doesNotThrow(() => assertActionsPinned(text));
  // Each former exemption (checkout and setup-node) is mutated in the Test and in the Production build job separately.
  for (const [jobName, job] of [["Test", testJob], ["Production build", buildJob]]) {
    for (const action of ["checkout", "setup-node"]) {
      const re = new RegExp(`actions/${action}@\\S+`);
      assert.match(job, re, `${jobName} uses actions/${action}`);
      for (const bad of ["v6", "main", "v7"]) {
        const mutated = text.replace(job, job.replace(re, `actions/${action}@${bad}`));
        assert.notEqual(mutated, text);
        assert.throws(() => assertActionsPinned(mutated), assert.AssertionError, `${jobName} ${action}@${bad}`);
      }
    }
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

test("AC-3.1 the Test job sets up Python 3.15.3 exactly", () => {
  const py = testSteps.filter((s) => (field(s, "uses") || "").startsWith("actions/setup-python@"));
  assert.equal(py.length, 1);
  assert.equal(input(py[0], "python-version").replace(/["']/g, ""), "3.15.3");
  const all = [...text.matchAll(/python-version: (.+)/g)];
  assert.equal(all.length, 1);
  assert.equal(all[0][1].trim().replace(/["']/g, ""), "3.15.3");
});

test("AC-3.1 AC-12.1 AC-13.1 PocketBase is installed through the verifying script before npm test and cannot be skipped", () => {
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
  const pips = allSteps.flatMap(pipInstalls);
  assert.ok(pips.length > 0);
  for (const c of pips) assert.equal(c, PIP_CMD);
  for (const raw of commands(runs)) {
    const c = raw.replace(/^(?:(?:env|sudo|command|exec)(?:\s+(?:-\S+|\w+=\S*))*\s+)+/, "");
    assert.ok(!(/^npm\b/.test(c) && /\b(install|i|add)\b/.test(c) && /(^|\s)(?:(?:-g|--global)(?:\s|=|$)|--location(?:=|\s+)["']?global["']?(?:\s|$))/.test(c)), c);
  }
  assert.ok(!/\bnpx\b|apt-get install|gh extension install/.test(runs));
  assert.ok(reqLines.length > 0);
  for (const l of reqLines) assert.match(l.trim(), /^[\w.-]+==\d+(\.\d+)*$/);
  assert.match(testJob, /^ {6}POCKETBASE_VERSION: \d+\.\d+\.\d+$/m);
  const versions = [...testJob.matchAll(/python-version: (.+)/g)];
  assert.ok(versions.length > 0);
  for (const m of versions) assert.match(m[1].trim().replace(/["']/g, ""), /^\d+\.\d+\.\d+$/);
});
