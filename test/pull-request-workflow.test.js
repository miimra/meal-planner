"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const WORKFLOWS = path.join(ROOT, ".github", "workflows");
const text = fs.readFileSync(path.join(WORKFLOWS, "pull-request.yml"), "utf8");

const allJobs = text
  .slice(text.indexOf("\njobs:") + 1)
  .split(/\n(?=  [A-Za-z_][\w-]*:\n)/)
  .slice(1);

function jobText(name) {
  const jobs = allJobs;
  const job = jobs.find((j) => new RegExp(`^\\s*name: ${name}$`, "m").test(j));
  assert.ok(job, `job ${name} exists`);
  return job;
}

function steps(job) {
  const body = job.slice(job.indexOf("\n    steps:\n") + 1);
  return body.split(/\n(?=      - )/).slice(1);
}

const testJob = jobText("Test");
const buildJob = jobText("Production build");
const testSteps = steps(testJob);
// Inline `run: cmd` or the whole body of a block scalar.
const run = (s) => {
  const lines = s.split("\n");
  const i = lines.findIndex((l) => /^\s*(?:- )?run:/.test(l));
  if (i < 0) return undefined;
  const rest = /run:\s*(.*)$/.exec(lines[i])[1].trim();
  if (!/^[|>][+-]?$/.test(rest)) return rest;
  const body = [];
  for (let j = i + 1; j < lines.length && (/^ {10,}\S/.test(lines[j]) || lines[j].trim() === ""); j++) {
    if (!lines[j].trim().startsWith("#")) body.push(lines[j].trim());
  }
  return body.join("\n").trim();
};
const field = (s, key) => {
  const m = new RegExp(`^\\s+(?:- )?${key}: (.+)$`, "m").exec(s);
  return m && m[1].trim().replace(/^(['"])(.*)\1$/, "$2");
};
const input = (s, key) => {
  const m = new RegExp(`^ {10}${key}: (.+)$`, "m").exec(s);
  return m && m[1].trim();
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
const commands = (r) => (r || "").split(/\n|&&|\|\||;|\|/).map((c) => c.trim()).filter(Boolean);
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
  assert.match(checkout, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  assert.equal(field(checkout, "fetch-depth"), "0");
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
  assert.ok(iQuality >= 0 && iDownload < iQuality);
  assert.equal(unwrap(field(download, "if")), "github.event_name == 'pull_request' && !cancelled()");
  assert.match(download, /^\s+GH_TOKEN: \$\{\{ (github\.token|secrets\.GITHUB_TOKEN) \}\}$/m);
  assert.ok(!field(download, "shell"));
  assert.ok(!download.includes("github.run_id"));
});

// Runs the real download script with a stub `gh` that evaluates the script's own --jq
// expressions with jq against fixture responses and records every call.
function runDownload({ artifacts = [], runs = {}, runArtifacts = {}, downloadFails = [], listFails }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dl-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const log = path.join(dir, "calls.log");
  const fx = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  fx("artifacts.json", {
    artifacts: artifacts.map(({ id, expired = false }) => ({ expired, workflow_run: { id, head_branch: "main" } })),
  });
  for (const [id, r] of Object.entries(runs)) fx(`run-${id}.json`, r);
  for (const [id, list] of Object.entries(runArtifacts)) fx(`runart-${id}.json`, { artifacts: list });
  fs.writeFileSync(
    path.join(bin, "gh"),
    `#!/usr/bin/env bash
echo "$*" >> "${log}"
cd "${dir}"
if [ "$1" = "run" ] && [ "$2" = "download" ]; then
  case " ${downloadFails.join(" ")} " in *" $3 "*) exit 1;; esac
  exit 0
fi
[ "$1" = "api" ] || exit 2
shift
jq_expr=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in --jq) jq_expr="$2"; shift;; --paginate) ;; *) url="$1";; esac
  shift
done
case "$url" in
  "repos/o/r/actions/artifacts?name=coverage-baseline&per_page=100") ${listFails ? "exit 1" : "file=artifacts.json"} ;;
  "repos/o/r/actions/runs/"*"/artifacts?name=coverage-baseline") id="\${url#repos/o/r/actions/runs/}"; file="runart-\${id%%/*}.json" ;;
  "repos/o/r/actions/runs/"*) file="run-\${url#repos/o/r/actions/runs/}.json" ;;
  *) exit 3 ;;
esac
[ -f "$file" ] || exit 4
jq -r "$jq_expr" "$file"
`,
    { mode: 0o755 },
  );
  const r = spawnSync("bash", ["-e", "-c", run(download)], {
    cwd: dir,
    encoding: "utf8",
    env: { PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r" },
  });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [];
  return { status: r.status, calls, downloads: calls.filter((c) => c.startsWith("run download")) };
}

const WF = ".github/workflows/pull-request.yml@refs/heads/main";
const goodRun = (n, extra = {}) => ({ conclusion: "success", event: "push", head_branch: "main", path: WF, run_number: n, ...extra });
const DL = (id) => `run download ${id} --repo o/r --name coverage-baseline --dir quality-baseline`;

test("AC-6.1 download script picks the newest eligible run whatever the artifact order", () => {
  const r = runDownload({
    artifacts: [{ id: 10 }, { id: 20 }, { id: 30 }, { id: 40 }, { id: 50 }, { id: 60 }],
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
});

test("AC-6.1 download script ignores expired artifacts", () => {
  const r = runDownload({ artifacts: [{ id: 10, expired: true }], runs: { 10: goodRun(5) } });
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
  const noSuccess = runDownload({ artifacts: [{ id: 5 }], runs: { 5: goodRun(1, { conclusion: "failure" }) } });
  assert.equal(noSuccess.status, 0);
  assert.deepEqual(noSuccess.downloads, []);
  // A candidate that vanished after discovery falls through to the next one, then to no baseline.
  const gone = runDownload({
    artifacts: [{ id: 5 }, { id: 6 }],
    runs: { 5: goodRun(1), 6: goodRun(2) },
    runArtifacts: { 5: [], 6: [{ expired: true }] },
    downloadFails: [5, 6],
  });
  assert.equal(gone.status, 0);
  assert.deepEqual(gone.downloads, [DL(6), DL(5)]);
  const fallback = runDownload({
    artifacts: [{ id: 5 }, { id: 6 }],
    runs: { 5: goodRun(1), 6: goodRun(2) },
    runArtifacts: { 6: [] },
    downloadFails: [6],
  });
  assert.equal(fallback.status, 0);
  assert.deepEqual(fallback.downloads, [DL(6), DL(5)]);
  // Lookup, run metadata and transfer errors stay fatal.
  assert.notEqual(runDownload({ listFails: true }).status, 0);
  assert.notEqual(runDownload({ artifacts: [{ id: 5 }] }).status, 0);
  const still = runDownload({
    artifacts: [{ id: 5 }],
    runs: { 5: goodRun(1) },
    runArtifacts: { 5: [{ expired: false }] },
    downloadFails: [5],
  });
  assert.notEqual(still.status, 0);
  assert.deepEqual(still.downloads, [DL(5)]);
  const unknown = runDownload({ artifacts: [{ id: 5 }], runs: { 5: goodRun(1) }, downloadFails: [5] });
  assert.notEqual(unknown.status, 0);
});

test("AC-7.2 the quality step does not depend on the download", () => {
  assert.ok(download && iQuality >= 0);
  const cond = field(testSteps[iQuality], "if") || "";
  assert.ok(!/steps|needs|outputs|outcome/.test(cond));
  assert.ok(!/needs/.test(testJob));
  assert.ok(ALWAYS.test(unwrap(cond)) || cond === "");
});

test("AC-8.1 added actions are pinned", () => {
  assert.ok(uploads.length > 0);
  const PINNED = /@([0-9a-f]{40}|v?\d+\.\d+\.\d+)$/;
  const jobId = (job) => /^ {2}([A-Za-z_][\w-]*):/.exec(job)[1];
  const exempt = { test: ["actions/checkout@v4", "actions/setup-node@v4"], build: ["actions/checkout@v4", "actions/setup-node@v4"] };
  for (const job of allJobs) {
    const id = jobId(job);
    const header = job.split("\n    steps:")[0];
    const jobUses = /^ {4}uses: (\S+)/m.exec(header);
    if (jobUses) assert.match(jobUses[1], PINNED);
    steps(job).forEach((s, i) => {
      const u = /uses: (\S+)/.exec(s);
      if (!u) return;
      // Only the original checkout (step 0) and setup-node (step 1) of the two original jobs keep their major tag.
      if (exempt[id] && exempt[id][i] === u[1]) return;
      assert.match(u[1], PINNED);
    });
  }
});

test("AC-8.2 installed tools are pinned", () => {
  const runs = allSteps.map((s) => run(s) || "").join("\n");
  const pips = allSteps.flatMap(pipInstalls);
  assert.ok(pips.length > 0);
  for (const c of pips) assert.equal(c, PIP_CMD);
  for (const c of commands(runs)) {
    assert.ok(!(/^npm\b/.test(c) && /\b(install|i|add)\b/.test(c) && /(^|\s)(-g|--global)(\s|=|$)/.test(c)), c);
  }
  assert.ok(!/\bnpx\b|apt-get install|gh extension install/.test(runs));
  assert.ok(reqLines.length > 0);
  for (const l of reqLines) assert.match(l.trim(), /^[\w.-]+==\d+(\.\d+)*$/);
  assert.match(testJob, /^ {6}POCKETBASE_VERSION: \d+\.\d+\.\d+$/m);
  const versions = [...testJob.matchAll(/python-version: (.+)/g)];
  assert.ok(versions.length > 0);
  for (const m of versions) assert.match(m[1].trim().replace(/["']/g, ""), /^\d+\.\d+\.\d+$/);
});
