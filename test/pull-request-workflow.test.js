"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const WORKFLOWS = path.join(ROOT, ".github", "workflows");
const text = fs.readFileSync(path.join(WORKFLOWS, "pull-request.yml"), "utf8");

function jobText(name) {
  const jobs = text.slice(text.indexOf("\njobs:") + 1).split(/\n(?=  [a-z][\w-]*:\n)/);
  const job = jobs.find((j) => new RegExp(`^\\s*name: ${name}$`, "m").test(j));
  assert.ok(job, `job ${name} exists`);
  return job;
}

function steps(job) {
  const body = job.slice(job.indexOf("\n    steps:\n") + 1);
  return body
    .split(/\n(?=      - )/)
    .slice(1)
    .map((s) => s.replace(/^      - /, "      - "));
}

const testJob = jobText("Test");
const buildJob = jobText("Production build");
const testSteps = steps(testJob);
const run = (s) => (/^\s*(?:- )?run: (.+)$/m.exec(s) || [])[1];
const field = (s, key) => {
  const m = new RegExp(`^\\s+(?:- )?${key}: (.+)$`, "m").exec(s);
  return m && m[1].trim().replace(/^(['"])(.*)\1$/, "$2");
};
const input = (s, key) => {
  const m = new RegExp(`^ {10}${key}: (.+)$`, "m").exec(s);
  return m && m[1].trim();
};
const idx = (pred) => testSteps.findIndex(pred);
const iTest = idx((s) => run(s) === "npm test");
const iQuality = idx((s) => run(s) === "npm run quality");
const uploads = testSteps.filter((s) => /uses: actions\/upload-artifact@/.test(s));
const upload = (name) => uploads.find((s) => input(s, "name") === name);
const download = testSteps.find((s) => /coverage-baseline/.test(s) && !/upload-artifact/.test(s));
const iDownload = testSteps.indexOf(download);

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

test("AC-2.1 quality-report.json is uploaded with if always()", () => {
  const s = upload("quality-report");
  assert.ok(s);
  assert.equal(input(s, "path"), "quality-report.json");
  assert.match(field(s, "if"), /^(\$\{\{ always\(\) \}\}|always\(\))$/);
  assert.ok(testSteps.indexOf(s) > iQuality);
});

test("AC-2.2 quality-report upload is not narrowed", () => {
  const s = upload("quality-report");
  assert.ok(s);
  assert.ok(!/continue-on-error/.test(s));
  assert.ok(!/^    if:/m.test(testJob));
  assert.match(field(s, "if"), /^(\$\{\{ always\(\) \}\}|always\(\))$/);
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
  if (cond !== null) {
    assert.match(cond, /pull_request/);
    assert.ok(!/!=\s*'pull_request'/.test(cond));
    assert.notEqual(cond, "false");
  }
});

test("AC-4.1 lizard is installed from the pinned requirements file", () => {
  const i = idx((s) => /pip3? install|-m pip install/.test(run(s) || ""));
  assert.ok(i >= 0);
  assert.ok(i < iQuality);
  for (const s of testSteps) {
    const r = run(s) || "";
    if (/pip3? install|-m pip install/.test(r)) assert.match(r, /-r quality\/requirements\.txt/);
  }
});

test("AC-4.2 history for the merge base is available", () => {
  assert.ok(iQuality >= 0);
  const checkout = testSteps.find((s) => /uses: actions\/checkout@/.test(s));
  assert.match(checkout, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  const full =
    field(checkout, "fetch-depth") === "0" ||
    testSteps.slice(0, iQuality).some((s) => /git fetch/.test(run(s) || "") && /--unshallow|--depth=\d{4,}/.test(s));
  assert.ok(full);
});

test("AC-5.1 triggers on pull_request and push to main only", () => {
  const on = text.slice(text.indexOf("\non:"), text.indexOf("\npermissions:"));
  assert.match(on, /\n  push:\n    branches:\n      - main\n/);
  assert.match(on, /\n  pull_request:\n    branches:\n      - main\n/);
  assert.ok(!on.includes("**"));
});

test("AC-5.2 coverage baseline is uploaded on push only", () => {
  const s = upload("coverage-baseline");
  assert.ok(s);
  assert.equal(input(s, "path"), "lcov.info");
  assert.ok(testSteps.indexOf(s) > iTest);
  assert.match(field(s, "if"), /github\.event_name == 'push'/);
});

test("AC-5.3 exactly two uploads with unique names and paths", () => {
  const pairs = uploads.map((s) => `${input(s, "name")}=${input(s, "path")}`).sort();
  assert.deepEqual(pairs, ["coverage-baseline=lcov.info", "quality-report=quality-report.json"]);
});

test("AC-6.1 baseline is downloaded from the latest successful main run", () => {
  assert.ok(download);
  assert.ok(iDownload < iQuality);
  assert.match(field(download, "if"), /github\.event_name == 'pull_request'/);
  assert.match(download, /quality-baseline/);
  assert.match(download, /--branch main/);
  assert.match(download, /--status success/);
  assert.ok(!download.includes("github.run_id"));
});

test("AC-6.2 permissions are read-only with actions: read", () => {
  const perms = text.slice(text.indexOf("\npermissions:"), text.indexOf("\njobs:"));
  assert.match(perms, /actions: read/);
  assert.match(perms, /contents: read/);
  assert.ok(!/write/.test(perms));
  assert.ok(!/write/.test(testJob.split("\n    steps:")[0]));
});

test("AC-7.1 a missing baseline does not fail the job", () => {
  assert.ok(download);
  assert.ok(field(download, "continue-on-error") === "true" || /\|\| (true|echo)/.test(download));
});

test("AC-7.2 the quality step does not depend on the download", () => {
  assert.ok(download && iQuality >= 0);
  const cond = field(testSteps[iQuality], "if") || "";
  assert.ok(!/steps\./.test(cond));
  assert.ok(!/needs/.test(testJob));
});

test("AC-8.1 added actions are pinned", () => {
  assert.ok(uploads.length > 0);
  const all = [...text.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
  for (const u of all) {
    if (/^actions\/(checkout|setup-node)@v4$/.test(u)) continue;
    assert.match(u, /@([0-9a-f]{40}|v?\d+\.\d+\.\d+)$/);
  }
});

test("AC-8.2 installed tools are pinned", () => {
  const runs = testSteps.map((s) => run(s) || "").join("\n");
  assert.ok(/pip3? install|-m pip install/.test(runs));
  assert.ok(!/npm install -g|npx |apt-get install|gh extension install/.test(runs));
  assert.match(testJob, /POCKETBASE_VERSION: \d+\.\d+\.\d+/);
  for (const m of testJob.matchAll(/python-version: (.+)/g)) {
    assert.ok(!/[x*^]|latest/.test(m[1]));
  }
});
