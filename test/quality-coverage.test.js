"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const REAL_PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const LIMITS = { coverage: { changedLines: 80 } };

let mod;
async function check(context) {
  mod ??= await import(pathToFileURL(path.join(ROOT, "quality/checks/coverage.mjs")).href);
  return mod.run(context);
}

function tmp(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "quality-cov-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(dir, file, content) {
  const p = path.join(dir, file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}
// files: { name: [[line, hits], ...] }
function lcov(files, prefix = "") {
  return Object.entries(files)
    .map(([f, das]) => `TN:\nSF:${prefix}${f}\n${das.map(([l, h]) => `DA:${l},${h}`).join("\n")}\nLF:${das.length}\nLH:${das.filter(([, h]) => h > 0).length}\nend_of_record\n`)
    .join("");
}
const seq = (n, hitUntil, from = 1) => Array.from({ length: n }, (_, i) => [from + i, from + i <= hitUntil ? 1 : 0]);
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
const chg = (file, lines, extra = {}) => ({ file, status: "modified", lines, ...extra });

async function go(t, { head, base, changes }) {
  const root = tmp(t);
  if (head !== undefined) write(root, "lcov.info", head);
  if (base !== undefined) write(root, "quality-baseline/lcov.info", base);
  return check({ root, limits: LIMITS, changes });
}
const lines = (r) => r.violations.map((v) => `${v.file}:${v.line}`);

test("AC-1.1 below the limit fails with percentage and uncovered lines", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": [[1, 1], [2, 1], [3, 1], [4, 0], [5, 0]] }), changes: [chg("src/a.js", range(1, 5))] });
  assert.equal(r.id, "coverage");
  assert.equal(r.status, "fail");
  assert.match(r.summary, /60/);
  assert.match(r.summary, /80/);
  assert.deepEqual(lines(r), ["src/a.js:4", "src/a.js:5"]);
  assert.ok(r.violations.every((v) => v.message));
});

test("AC-1.2 79 of 100 fails", async (t) => {
  const r = await go(t, { head: lcov({ "src/big.js": seq(100, 79) }), changes: [chg("src/big.js", range(1, 100))] });
  assert.equal(r.status, "fail");
  assert.deepEqual(lines(r), range(80, 100).map((l) => `src/big.js:${l}`));
  assert.match(r.summary, /79/);
  assert.match(r.summary, /80/);
});

test("AC-1.3 changed lines without DA are ignored", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": [[2, 0], [3, 4]] }), changes: [chg("src/a.js", [1, 2, 3, 4, 10])] });
  assert.equal(r.status, "fail");
  assert.deepEqual(lines(r), ["src/a.js:2"]);
  assert.match(r.summary, /50/);
});

test("AC-1.4 percentage is aggregated across files", async (t) => {
  const a = seq(6, 6);
  const changes = [chg("src/a.js", range(1, 6)), chg("src/b.js", range(1, 4))];
  let r = await go(t, { head: lcov({ "src/a.js": a, "src/b.js": [[1, 0], [2, 0], [3, 1], [4, 1]] }), changes });
  assert.equal(r.status, "pass");
  r = await go(t, { head: lcov({ "src/a.js": a, "src/b.js": [[1, 0], [2, 0], [3, 0], [4, 1]] }), changes });
  assert.equal(r.status, "fail");
  assert.deepEqual(lines(r), ["src/b.js:1", "src/b.js:2", "src/b.js:3"]);
});

test("AC-1.5 absolute and relative SF paths map to repo-relative", async (t) => {
  const das = { "src/a.js": [[1, 0], [2, 1]] };
  for (const absolute of [true, false]) {
    const root = tmp(t);
    write(root, "lcov.info", lcov(das, absolute ? `${root}/` : ""));
    const r = await check({ root, limits: LIMITS, changes: [chg("src/a.js", [1, 2])] });
    assert.equal(r.status, "fail");
    assert.deepEqual(lines(r), ["src/a.js:1"]);
    assert.doesNotMatch(r.summary, /not measured/);
  }
});

test("AC-1.6 renamed uses new path, deleted contributes nothing", async (t) => {
  const r = await go(t, {
    head: lcov({ "src/new.js": [[1, 0], [2, 1]] }),
    changes: [chg("src/new.js", [1, 2], { status: "renamed", oldFile: "src/old.js" }), { file: "src/gone.js", status: "deleted", lines: [] }],
  });
  assert.equal(r.status, "fail");
  assert.deepEqual(lines(r), ["src/new.js:1"]);
  assert.doesNotMatch(r.summary, /gone\.js|old\.js/);
});

test("AC-2.1 passes above the limit without baseline", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": seq(5, 5) }), changes: [chg("src/a.js", range(1, 5))] });
  assert.equal(r.status, "pass");
  assert.deepEqual(r.violations, []);
});

test("AC-2.2 exactly the limit passes", async (t) => {
  const r = await go(t, { head: lcov({ "src/big.js": seq(100, 80) }), changes: [chg("src/big.js", range(1, 100))] });
  assert.equal(r.status, "pass");
  assert.deepEqual(r.violations, []);
});

test("AC-2.3 no executable changed lines passes", async (t) => {
  for (const changes of [[], [chg("README.md", [1, 2])]]) {
    const r = await go(t, { head: lcov({ "src/a.js": seq(2, 2) }), changes });
    assert.equal(r.status, "pass");
    assert.deepEqual(r.violations, []);
    assert.doesNotMatch(r.summary, /NaN/);
  }
});


test("AC-3.1 total below baseline fails with both totals", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": seq(100, 70) }), base: lcov({ "src/a.js": seq(100, 80) }), changes: [chg("src/a.js", range(1, 70))] });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 1);
  assert.match(r.violations[0].message, /70/);
  assert.match(r.violations[0].message, /80/);
});

test("AC-3.2 a tiny drop is detected", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": seq(1000, 799) }), base: lcov({ "src/a.js": seq(1000, 800) }), changes: [chg("src/a.js", [1])] });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 1);
});

test("AC-3.3 total covers all files", async (t) => {
  const r = await go(t, {
    head: lcov({ "src/a.js": seq(10, 10), "src/other.js": seq(10, 0) }),
    base: lcov({ "src/a.js": seq(10, 10), "src/other.js": seq(10, 10) }),
    changes: [chg("src/a.js", range(1, 10))],
  });
  assert.equal(r.status, "fail");
  assert.match(r.violations[0].message, /50/);
  assert.match(r.violations[0].message, /100/);
});

test("AC-3.5 test files do not count towards either total", async (t) => {
  // A baseline from Node 22 lists fully covered test files; a head from Node 26 does not.
  const r = await go(t, {
    head: lcov({ "src/a.js": seq(100, 80) }),
    base: lcov({ "src/a.js": seq(100, 80), "test/a.test.js": seq(300, 300), "app/lib/b.test.ts": seq(300, 300), "pb_hooks/c.test.js": seq(300, 300) }),
    changes: [chg("src/a.js", range(1, 80))],
  });
  assert.equal(r.status, "pass");
  assert.deepEqual(r.violations, []);
  const low = await go(t, {
    head: lcov({ "src/a.js": seq(100, 70) }),
    base: lcov({ "src/a.js": seq(100, 80), "test/a.test.js": seq(300, 300) }),
    changes: [chg("src/a.js", range(1, 70))],
  });
  assert.equal(low.status, "fail");
});

test("AC-3.6 a regression on a retained source record under a test-named directory still fails", async (t) => {
  // app/test/page.tsx is application code (Node's matcher omits only js/ts-family files), so losing its coverage counts.
  const r = await go(t, {
    head: lcov({ "app/page.tsx": seq(100, 100), "app/test/page.tsx": seq(100, 0) }),
    base: lcov({ "app/page.tsx": seq(100, 100), "app/test/page.tsx": seq(100, 100) }),
    changes: [chg("app/page.tsx", range(1, 100))],
  });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.filter((v) => !v.line).length, 1);
});

test("AC-3.4 changed-line and total failures are both reported", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": seq(100, 50) }), base: lcov({ "src/a.js": seq(100, 80) }), changes: [chg("src/a.js", range(41, 60))] });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.filter((v) => v.line).length, 10);
  assert.equal(r.violations.filter((v) => !v.line).length, 1);
});

test("AC-4.1 equal total passes", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": seq(100, 80) }), base: lcov({ "src/z.js": seq(100, 80) }), changes: [chg("src/a.js", range(1, 80))] });
  assert.equal(r.status, "pass");
  assert.deepEqual(r.violations, []);
});

test("AC-4.2 higher total passes", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": seq(100, 90) }), base: lcov({ "src/a.js": seq(100, 80) }), changes: [chg("src/a.js", range(1, 90))] });
  assert.equal(r.status, "pass");
  assert.deepEqual(r.violations, []);
});

test("AC-4.3 baseline does not mask changed-line failure", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": seq(100, 90) }), base: lcov({ "src/a.js": seq(100, 80) }), changes: [chg("src/a.js", [88, 89, 90, 91, 92])] });
  assert.equal(r.status, "fail");
  assert.deepEqual(lines(r), ["src/a.js:91", "src/a.js:92"]);
});

test("AC-5.1 no baseline discloses and skips total check", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": seq(100, 10) }), changes: [chg("src/a.js", range(1, 10))] });
  assert.equal(r.status, "pass");
  assert.match(r.summary.toLowerCase(), /no base-branch coverage baseline/);
  assert.deepEqual(r.violations, []);
});

test("AC-5.2 note absent when baseline exists", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": seq(100, 80) }), base: lcov({ "src/a.js": seq(100, 80) }), changes: [chg("src/a.js", range(1, 80))] });
  assert.doesNotMatch(r.summary.toLowerCase(), /no base-branch coverage baseline/);
});

test("AC-5.3 note present in failing no-baseline run", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": [[1, 1], [2, 1], [3, 1], [4, 0], [5, 0]] }), changes: [chg("src/a.js", range(1, 5))] });
  assert.equal(r.status, "fail");
  assert.match(r.summary, /60/);
  assert.match(r.summary.toLowerCase(), /no base-branch coverage baseline/);
});

test("AC-6.1 unmeasured file is excluded and named", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": seq(5, 5) }), changes: [chg("src/a.js", range(1, 5)), chg("pb_hooks/hook.pb.js", range(1, 10))] });
  assert.equal(r.status, "pass");
  assert.match(r.summary, /pb_hooks\/hook\.pb\.js/);
  assert.match(r.summary, /not measured/);
  assert.deepEqual(r.violations, []);
});

test("AC-6.2 only files lacking a record are named", async (t) => {
  const r = await go(t, { head: lcov({ "src/a.js": [[1, 1]] }), changes: [chg("src/a.js", [1, 2]), chg("app/page.tsx", [1])] });
  assert.match(r.summary, /app\/page\.tsx/);
  assert.doesNotMatch(r.summary, /src\/a\.js/);
});

test("AC-6.3 all unmeasured passes and lists all", async (t) => {
  const r = await go(t, { head: lcov({ "src/other.js": seq(3, 3) }), changes: [chg("app/p.tsx", [1]), chg("hooks/h.pb.js", [1])] });
  assert.equal(r.status, "pass");
  assert.deepEqual(r.violations, []);
  assert.match(r.summary, /app\/p\.tsx/);
  assert.match(r.summary, /hooks\/h\.pb\.js/);
});

test("AC-7.1 missing lcov.info fails telling to run npm test", async (t) => {
  const r = await go(t, { changes: [chg("src/a.js", [1])] });
  assert.equal(r.id, "coverage");
  assert.equal(r.status, "fail");
  assert.match(r.summary, /npm test/);
});

test("AC-7.2 missing lcov.info fails with baseline or empty changes", async (t) => {
  for (const changes of [[chg("src/a.js", [1])], []]) {
    const r = await go(t, { base: lcov({ "src/a.js": seq(3, 3) }), changes });
    assert.equal(r.status, "fail");
    assert.match(r.summary, /npm test/);
  }
});

// End-to-end through the real runner.
function git(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
}
function repo(t, scripts = {}) {
  const dir = tmp(t);
  fs.mkdirSync(path.join(dir, "quality/checks"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "quality/run.mjs"), path.join(dir, "quality/run.mjs"));
  fs.copyFileSync(path.join(ROOT, "quality/limits.json"), path.join(dir, "quality/limits.json"));
  fs.copyFileSync(path.join(ROOT, "quality/checks/coverage.mjs"), path.join(dir, "quality/checks/coverage.mjs"));
  write(dir, "package.json", JSON.stringify({ scripts: { quality: REAL_PKG.scripts.quality, ...scripts } }));
  write(dir, "README.md", "base\n");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.invalid"]);
  git(dir, ["config", "user.name", "T"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  git(dir, ["checkout", "-q", "-b", "feature"]);
  write(dir, "src/a.js", "a\nb\nc\nd\ne\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "feature"]);
  return dir;
}
function runQuality(dir) {
  const env = { ...process.env, QUALITY_BASE: "main" };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync("npm", ["run", "quality", "--silent"], { cwd: dir, encoding: "utf8", env });
  return { status: r.status, report: JSON.parse(fs.readFileSync(path.join(dir, "quality-report.json"), "utf8")) };
}

test("AC-1.7 end-to-end through npm run quality", async (t) => {
  const dir = repo(t);
  write(dir, "lcov.info", lcov({ "src/a.js": [[1, 1], [2, 1], [3, 0], [4, 0], [5, 0]] }, `${dir}/`));
  const { status, report } = runQuality(dir);
  assert.notEqual(status, 0);
  const entry = report.checks.find((c) => c.id === "coverage");
  assert.equal(entry.status, "fail");
  assert.deepEqual(entry.violations.map((v) => `${v.file}:${v.line}`), ["src/a.js:3", "src/a.js:4", "src/a.js:5"]);
});

test("AC-7.3 the quality command never runs the tests", async (t) => {
  const dir = repo(t, { test: `node -e "require('fs').writeFileSync('ran-tests.txt','x')"` });
  const { status, report } = runQuality(dir);
  assert.notEqual(status, 0);
  assert.equal(fs.existsSync(path.join(dir, "ran-tests.txt")), false);
  assert.equal(fs.existsSync(path.join(dir, "lcov.info")), false);
  const entry = report.checks.find((c) => c.id === "coverage");
  assert.equal(entry.status, "fail");
  assert.match(entry.summary, /npm test/);
});
