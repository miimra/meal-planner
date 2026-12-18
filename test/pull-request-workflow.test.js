"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const WORKFLOWS = path.join(ROOT, ".github", "workflows");
const text = fs.readFileSync(path.join(WORKFLOWS, "pull-request.yml"), "utf8");

const allJobs = text
  .slice(text.indexOf("\njobs:") + 1)
  .split(/\n(?=  [a-z][\w-]*:\n)/)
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
const GH_RUNS = /gh api --paginate "repos\/\$GITHUB_REPOSITORY\/actions\/workflows\/pull-request\.yml\/runs\?branch=main&event=push&status=success&per_page=100"/;
const iDownload = testSteps.indexOf(download);
const PIP = /(?:pip3?|-m pip) install([^\n;&|]*)/g;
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
  const pip = idx((x) => PIP.test(run(x) || "") && ((PIP.lastIndex = 0), true));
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
  let first = -1;
  testSteps.forEach((s, i) => {
    for (const m of (run(s) || "").matchAll(PIP)) {
      assert.equal(m[1].trim(), "-r quality/requirements.txt");
      if (first < 0) first = i;
    }
  });
  assert.ok(first >= 0 && first < iQuality);
  assert.ok(reqLines.some((l) => /^lizard==\d+(\.\d+)+$/.test(l.trim())));
});

test("AC-4.2 history for the merge base is available", () => {
  assert.ok(iQuality >= 0);
  const checkout = testSteps.find((s) => /uses: actions\/checkout@/.test(s));
  assert.match(checkout, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \}\}/);
  const full =
    field(checkout, "fetch-depth") === "0" ||
    testSteps
      .slice(0, iQuality)
      .some((s) => /git fetch[^\n]*--unshallow[^\n]*main:refs\/remotes\/origin\/main/.test(run(s) || ""));
  assert.ok(full);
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
  const r = run(download);
  // Every eligible successful main run is listed (paginated), newest first.
  assert.match(r, GH_RUNS);
  assert.match(r, /for run_id in \$run_ids; do/);
  // A failed retrieval advances to the next run; a successful one ends the search.
  assert.match(r, /if gh run download "\$run_id" --repo "\$GITHUB_REPOSITORY" --name coverage-baseline --dir quality-baseline; then\n\s*exit 0\nfi\ndone/);
  assert.ok(!/\b(break|exit [1-9]|return)\b/.test(r));
  assert.ok(!download.includes("github.run_id"));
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

test("AC-7.1 a missing baseline does not fail the job", () => {
  assert.ok(download);
  const r = run(download);
  const lines = r.split("\n");
  const list = lines.find((l) => /gh api/.test(l));
  const dl = lines.find((l) => /gh run download/.test(l));
  const tolerant =
    field(download, "continue-on-error") === "true" ||
    (/\|\| (true|echo)/.test(list) && (/^if gh run download/.test(dl) || /\|\| (true|echo)/.test(dl)));
  assert.ok(tolerant);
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
  for (const job of allJobs) {
    steps(job).forEach((s, i) => {
      const u = /uses: (\S+)/.exec(s);
      if (!u) return;
      // Only the original checkout (step 0) and setup-node (step 1) of the two original jobs keep their major tag.
      const name = field(job, "name");
      if (["Test", "Production build"].includes(name) && ((i === 0 && u[1] === "actions/checkout@v4") || (i === 1 && u[1] === "actions/setup-node@v4"))) return;
      assert.match(u[1], /@([0-9a-f]{40}|v?\d+\.\d+\.\d+)$/);
    });
  }
});

test("AC-8.2 installed tools are pinned", () => {
  const runs = allSteps.map((s) => run(s) || "").join("\n");
  assert.ok(/pip3? install|-m pip install/.test(runs));
  assert.ok(!/npm (install|i) (-g|--global)|npm (install|i) .*(-g|--global)\\b|npx\b|apt-get install|gh extension install/.test(runs));
  assert.ok(reqLines.length > 0);
  for (const l of reqLines) assert.match(l.trim(), /^[\w.-]+==\d+(\.\d+)*$/);
  assert.match(testJob, /POCKETBASE_VERSION: \d+\.\d+\.\d+/);
  const versions = [...testJob.matchAll(/python-version: (.+)/g)];
  assert.ok(versions.length > 0);
  for (const m of versions) assert.match(m[1].trim().replace(/["']/g, ""), /^\d+\.\d+\.\d+$/);
});
