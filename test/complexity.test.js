"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const LIMITS = { cyclomatic: 15, nloc: 80, parameters: 6 };
const TITLE = "Complexity of changed functions";
const load = () => import(pathToFileURL(path.join(ROOT, "quality/checks/complexity.mjs")).href);
const loadRunner = () => import(pathToFileURL(path.join(ROOT, "quality/run.mjs")).href);

const fn = (name, startLine, endLine, cyclomatic = 1, nloc = 5, parameters = 0) => ({
  name, startLine, endLine, cyclomatic, nloc, parameters,
});
const msg = (file, line, message) => ({ file, line, message });

async function evaluate(changes, head, base = {}) {
  const { evaluate: evalCheck } = await load();
  return evalCheck({ changes, headMetrics: head, baseMetrics: base, limits: LIMITS });
}

const mod = (file, lines, extra = {}) => ({ file, status: "modified", lines, ...extra });
const added = (file) => ({ file, status: "added", lines: [1, 2, 3] });

test("AC-1.1 new function over cyclomatic limit fails with file, line, name, value, limit", async () => {
  const r = await evaluate([mod("app/lib/x.ts", [10, 11, 12])], { "app/lib/x.ts": [fn("handle", 10, 40, 17, 30, 2)] });
  assert.equal(r.id, "complexity");
  assert.equal(r.title, TITLE);
  assert.equal(r.status, "fail");
  assert.deepEqual(r.violations, [msg("app/lib/x.ts", 10, "handle(): cyclomatic complexity 17, limit 15")]);
  assert.ok(r.summary.length > 0);
});

test("AC-1.2 cyclomatic limit is inclusive", async () => {
  const head = { "app/a.ts": [fn("a", 1, 9, 15, 10, 1), fn("b", 10, 19, 16, 10, 1)] };
  const r = await evaluate([added("app/a.ts")], head);
  assert.deepEqual(r.violations, [msg("app/a.ts", 10, "b(): cyclomatic complexity 16, limit 15")]);
  const ok = await evaluate([added("app/a.ts")], { "app/a.ts": [fn("a", 1, 9, 15, 10, 1)] });
  assert.equal(ok.status, "pass");
  assert.deepEqual(ok.violations, []);
});

test("AC-1.3 functions in added files and new functions in existing files have no base part", async () => {
  const a = await evaluate([added("app/n.ts")], { "app/n.ts": [fn("big", 1, 30, 22)] });
  assert.deepEqual(a.violations, [msg("app/n.ts", 1, "big(): cyclomatic complexity 22, limit 15")]);
  const b = await evaluate(
    [mod("app/m.ts", [5])],
    { "app/m.ts": [fn("fresh", 4, 9, 18)] },
    { "app/m.ts": [fn("old", 1, 3, 3)] },
  );
  assert.deepEqual(b.violations, [msg("app/m.ts", 4, "fresh(): cyclomatic complexity 18, limit 15")]);
});

test("AC-2.1 new function over the lines-of-code limit fails", async () => {
  const r = await evaluate([mod("app/r.ts", [6])], { "app/r.ts": [fn("render", 5, 90, 2, 81, 1)] });
  assert.equal(r.status, "fail");
  assert.deepEqual(r.violations, [msg("app/r.ts", 5, "render(): lines of code 81, limit 80")]);
});

test("AC-2.2 nloc limit is inclusive and ignores the line span", async () => {
  const r = await evaluate([added("app/r.ts")], { "app/r.ts": [fn("long", 1, 120, 1, 80, 0)] });
  assert.equal(r.status, "pass");
  assert.deepEqual(r.violations, []);
});

test("AC-3.1 new function over the parameter limit fails", async () => {
  const r = await evaluate([added("app/b.ts")], { "app/b.ts": [fn("build", 3, 8, 1, 5, 7)] });
  assert.equal(r.status, "fail");
  assert.deepEqual(r.violations, [msg("app/b.ts", 3, "build(): parameter count 7, limit 6")]);
});

test("AC-3.2 parameter limit is inclusive and each metric yields its own violation", async () => {
  const a = await evaluate([added("app/b.ts")], { "app/b.ts": [fn("six", 1, 5, 1, 5, 6)] });
  assert.equal(a.status, "pass");
  const b = await evaluate([added("app/b.ts")], { "app/b.ts": [fn("all", 2, 99, 16, 81, 7)] });
  assert.deepEqual(b.violations, [
    msg("app/b.ts", 2, "all(): cyclomatic complexity 16, limit 15"),
    msg("app/b.ts", 2, "all(): lines of code 81, limit 80"),
    msg("app/b.ts", 2, "all(): parameter count 7, limit 6"),
  ]);
});

test("AC-4.1 modified function growing past the limit states the base value", async () => {
  const base = { "app/h.ts": [fn("handle", 20, 60, 12, 70, 5)] };
  const cases = [
    [fn("handle", 20, 60, 17, 70, 5), "handle(): cyclomatic complexity 17, limit 15 (12 on the base branch)"],
    [fn("handle", 20, 60, 12, 90, 5), "handle(): lines of code 90, limit 80 (70 on the base branch)"],
    [fn("handle", 20, 60, 12, 70, 8), "handle(): parameter count 8, limit 6 (5 on the base branch)"],
  ];
  for (const [head, message] of cases) {
    const r = await evaluate([mod("app/h.ts", [30])], { "app/h.ts": [head] }, base);
    assert.equal(r.status, "fail");
    assert.deepEqual(r.violations, [msg("app/h.ts", 20, message)]);
  }
});

test("AC-4.2 base at the limit and head one higher is a violation, metrics are independent", async () => {
  const r = await evaluate(
    [mod("app/h.ts", [30])],
    { "app/h.ts": [fn("handle", 20, 60, 16, 90, 2)] },
    { "app/h.ts": [fn("handle", 20, 60, 15, 90, 2)] },
  );
  assert.deepEqual(r.violations, [msg("app/h.ts", 20, "handle(): cyclomatic complexity 16, limit 15 (15 on the base branch)")]);
});

test("AC-4.3 functions are matched by name, renames are new, duplicate names pair by order", async () => {
  const a = await evaluate(
    [mod("app/h.ts", [85])],
    { "app/h.ts": [fn("handle", 80, 120, 17)] },
    { "app/h.ts": [fn("handle", 10, 50, 12)] },
  );
  assert.deepEqual(a.violations, [msg("app/h.ts", 80, "handle(): cyclomatic complexity 17, limit 15 (12 on the base branch)")]);
  const b = await evaluate(
    [mod("app/h.ts", [5])],
    { "app/h.ts": [fn("renamed", 1, 20, 30)] },
    { "app/h.ts": [fn("old", 1, 20, 30)] },
  );
  assert.deepEqual(b.violations, [msg("app/h.ts", 1, "renamed(): cyclomatic complexity 30, limit 15")]);
  const c = await evaluate(
    [mod("app/h.ts", [25])],
    { "app/h.ts": [fn("(anonymous)", 1, 10, 5), fn("(anonymous)", 20, 30, 17)] },
    { "app/h.ts": [fn("(anonymous)", 1, 10, 9), fn("(anonymous)", 20, 30, 5)] },
  );
  assert.deepEqual(c.violations, [msg("app/h.ts", 20, "(anonymous)(): cyclomatic complexity 17, limit 15 (5 on the base branch)")]);
  // lizard may list a nested function before its enclosing one: pair by start line, not input order
  const d = await evaluate(
    [mod("app/h.ts", [51])],
    { "app/h.ts": [fn("cb", 30, 60, 17), fn("cb", 1, 100, 20)] },
    { "app/h.ts": [fn("cb", 2, 5, 16), fn("cb", 1, 90, 20)] },
  );
  assert.deepEqual(d.violations, [msg("app/h.ts", 30, "cb(): cyclomatic complexity 17, limit 15 (16 on the base branch)")]);
  const e = await evaluate(
    [mod("app/h.ts", [3, 51])],
    { "app/h.ts": [fn("cb", 30, 60, 17), fn("cb", 1, 100, 20)] },
    { "app/h.ts": [fn("cb", 30, 60, 17), fn("cb", 1, 90, 20)] },
  );
  assert.deepEqual(e.violations, []);
  // equal starts: the enclosing function comes first whatever the analyzer order
  const f = await evaluate(
    [mod("app/h.ts", [51])],
    { "app/h.ts": [fn("cb", 30, 60, 17), fn("cb", 1, 100, 20)] },
    { "app/h.ts": [fn("cb", 1, 25, 16), fn("cb", 1, 90, 20)] },
  );
  assert.deepEqual(f.violations, [msg("app/h.ts", 30, "cb(): cyclomatic complexity 17, limit 15 (16 on the base branch)")]);
});

test("AC-4.3 same-name functions pair by source order when only one side lists them in closing order", async () => {
  const g = await evaluate(
    [mod("app/h.ts", [51])],
    { "app/h.ts": [fn("cb", 1, 100, 20), fn("cb", 30, 60, 17)] },
    { "app/h.ts": [fn("cb", 2, 5, 16), fn("cb", 1, 90, 20)] },
  );
  assert.deepEqual(g.violations, [msg("app/h.ts", 30, "cb(): cyclomatic complexity 17, limit 15 (16 on the base branch)")]);
  const h = await evaluate(
    [mod("app/h.ts", [51])],
    { "app/h.ts": [fn("cb", 30, 60, 17), fn("cb", 1, 100, 20)] },
    { "app/h.ts": [fn("cb", 1, 90, 20), fn("cb", 2, 5, 16)] },
  );
  assert.deepEqual(h.violations, [msg("app/h.ts", 30, "cb(): cyclomatic complexity 17, limit 15 (16 on the base branch)")]);
});

test("AC-4.4 first and last line count as changed and renames use oldFile", async () => {
  const head = { "app/h.ts": [fn("handle", 20, 60, 17)] };
  const base = { "app/h.ts": [fn("handle", 20, 60, 12)] };
  for (const line of [20, 60]) {
    const r = await evaluate([mod("app/h.ts", [line])], head, base);
    assert.deepEqual(r.violations, [msg("app/h.ts", 20, "handle(): cyclomatic complexity 17, limit 15 (12 on the base branch)")], `line ${line}`);
  }
  for (const line of [19, 61]) {
    const r = await evaluate([mod("app/h.ts", [line])], head, base);
    assert.deepEqual(r.violations, [], `line ${line}`);
  }
  const r = await evaluate(
    [{ file: "app/new.ts", status: "renamed", oldFile: "app/old.ts", lines: [12] }],
    { "app/new.ts": [fn("handle", 10, 30, 17)] },
    { "app/old.ts": [fn("handle", 10, 30, 12)] },
  );
  assert.deepEqual(r.violations, [msg("app/new.ts", 10, "handle(): cyclomatic complexity 17, limit 15 (12 on the base branch)")]);
});

test("AC-5.1 an over-limit modified function that does not get worse passes", async () => {
  const cases = [
    [fn("f", 1, 50, 20, 10, 1), fn("f", 1, 50, 20, 10, 1)],
    [fn("f", 1, 50, 18, 10, 1), fn("f", 1, 50, 20, 10, 1)],
    [fn("f", 1, 50, 1, 100, 9), fn("f", 1, 50, 1, 100, 9)],
  ];
  for (const [head, base] of cases) {
    const r = await evaluate([mod("app/h.ts", [10])], { "app/h.ts": [head] }, { "app/h.ts": [base] });
    assert.equal(r.status, "pass");
    assert.deepEqual(r.violations, []);
  }
});

test("AC-5.2 not getting worse is judged per metric", async () => {
  const r = await evaluate(
    [mod("app/h.ts", [10])],
    { "app/h.ts": [fn("f", 1, 50, 20, 85, 1)] },
    { "app/h.ts": [fn("f", 1, 50, 20, 70, 1)] },
  );
  assert.deepEqual(r.violations, [msg("app/h.ts", 1, "f(): lines of code 85, limit 80 (70 on the base branch)")]);
});

test("AC-6.1 over-limit functions the change does not touch are ignored", async () => {
  const legacy = fn("legacy", 10, 90, 40, 200, 9);
  const head = { "app/l.ts": [legacy, fn("small", 95, 110)], "app/other.ts": [fn("ok", 1, 5)], "app/untouched.ts": [fn("huge", 1, 90, 50)] };
  const base = { "app/l.ts": [legacy] };
  for (const line of [100, 9, 91]) {
    const changes = [mod("app/l.ts", [line]), mod("app/other.ts", [2])];
    const r = await evaluate(changes, head, base);
    assert.equal(r.status, "pass", `line ${line}`);
    assert.deepEqual(r.violations, []);
    assert.ok(r.summary.length > 0);
  }
});

test("AC-6.1 a matched legacy function outside the changed lines is skipped, one inside is evaluated and grandfathered", async () => {
  const head = { "app/l.ts": [fn("legacy", 10, 90, 40, 200, 9), fn("small", 95, 110)] };
  const base = { "app/l.ts": [fn("legacy", 10, 90, 40, 200, 9), fn("small", 95, 110)] };
  for (const line of [100, 9, 91]) {
    const r = await evaluate([mod("app/l.ts", [line])], head, base);
    assert.deepEqual(r.violations, [], `line ${line}`);
    assert.match(r.summary, line === 100 ? /^1 changed/ : /^0 changed/, `line ${line}`);
  }
  // inside the range and worse than base: evaluated, so flagged
  const worse = { "app/l.ts": [fn("legacy", 10, 90, 41, 200, 9)] };
  const r = await evaluate([mod("app/l.ts", [90])], worse, base);
  assert.equal(r.violations.length, 1);
});

test("AC-1.3 a head function without a base counterpart is new even when the diff only deleted lines", async () => {
  const r = await evaluate([mod("app/l.ts", [])], { "app/l.ts": [fn("fresh", 10, 30, 17)] }, { "app/l.ts": [fn("old", 1, 5)] });
  assert.deepEqual(r.violations, [msg("app/l.ts", 10, "fresh(): cyclomatic complexity 17, limit 15")]);
});

test("AC-6.2 only .ts/.tsx/.js/.mjs are measured and deleted files are skipped", async () => {
  const big = [fn("big", 1, 9, 30)];
  const names = ["README.md", "package.json", "app/gone.ts", "app/a.ts", "app/b.tsx", "app/c.js", "app/d.mjs"];
  const head = Object.fromEntries(names.map((n) => [n, big]));
  const changes = [
    added("README.md"), added("package.json"), { file: "app/gone.ts", status: "deleted", lines: [1] },
    added("app/a.ts"), added("app/b.tsx"), added("app/c.js"), added("app/d.mjs"),
  ];
  const r = await evaluate(changes, head);
  assert.deepEqual(r.violations.map((v) => v.file), ["app/a.ts", "app/b.tsx", "app/c.js", "app/d.mjs"]);
});

test("AC-6.3 run() with no changes passes cleanly", async () => {
  const { run } = await load();
  const r = await run({ root: ROOT, mergeBase: "HEAD", limits: { complexity: LIMITS }, changes: [] });
  assert.equal(r.id, "complexity");
  assert.equal(r.title, TITLE);
  assert.equal(r.status, "pass");
  assert.ok(r.summary.length > 0);
  assert.deepEqual(r.violations, []);
});

// ---- lizard output handling and run() plumbing without the real lizard ----------------

test("AC-7 parseLizardCsv maps the 11 --csv columns, quoted commas, CRLF, blanks and short rows", async () => {
  const { parseLizardCsv } = await load();
  const text = [
    '12,3,40,2,14,"handle@5-18@a.ts","a.ts","handle","handle( x , y )",5,18',
    '',
    '7,2,20,1,8,"cb@30-37@a.ts","a.ts","(anonymous)","(anonymous)( a , b )",30,37\r',
    '1,1,2,0,1,"short@1@a.ts"',
    '4,1,9,3,2,"q@1-2@a.ts","a.ts","say,""hi""","say,""hi""( a )",1,2',
  ].join("\n");
  assert.deepEqual(parseLizardCsv(text), [
    { name: "handle", startLine: 5, endLine: 18, cyclomatic: 3, nloc: 12, parameters: 2 },
    { name: "(anonymous)", startLine: 30, endLine: 37, cyclomatic: 2, nloc: 7, parameters: 1 },
    { name: 'say,"hi"', startLine: 1, endLine: 2, cyclomatic: 1, nloc: 4, parameters: 3 },
  ]);
  assert.deepEqual(parseLizardCsv(""), []);
});

// A stand-in analyzer executable (QUALITY_LIZARD): one function `handle` spanning the file whose
// CCN is 1 + the number of `if` occurrences. run() and git are real.
function stubLizard(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "quality-stub-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "stub-lizard.js");
  fs.writeFileSync(file, [
    "#!/usr/bin/env node",
    "const fs = require('fs');",
    "const a = process.argv.slice(2);",
    "if (a[0] === '--version') { console.log('stub'); process.exit(0); }",
    "if (a.includes('--fail')) { console.error('boom'); process.exit(3); }",
    "const text = fs.readFileSync(a[a.length - 1], 'utf8');",
    "const ccn = 1 + (text.match(/if/g) || []).length;",
    "const end = text.split('\\n').length;",
    "console.log(`5,${ccn},9,1,${end},\"handle@1-${end}@f\",\"f\",\"handle\",\"handle( x )\",1,${end}`);",
    "",
  ].join("\n"));
  fs.chmodSync(file, 0o755);
  return file;
}

async function withLizard(command, fn) {
  const saved = process.env.QUALITY_LIZARD;
  process.env.QUALITY_LIZARD = command;
  try {
    return await fn();
  } finally {
    saved === undefined ? delete process.env.QUALITY_LIZARD : (process.env.QUALITY_LIZARD = saved);
  }
}

test("AC-7 run() measures head from the working tree and base from git show of the merge base", async (t) => {
  const dir = repo(t);
  const stub = stubLizard(t);
  write(dir, "app/f.js", `// ${"if ".repeat(11)}\n`);
  commit(dir, "base");
  git(dir, ["checkout", "-q", "-b", "feature"]);
  write(dir, "app/f.js", `// ${"if ".repeat(16)}\n`);
  commit(dir, "grow");
  git(dir, ["checkout", "-q", "main"]);
  write(dir, "app/f.js", `// ${"if ".repeat(24)}\n`);
  commit(dir, "main moves on");
  git(dir, ["checkout", "-q", "feature"]);
  const committed = await withLizard(stub, () => runCheck(dir));
  assert.deepEqual(committed.violations, [msg("app/f.js", 1, "handle(): cyclomatic complexity 17, limit 15 (12 on the base branch)")]);
  // an unstaged edit: the head side is the working tree, not the HEAD blob
  write(dir, "app/f.js", `// ${"if ".repeat(20)}\n`);
  const edited = await withLizard(stub, () => runCheck(dir));
  assert.deepEqual(edited.violations, [msg("app/f.js", 1, "handle(): cyclomatic complexity 21, limit 15 (12 on the base branch)")]);
});

test("AC-7 run() uses oldFile for the base of a renamed file", async (t) => {
  const dir = repo(t);
  const stub = stubLizard(t);
  const filler = Array.from({ length: 12 }, (_, i) => `const filler${i} = ${i};\n`).join("");
  write(dir, "app/old.js", `// ${"if ".repeat(11)}\n${filler}`);
  commit(dir, "base");
  git(dir, ["checkout", "-q", "-b", "feature"]);
  git(dir, ["mv", "app/old.js", "app/new.js"]);
  write(dir, "app/new.js", `// ${"if ".repeat(16)}\n${filler}`);
  commit(dir, "rename and grow");
  const r = await withLizard(stub, () => runCheck(dir));
  assert.deepEqual(r.violations, [msg("app/new.js", 1, "handle(): cyclomatic complexity 17, limit 15 (12 on the base branch)")]);
});

test("AC-7.4 run() rejects when the analyzer itself fails", async (t) => {
  const { run } = await load();
  const dir = repo(t);
  const stub = stubLizard(t);
  write(dir, "app/f.js", "// x\n");
  commit(dir, "base");
  write(dir, "app/f.js", "// y\n");
  commit(dir, "edit");
  const context = {
    root: dir,
    mergeBase: git(dir, ["rev-parse", "HEAD~1"]),
    limits: { complexity: LIMITS },
    changes: [mod("app/f.js", [1])],
  };
  // a command that exits 0 for --version but fails for the real call
  const failing = path.join(path.dirname(stub), "failing.js");
  fs.writeFileSync(failing, "#!/usr/bin/env node\nif (process.argv[2] === '--version') process.exit(0);\nconsole.error('boom');process.exit(3);\n");
  fs.chmodSync(failing, 0o755);
  await withLizard(failing, () => assert.rejects(run(context), /lizard failed.*boom/));
});

// ---- real git + real pinned lizard -------------------------------------------------

function lizardAvailable() {
  const candidates = [["lizard"], ["python3", "-m", "lizard"]];
  if (process.env.QUALITY_LIZARD) candidates.unshift(process.env.QUALITY_LIZARD.split(" "));
  return candidates.some((c) => spawnSync(c[0], [...c.slice(1), "--version"]).status === 0);
}
const SKIP = lizardAvailable() ? false : "pinned lizard (quality/requirements.txt) is not installed";
// Marks the test skipped with a visible reason when lizard is missing. The setup before
// this call still runs, so only the lizard-dependent tail is left unexecuted.
function lizardMissing(t) {
  if (SKIP) t.skip(SKIP);
  return Boolean(SKIP);
}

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
function commit(dir, message) {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", message]);
}
function repo(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "quality-complexity-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.invalid"]);
  git(dir, ["config", "user.name", "T"]);
  return dir;
}
const ifs = (n) => Array.from({ length: n }, (_, i) => `  if (x === ${i}) { y += ${i}; }`).join("\n");
const handle = (n) => `function handle(x) {\n  let y = 0;\n${ifs(n)}\n  return y;\n}\n`;
const longFn = (n) => `function longer() {\n  let a = 0;\n${Array.from({ length: n }, (_, i) => `  a += ${i};`).join("\n")}\n  return a;\n}\n`;

async function runCheck(dir, base = "main") {
  const { parseDiff } = await loadRunner();
  const { run } = await load();
  const mergeBase = git(dir, ["merge-base", base, "HEAD"]);
  const diff = git(dir, ["diff", "-M", "--unified=0", "--no-color", mergeBase, "HEAD"]);
  return run({ root: dir, mergeBase, limits: { complexity: LIMITS }, changes: parseDiff(diff) });
}

// Repos shared by the real-lizard tests and the stand-in analyzer tests: the stand-in reports
// the same numbers for these single-function files, so the assertions run on every CI job.
function growthRepo(t) {
  const dir = repo(t);
  write(dir, "app/f.js", handle(11));
  commit(dir, "base");
  git(dir, ["checkout", "-q", "-b", "feature"]);
  write(dir, "app/f.js", handle(16));
  commit(dir, "grow");
  git(dir, ["checkout", "-q", "main"]);
  write(dir, "app/f.js", handle(24));
  commit(dir, "main moves on");
  git(dir, ["checkout", "-q", "feature"]);
  return dir;
}
async function assertGrowth(dir) {
  const r = await runCheck(dir);
  assert.equal(r.status, "fail");
  assert.deepEqual(r.violations, [msg("app/f.js", 1, "handle(): cyclomatic complexity 17, limit 15 (12 on the base branch)")]);
  assert.equal(git(dir, ["status", "--porcelain"]), "");
}

test("AC-7.1 base values come from lizard on git show of the merge base", async (t) => {
  const dir = growthRepo(t);
  await (lizardMissing(t) || assertGrowth(dir));
});

test("AC-7 growth against the merge base is reported with a stand-in analyzer", async (t) => {
  const dir = growthRepo(t);
  await withLizard(stubLizard(t), () => assertGrowth(dir));
});

test("AC-7.2 real metrics line up, including on a renamed file", async (t) => {
  const dir = repo(t);
  write(dir, "app/old.mjs", `function wide(a, b, c, d, e, f) {\n  return a;\n}\n${longFn(66)}`);
  commit(dir, "base");
  git(dir, ["checkout", "-q", "-b", "feature"]);
  git(dir, ["mv", "app/old.mjs", "app/new.mjs"]);
  write(dir, "app/new.mjs", `function wide(a, b, c, d, e, f, g) {\n  return a;\n}\n${longFn(81)}`);
  commit(dir, "rename and grow");
  await (lizardMissing(t) || assertRename(dir));
});
const RENAME_EXPECTED = ["fail", "app/new.mjs: wide(): parameter count 7, limit 6 (6 on the base branch)", "app/new.mjs: longer(): lines of code 85, limit 80 (70 on the base branch)"];
const assertRename = async (dir) => assert.deepEqual(((r) => [r.status, ...r.violations.map((v) => `${v.file}: ${v.message}`)])(await runCheck(dir)), RENAME_EXPECTED);

function unchangedRepo(t) {
  const dir = repo(t);
  write(dir, "app/f.js", handle(19));
  commit(dir, "base");
  git(dir, ["checkout", "-q", "-b", "feature"]);
  write(dir, "app/f.js", handle(19).replace("  let y = 0;\n", "  let y = 0;\n  // note\n") + "function tiny() {\n  return 1;\n}\n");
  commit(dir, "comment");
  return dir;
}
async function assertUnchanged(dir) {
  const r = await runCheck(dir);
  assert.deepEqual([r.status, r.violations], ["pass", []]);
}

test("AC-7.3 a function over the limit on base and unchanged in value passes", async (t) => {
  const dir = unchangedRepo(t);
  await (lizardMissing(t) || assertUnchanged(dir));
});

test("AC-7 an over-limit function that does not grow passes with a stand-in analyzer", async (t) => {
  const dir = unchangedRepo(t);
  await withLizard(stubLizard(t), () => assertUnchanged(dir));
});

function failureRepo(t) {
  const dir = repo(t);
  write(dir, "app/f.js", handle(1));
  commit(dir, "base");
  write(dir, "app/f.js", handle(2));
  commit(dir, "change");
  const context = {
    root: dir,
    mergeBase: git(dir, ["rev-parse", "HEAD~1"]),
    limits: { complexity: LIMITS },
    changes: [mod("app/f.js", [3])],
  };
  return context;
}

test("AC-7.4 a missing lizard never passes silently", async (t) => {
  const { run } = await load();
  const context = failureRepo(t);
  const savedPath = process.env.PATH;
  const savedOverride = process.env.QUALITY_LIZARD;
  process.env.PATH = path.join(context.root, "nothing");
  delete process.env.QUALITY_LIZARD;
  try {
    await assert.rejects(run(context), /lizard/i);
  } finally {
    process.env.PATH = savedPath;
    if (savedOverride !== undefined) process.env.QUALITY_LIZARD = savedOverride;
  }
});

async function assertUnreadableBase(context, lizard) {
  const { run } = await load();
  const bogus = { ...context, mergeBase: "0".repeat(40) };
  await withLizard(lizard, () => assert.rejects(run(bogus), /git show/));
}

// Real-analyzer case: skipped with a visible reason when the pinned lizard is not installed.
test("AC-7.4 an unreadable base file never passes silently", async (t) => {
  const context = failureRepo(t);
  await (lizardMissing(t) || assertUnreadableBase(context, process.env.QUALITY_LIZARD || "lizard"));
});

test("AC-7.4 an unreadable base file rejects with the git error with a stand-in analyzer", async (t) => {
  await assertUnreadableBase(failureRepo(t), stubLizard(t));
});

function bigRepo(t) {
  const dir = repo(t);
  fs.cpSync(path.join(ROOT, "quality"), path.join(dir, "quality"), { recursive: true });
  // the architecture check resolves its rule file and dependency-cruiser from the copied repo
  fs.copyFileSync(path.join(ROOT, ".dependency-cruiser.cjs"), path.join(dir, ".dependency-cruiser.cjs"));
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
  write(dir, "package.json", JSON.stringify({ scripts: { quality: "node quality/run.mjs" } }));
  // passing coverage report so the coverage check cannot be what makes the CLI exit non-zero
  write(dir, "lcov.info", "SF:app/big.ts\nDA:1,1\nDA:2,1\nend_of_record\n");
  commit(dir, "base");
  git(dir, ["checkout", "-q", "-b", "feature"]);
  write(dir, "app/big.ts", `export function big(x: number) {\n  let y = 0;\n${ifs(16)}\n  return y;\n}\n`);
  commit(dir, "add big");
  return dir;
}
function assertCli(dir, lizard) {
  const env = { ...process.env, QUALITY_BASE: "main" };
  delete env.NODE_TEST_CONTEXT;
  if (lizard) env.QUALITY_LIZARD = lizard;
  const r = spawnSync("npm", ["run", "quality", "--silent"], { cwd: dir, encoding: "utf8", env });
  assert.equal(r.status, 1, r.stderr);
  const report = JSON.parse(fs.readFileSync(path.join(dir, "quality-report.json"), "utf8"));
  const entries = report.checks.filter((c) => c.id === "complexity");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "fail");
  assert.equal(entries[0].violations[0].file, "app/big.ts");
  assert.equal(entries[0].violations[0].line, 1);
  assert.match(entries[0].violations[0].message, /cyclomatic complexity 17, limit 15/);
  assert.ok(report.checks.every((c) => !/crashed/.test(c.summary)));
  assert.deepEqual(report.checks.filter((c) => c.status === "fail").map((c) => c.id), ["complexity"]);
}

test("AC-1.4 npm run quality reports the complexity entry and exits non-zero", async (t) => {
  const dir = bigRepo(t);
  await (lizardMissing(t) || assertCli(dir));
});

test("AC-1 npm run quality reports the complexity entry with a stand-in analyzer", async (t) => {
  const dir = bigRepo(t);
  assertCli(dir, stubLizard(t));
});
