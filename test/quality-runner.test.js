"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const REAL_PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

function git(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function write(dir, file, content) {
  const p = path.join(dir, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}

const lines = (n, f = (i) => `l${i}`) => Array.from({ length: n }, (_, i) => f(i + 1)).join("\n") + "\n";

function checkModule(entry) {
  return `export function run() { return ${JSON.stringify(entry)}; }\n`;
}
const passing = (id) => ({ id, title: `Check ${id}`, status: "pass", summary: "ok", violations: [] });

// Creates a repo on `main` with the real runner, then a `feature` branch.
function fixture(t, { checks = {}, extraScripts = {}, files = {} } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "quality-runner-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(ROOT, "quality"), path.join(dir, "quality"), { recursive: true });
  fs.rmSync(path.join(dir, "quality", "checks"), { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "quality", "checks"));
  write(dir, "quality/checks/.gitkeep", "");
  write(dir, "package.json", JSON.stringify({ scripts: { quality: REAL_PKG.scripts.quality, ...extraScripts } }));
  write(dir, "src/file.txt", lines(10));
  write(dir, "old.txt", "old\n");
  write(dir, "rename-me.txt", lines(5));
  for (const [name, content] of Object.entries(checks)) write(dir, `quality/checks/${name}`, content);
  for (const [name, content] of Object.entries(files)) write(dir, name, content);
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.invalid"]);
  git(dir, ["config", "user.name", "T"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  git(dir, ["checkout", "-q", "-b", "feature"]);
  return dir;
}

function commit(dir, msg = "change") {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", msg]);
}

function run(dir, env = {}) {
  const childEnv = { ...process.env, QUALITY_BASE: "main", ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete childEnv[k];
  return spawnSync("npm", ["run", "quality", "--silent"], { cwd: dir, encoding: "utf8", env: childEnv });
}

const report = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "quality-report.json"), "utf8"));

const DUMP = `import { writeFileSync } from "node:fs";
import path from "node:path";
export function run(context) {
  writeFileSync(path.join(context.root, "context-dump.json"), JSON.stringify(context));
  return { id: "dump", title: "Dump", status: "pass", summary: "dumped", violations: [] };
}
`;
const dumpFixture = (t, opts = {}) => fixture(t, { ...opts, checks: { "dump.mjs": DUMP, ...opts.checks } });
const dump = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "context-dump.json"), "utf8"));
const changeFor = (ctx, file) => ctx.changes.find((c) => c.file === file);

function modifyFeature(dir, { three = true } = {}) {
  const arr = lines(10).trim().split("\n");
  arr[2] = "changed3";
  arr[6] = "changed7";
  arr.splice(8, 1);
  write(dir, "src/file.txt", arr.join("\n") + "\n");
  commit(dir);
}

test("AC-1.1 writes a well-formed report", (t) => {
  const entry = {
    id: "fixture", title: "Fixture check", status: "pass", summary: "all good",
    violations: [{ file: "src/a.ts", line: 3, message: "m1" }, { file: "src/b.ts", message: "no line" }],
  };
  const dir = fixture(t, { checks: { "fixture.mjs": checkModule(entry) } });
  write(dir, "src/file.txt", lines(11));
  commit(dir);
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  const rep = report(dir);
  assert.deepEqual(rep, { version: 1, checks: [entry] });
  assert.equal("line" in rep.checks[0].violations[1], false);
});

test("AC-1.2 discovers every module and awaits async run", (t) => {
  const asyncMod = `export async function run() { await new Promise((r) => setTimeout(r, 20)); return ${JSON.stringify(passing("beta"))}; }\n`;
  const dir = fixture(t, {
    checks: { "alpha.mjs": checkModule(passing("alpha")), "beta.mjs": asyncMod, "gamma.mjs": checkModule(passing("gamma")) },
  });
  let r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(report(dir).checks.map((c) => c.id).sort(), ["alpha", "beta", "gamma"]);
  assert.ok(report(dir).checks.every((c) => Array.isArray(c.violations)));
  write(dir, "quality/checks/delta.mjs", checkModule(passing("delta")));
  r = run(dir);
  assert.equal(report(dir).checks.length, 4);
});

test("AC-1.3 no modules gives an empty list", (t) => {
  const dir = fixture(t);
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(report(dir), { version: 1, checks: [] });
});

test("AC-1.4 never runs the test suite", (t) => {
  const dir = fixture(t, {
    checks: { "ok.mjs": checkModule(passing("ok")) },
    extraScripts: { test: `node -e "require('fs').appendFileSync('test-ran.marker','x')"` },
  });
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(path.join(dir, "test-ran.marker")), false);
});

test("AC-1.5 a throwing check is never success", (t) => {
  const dir = fixture(t, {
    checks: { "broken.mjs": `export function run() { throw new Error("boom"); }\n`, "ok.mjs": checkModule(passing("ok")) },
  });
  const r = run(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + JSON.stringify(report(dir)), /boom/);
  const broken = report(dir).checks.find((c) => c.id === "broken");
  assert.notEqual(broken?.status, "pass");
});

test("AC-1.5 a check returning no entry becomes one failed entry", (t) => {
  const dir = fixture(t, { checks: { "bad.mjs": `export function run() {}\n`, "ok.mjs": checkModule(passing("ok")) } });
  const r = run(dir);
  assert.notEqual(r.status, 0);
  const { checks } = report(dir);
  assert.equal(checks.length, 2);
  assert.ok(checks.every((c) => c && typeof c.id === "string" && Array.isArray(c.violations)));
  assert.equal(checks.find((c) => c.id === "bad").status, "fail");
});

test("AC-2.1 all passing exits 0", (t) => {
  const asyncMod = `export async function run() { return ${JSON.stringify(passing("two"))}; }\n`;
  const one = { ...passing("one"), summary: "something" };
  const dir = fixture(t, { checks: { "one.mjs": checkModule(one), "two.mjs": asyncMod } });
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(report(dir).checks.every((c) => c.status === "pass"));
});

test("AC-3.1 a failing check exits non-zero with a complete report", (t) => {
  const failing = {
    id: "a-fail", title: "Fails", status: "fail", summary: "bad",
    violations: [{ file: "src/x.ts", line: 42, message: "handle(): cyclomatic complexity 17, limit 15 (12 on the base branch)" }],
  };
  const dir = fixture(t, { checks: { "a-fail.mjs": checkModule(failing), "b-pass.mjs": checkModule(passing("b-pass")) } });
  const r = run(dir);
  assert.notEqual(r.status, 0);
  const rep = report(dir);
  assert.equal(rep.version, 1);
  assert.deepEqual(rep.checks, [failing, passing("b-pass")]);
});

test("AC-3.2 a stale report is replaced", (t) => {
  const failing = { ...passing("new"), status: "fail" };
  const dir = fixture(t, { checks: { "new.mjs": checkModule(failing) } });
  write(dir, "quality-report.json", JSON.stringify({ version: 1, checks: [passing("old")] }));
  const r = run(dir);
  assert.notEqual(r.status, 0);
  assert.deepEqual(report(dir).checks.map((c) => c.id), ["new"]);
});

test("AC-4.1 modified lines are head-side, deletions excluded", (t) => {
  const dir = dumpFixture(t);
  modifyFeature(dir);
  const r = run(dir);
  assert.equal(r.status, 0, r.stderr);
  const ctx = dump(dir);
  assert.equal(ctx.changes.length, 1);
  assert.deepEqual(ctx.changes[0], { file: "src/file.txt", status: "modified", lines: [3, 7] });
  assert.equal(ctx.root, dir);
  assert.equal(ctx.baseRef, "main");
  assert.equal(ctx.mergeBase, git(dir, ["merge-base", "main", "HEAD"]));
  assert.deepEqual(ctx.limits, JSON.parse(fs.readFileSync(path.join(dir, "quality/limits.json"), "utf8")));
});

test("AC-4.2 deletion before a modification shifts numbering", (t) => {
  const dir = dumpFixture(t);
  const arr = lines(10).trim().split("\n");
  arr[2] = "changed3";
  arr[7] = "changed8";
  arr.splice(4, 1);
  write(dir, "src/file.txt", arr.join("\n") + "\n");
  commit(dir);
  assert.equal(run(dir).status, 0);
  assert.deepEqual(changeFor(dump(dir), "src/file.txt").lines, [3, 7]);
});

test("AC-4.3 diff is against the merge base", (t) => {
  const dir = dumpFixture(t);
  modifyFeature(dir);
  const forkPoint = git(dir, ["rev-parse", "HEAD~1"]);
  git(dir, ["checkout", "-q", "main"]);
  const arr = lines(10).trim().split("\n");
  arr[9] = "main10";
  write(dir, "src/file.txt", arr.join("\n") + "\n");
  write(dir, "src/only-on-main.txt", "x\n");
  commit(dir, "main change");
  git(dir, ["checkout", "-q", "feature"]);
  assert.equal(run(dir).status, 0);
  const ctx = dump(dir);
  assert.equal(ctx.mergeBase, forkPoint);
  assert.deepEqual(ctx.changes.map((c) => c.file), ["src/file.txt"]);
  assert.deepEqual(ctx.changes[0].lines, [3, 7]);
});

test("AC-4.4 QUALITY_BASE selects the ref and defaults to origin/main", (t) => {
  const a = dumpFixture(t);
  git(a, ["checkout", "-q", "main"]);
  git(a, ["checkout", "-q", "-b", "release"]);
  write(a, "src/file.txt", lines(10, (i) => (i === 3 ? "rel3" : `l${i}`)));
  commit(a, "release");
  git(a, ["checkout", "-q", "feature"]);
  git(a, ["merge", "-q", "--no-edit", "release"]);
  const arr = lines(10, (i) => (i === 3 ? "rel3" : `l${i}`)).trim().split("\n");
  arr[4] = "feat5";
  write(a, "src/file.txt", arr.join("\n") + "\n");
  commit(a, "feat");
  assert.equal(run(a, { QUALITY_BASE: "release" }).status, 0);
  let ctx = dump(a);
  assert.equal(ctx.baseRef, "release");
  assert.equal(ctx.mergeBase, git(a, ["rev-parse", "release"]));
  assert.deepEqual(changeFor(ctx, "src/file.txt").lines, [5]);

  const b = dumpFixture(t);
  modifyFeature(b);
  git(b, ["update-ref", "refs/remotes/origin/main", "main"]);
  assert.equal(run(b, { QUALITY_BASE: undefined }).status, 0);
  ctx = dump(b);
  assert.equal(ctx.baseRef, "origin/main");
  assert.deepEqual(changeFor(ctx, "src/file.txt").lines, [3, 7]);
});

test("AC-4.5 added, deleted, renamed and nested files", (t) => {
  const dir = dumpFixture(t);
  write(dir, "src/deep/new.ts", lines(4, (i) => `export const n${i} = ${i * 7};`));
  fs.rmSync(path.join(dir, "old.txt"));
  git(dir, ["mv", "rename-me.txt", "moved-tmp.txt"]);
  fs.mkdirSync(path.join(dir, "moved"));
  git(dir, ["mv", "moved-tmp.txt", "moved/renamed.txt"]);
  write(dir, "moved/renamed.txt", lines(5, (i) => (i === 2 ? "changed" : `l${i}`)));
  const arr = lines(10).trim().split("\n");
  arr.splice(4, 0, "ins1", "ins2");
  write(dir, "src/file.txt", arr.join("\n") + "\n");
  commit(dir);
  assert.equal(run(dir).status, 0);
  const ctx = dump(dir);
  assert.deepEqual(changeFor(ctx, "src/deep/new.ts"), { file: "src/deep/new.ts", status: "added", lines: [1, 2, 3, 4] });
  assert.deepEqual(changeFor(ctx, "old.txt"), { file: "old.txt", status: "deleted", lines: [] });
  assert.deepEqual(changeFor(ctx, "moved/renamed.txt"), {
    file: "moved/renamed.txt", status: "renamed", oldFile: "rename-me.txt", lines: [2],
  });
  assert.deepEqual(changeFor(ctx, "src/file.txt").lines, [5, 6]);
});

test("AC-4.6 uncommitted and untracked changes are ignored", (t) => {
  const dir = dumpFixture(t);
  modifyFeature(dir);
  const arr = fs.readFileSync(path.join(dir, "src/file.txt"), "utf8").trim().split("\n");
  arr[4] = "dirty5";
  write(dir, "src/file.txt", arr.join("\n") + "\n");
  write(dir, "untracked.txt", "u\n");
  assert.equal(run(dir).status, 0);
  const ctx = dump(dir);
  assert.deepEqual(changeFor(ctx, "src/file.txt").lines, [3, 7]);
  assert.equal(changeFor(ctx, "untracked.txt"), undefined);
});

test("AC-4.7 unresolvable QUALITY_BASE fails loudly", (t) => {
  const dir = fixture(t, { checks: { "ok.mjs": checkModule(passing("ok")) } });
  const r = run(dir, { QUALITY_BASE: "does-not-exist" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /does-not-exist/);
  assert.equal(fs.existsSync(path.join(dir, "quality-report.json")), false);
});

function coverageFixture(t, assertion) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "quality-cov-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  write(dir, "package.json", JSON.stringify({ scripts: { test: REAL_PKG.scripts.test } }));
  write(dir, "src/add.js", "exports.add = (a, b) => a + b;\n");
  write(dir, "src/add.test.js", `const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { add } = require("./add.js");
test("adds numbers", () => {
  fs.appendFileSync("runs.log", "x");
  ${assertion}
});
`);
  return dir;
}

function npmTest(dir) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  return spawnSync("npm", ["test"], { cwd: dir, encoding: "utf8", env });
}

test("AC-5.1 npm test writes lcov.info in the same run as the log", (t) => {
  const dir = coverageFixture(t, "assert.equal(add(1, 2), 3);");
  const r = npmTest(dir);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const lcov = fs.readFileSync(path.join(dir, "lcov.info"), "utf8");
  assert.match(lcov, /^SF:.*src\/add\.js$/m);
  assert.match(lcov, /^DA:/m);
  assert.match(lcov, /end_of_record/);
  assert.match(r.stdout, /adds numbers/);
  assert.match(r.stdout, /pass 1/);
  assert.equal(fs.readFileSync(path.join(dir, "runs.log"), "utf8"), "x");
});

test("AC-5.2 a failing test still fails npm test with the log", (t) => {
  const dir = coverageFixture(t, "assert.equal(add(1, 2), 4);");
  const r = npmTest(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stdout, /adds numbers/);
  assert.match(r.stdout, /fail 1/);
});
