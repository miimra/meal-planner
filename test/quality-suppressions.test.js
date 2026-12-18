"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");

const ROOT = path.resolve(__dirname, "..");
const REAL_PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const j = (...p) => p.join("");

const MARKERS = [
  j("eslint", "-disable"),
  j("@ts", "-ignore"),
  j("@ts", "-expect-error"),
  j("@ts", "-nocheck"),
  j("# ", "noqa"),
  j("# type", ": ignore"),
  j("# pragma", ": no cover"),
  j("#pragma", " warning disable"),
  j("// ", "ignore:"),
  j("istanbul", " ignore"),
  j("c8", " ignore"),
  j("node:coverage", " ignore"),
  j("node:coverage", " disable"),
];
const TS_IGNORE = MARKERS[1];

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
const text = (arr) => arr.join("\n") + "\n";
const clean = (n) => Array.from({ length: n }, (_, i) => `const l${i + 1} = ${i + 1};`);
const tsconfig = (exclude) => JSON.stringify(exclude === undefined ? { compilerOptions: {} } : { compilerOptions: {}, exclude }, null, 2) + "\n";
const pkg = (scripts, extra = {}) => JSON.stringify({ name: "x", version: "0.1.0", scripts, ...extra }, null, 2) + "\n";
const TEST_SCRIPT = REAL_PKG.scripts.test;

const FIXTURES = path.join(ROOT, "quality/fixtures/suppressions");
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name), "utf8");

// The runner is imported from a copy, as the runner tests do, so this file
// does not pull the whole runner into the repository's own coverage totals.
let runnerCopy;
async function load() {
  const { run } = await import(pathToFileURL(path.join(ROOT, "quality/checks/suppressions.mjs")).href);
  if (!runnerCopy) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "suppressions-runner-copy-"));
    process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
    fs.copyFileSync(path.join(ROOT, "quality/run.mjs"), path.join(dir, "run.mjs"));
    runnerCopy = import(pathToFileURL(path.join(dir, "run.mjs")).href);
  }
  const { parseDiff } = await runnerCopy;
  return { run, parseDiff };
}

// Builds a temp repo: base files on main, then `head` applied on feature.
async function scenario(t, base, head) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "suppressions-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.invalid"]);
  git(dir, ["config", "user.name", "T"]);
  for (const [f, c] of Object.entries(base)) write(dir, f, c);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base", "--allow-empty"]);
  git(dir, ["checkout", "-q", "-b", "feature"]);
  head(dir);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "change"]);
  const mergeBase = git(dir, ["merge-base", "main", "HEAD"]);
  const { run, parseDiff } = await load();
  const diff = git(dir, ["diff", "-M", "--unified=0", "--no-color", mergeBase, "HEAD"]);
  return run({ root: dir, mergeBase, changes: parseDiff(diff) });
}

function assertPass(entry) {
  assert.equal(entry.id, "suppressions");
  assert.equal(entry.status, "pass", JSON.stringify(entry.violations));
  assert.deepEqual(entry.violations, []);
}

for (const marker of MARKERS) {
  test(`AC-1.1 marker ${marker} on a changed line fails`, async (t) => {
    const cleanLines = fixture("clean.ts").trimEnd().split("\n");
    const entry = await scenario(t, { "src/a.ts": text(cleanLines) }, (d) => {
      const l = [...cleanLines];
      l[2] = "const x = 1; " + marker;
      write(d, "src/a.ts", text(l));
    });
    assert.equal(entry.id, "suppressions");
    assert.equal(entry.status, "fail");
    assert.ok(entry.title && entry.summary);
    assert.equal(entry.violations.length, 1);
    assert.equal(entry.violations[0].file, "src/a.ts");
    assert.equal(entry.violations[0].line, 3);
    assert.ok(entry.violations[0].message.includes(marker), entry.violations[0].message);
  });
}

test("AC-1.2 head-side line numbers across file types", async (t) => {
  const py = clean(10);
  const entry = await scenario(t, { "src/b.py": text(py), "lib/c.js": text(clean(11)) }, (d) => {
    const head = ["a", "b", "c", "d", ...py];
    head[5] = "x = 1  " + MARKERS[4] + ": E501";
    write(d, "src/b.py", text(head));
    write(d, "lib/c.js", text([...clean(11), "/* " + MARKERS[0] + "-next-line no-console */"]));
  });
  assert.equal(entry.status, "fail");
  assert.equal(entry.violations.length, 2);
  const b = entry.violations.find((v) => v.file === "src/b.py");
  const c = entry.violations.find((v) => v.file === "lib/c.js");
  assert.equal(b.line, 6);
  assert.ok(b.message.includes(MARKERS[4]));
  assert.equal(c.line, 12);
  assert.ok(c.message.includes(MARKERS[0]));
});

test("AC-1.3 added file fully scanned, renamed file reported under new path", async (t) => {
  const old = clean(6);
  const entry = await scenario(t, { "old.ts": text(old) }, (d) => {
    write(d, "src/new.ts", text(["const a = 1;", "// " + TS_IGNORE, "const b = 2;"]));
    git(d, ["mv", "old.ts", "moved.ts"]);
    const l = [...old];
    l[3] = "const y = 1; // " + MARKERS[10] + " next";
    write(d, "moved.ts", text(l));
  });
  assert.equal(entry.status, "fail");
  assert.ok(entry.violations.some((v) => v.file === "src/new.ts" && v.line === 2));
  assert.ok(entry.violations.some((v) => v.file === "moved.ts" && v.line === 4));
  assert.ok(!entry.violations.some((v) => v.file === "old.ts"));
});

test("AC-1.4 deleted file with a marker passes", async (t) => {
  const entry = await scenario(t, { "src/gone.ts": text(["// " + TS_IGNORE, "x"]) }, (d) => fs.rmSync(path.join(d, "src/gone.ts")));
  assertPass(entry);
});

test("AC-1.5 the check, its test and fixtures do not flag themselves", async () => {
  const { run } = await load();
  const fixtures = fs.readdirSync(FIXTURES).map((name) => `quality/fixtures/suppressions/${name}`);
  assert.ok(fixtures.length > 0);
  const files = ["quality/checks/suppressions.mjs", "test/quality-suppressions.test.js", ...fixtures];
  const changes = files.map((file) => {
    const n = fs.readFileSync(path.join(ROOT, file), "utf8").split("\n").length;
    return { file, status: "added", lines: Array.from({ length: n }, (_, i) => i + 1) };
  });
  const entry = await run({ root: ROOT, mergeBase: "HEAD", changes });
  assertPass(entry);
});

test("AC-1.6 runner discovers the module and fails on a new marker", (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "suppressions-runner-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.cpSync(path.join(ROOT, "quality"), path.join(dir, "quality"), { recursive: true });
  // the architecture check resolves its rule file and dependency-cruiser from the copied repo
  fs.copyFileSync(path.join(ROOT, ".dependency-cruiser.cjs"), path.join(dir, ".dependency-cruiser.cjs"));
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
  write(dir, "package.json", pkg({ quality: REAL_PKG.scripts.quality }));
  write(dir, "src/file.ts", text(clean(4)));
  // Input for the unchanged coverage check, so only suppressions can fail.
  write(dir, "lcov.info", "SF:src/file.ts\nDA:1,1\nend_of_record\n");
  git(dir, ["init", "-q", "-b", "main"]);
  git(dir, ["config", "user.email", "t@example.invalid"]);
  git(dir, ["config", "user.name", "T"]);
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  git(dir, ["checkout", "-q", "-b", "feature"]);
  const l = clean(4);
  l[1] = "// " + TS_IGNORE;
  write(dir, "src/file.ts", text(l));
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "change"]);
  const env = { ...process.env, QUALITY_BASE: "main" };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync("npm", ["run", "quality", "--silent"], { cwd: dir, encoding: "utf8", env });
  assert.equal(r.status, 1, `${r.signal} ${r.error} ${r.stderr}`);
  const report = JSON.parse(fs.readFileSync(path.join(dir, "quality-report.json"), "utf8"));
  assert.deepEqual(report.checks.filter((c) => c.status === "fail").map((c) => c.id), ["suppressions"]);
  const entry = report.checks.find((c) => c.id === "suppressions");
  assert.equal(entry.violations.length, 1);
  assert.equal(entry.violations[0].file, "src/file.ts");
  assert.equal(entry.violations[0].line, 2);
  assert.ok(entry.violations[0].message.includes(TS_IGNORE));
});

test("AC-2.1 pre-existing marker on an unchanged line is ignored", async (t) => {
  const l = clean(8);
  l[2] = "// " + TS_IGNORE;
  const entry = await scenario(t, { "src/a.ts": text(l) }, (d) => {
    const h = [...l];
    h[6] = "const changed = true;";
    write(d, "src/a.ts", text(h));
  });
  assertPass(entry);
});

test("AC-2.2 untouched files and removed marker lines are ignored", async (t) => {
  const removed = clean(4);
  removed[1] = "// " + TS_IGNORE;
  const entry = await scenario(
    t,
    { "untouched.ts": text(["// " + TS_IGNORE]), "removed.ts": text(removed), "other.ts": text(clean(3)) },
    (d) => {
      write(d, "removed.ts", text(removed.filter((_, i) => i !== 1)));
      write(d, "other.ts", text(["changed", "const l2 = 2;", "const l3 = 3;"]));
    },
  );
  assertPass(entry);
});

test("AC-2.3 a line next to an existing marker does not inherit it", async (t) => {
  const l = clean(4);
  l[1] = "// " + TS_IGNORE;
  const entry = await scenario(t, { "src/a.ts": text(l) }, (d) => write(d, "src/a.ts", text(["const first = 0;", ...l])));
  assertPass(entry);
});

const withFlag = (flags) => `${TEST_SCRIPT} ${flags}`;
const pkgBase = { "package.json": pkg({ test: TEST_SCRIPT }) };

test("AC-3.1 added coverage exclude fails", async (t) => {
  const entry = await scenario(t, pkgBase, (d) => write(d, "package.json", pkg({ test: withFlag("--test-coverage-exclude=app/legacy/**") })));
  assert.equal(entry.status, "fail");
  assert.ok(entry.violations.some((v) => v.file === "package.json" && v.message.includes("app/legacy/**")));
});

test("AC-3.2 space/quoted forms, other scripts and second patterns", async (t) => {
  const a = await scenario(t, pkgBase, (d) => write(d, "package.json", pkg({ test: withFlag('--test-coverage-exclude "scripts/**"') })));
  assert.equal(a.status, "fail");
  assert.ok(a.violations.some((v) => v.file === "package.json" && v.message.includes("scripts/**")));

  const b = await scenario(t, pkgBase, (d) => write(d, "package.json", pkg({ test: TEST_SCRIPT, cov: "node --test --test-coverage-exclude=gen/**" })));
  assert.equal(b.status, "fail");
  assert.ok(b.violations.some((v) => v.file === "package.json" && v.message.includes("gen/**")));

  const base = { "package.json": pkg({ test: withFlag("--test-coverage-exclude=a/**") }) };
  const c = await scenario(t, base, (d) =>
    write(d, "package.json", pkg({ test: withFlag("--test-coverage-exclude=a/** --test-coverage-exclude=b/**") })),
  );
  assert.equal(c.status, "fail");
  assert.ok(c.violations.some((v) => v.message.includes("b/**")));
  assert.ok(!c.violations.some((v) => v.message.includes("a/**")));
});

test("AC-3.3 added coverage include fails", async (t) => {
  const entry = await scenario(t, pkgBase, (d) => write(d, "package.json", pkg({ test: withFlag("--test-coverage-include=app/lib/**") })));
  assert.equal(entry.status, "fail");
  assert.ok(entry.violations.some((v) => v.file === "package.json" && v.message.includes("app/lib/**")));
});

test("AC-3.4 unrelated package.json edits pass", async (t) => {
  const script = withFlag("--test-coverage-exclude=keep/**");
  const entry = await scenario(t, { "package.json": pkg({ test: script }) }, (d) =>
    write(d, "package.json", pkg({ test: script, "lint-docs": "echo hi" }, { version: "0.2.0", dependencies: { left: "^1" } }).replace("0.1.0", "0.2.0")),
  );
  assertPass(entry);
});

const tsBase = (exclude) => ({ "tsconfig.json": tsconfig(exclude) });

test("AC-4.1 added tsconfig exclude fails", async (t) => {
  const entry = await scenario(t, tsBase(["node_modules"]), (d) => write(d, "tsconfig.json", tsconfig(["node_modules", "app/legacy"])));
  assert.equal(entry.status, "fail");
  assert.ok(entry.violations.some((v) => v.file === "tsconfig.json" && v.message.includes("app/legacy")));
  assert.ok(!entry.violations.some((v) => v.message.includes("node_modules")));
});

test("AC-4.2 new exclude key and new tsconfig are caught", async (t) => {
  const a = await scenario(t, tsBase(undefined), (d) => write(d, "tsconfig.json", tsconfig(["scripts"])));
  assert.equal(a.status, "fail");
  assert.ok(a.violations.some((v) => v.file === "tsconfig.json" && v.message.includes("scripts")));
  const b = await scenario(t, { "readme.md": "x\n" }, (d) => write(d, "tsconfig.json", tsconfig(["x"])));
  assert.equal(b.status, "fail");
  assert.ok(b.violations.some((v) => v.file === "tsconfig.json" && v.message.includes('"x"')));
});

test("AC-4.3 replacing an entry names only the new one", async (t) => {
  const entry = await scenario(t, tsBase(["node_modules", "old"]), (d) => write(d, "tsconfig.json", tsconfig(["node_modules", "fresh"])));
  assert.equal(entry.status, "fail");
  assert.equal(entry.violations.length, 1);
  assert.ok(entry.violations[0].message.includes("fresh"));
  assert.ok(!entry.violations.some((v) => v.message.includes("old")));
});

test("AC-5.1 removing a tsconfig exclude passes", async (t) => {
  assertPass(await scenario(t, tsBase(["node_modules", "legacy"]), (d) => write(d, "tsconfig.json", tsconfig(["node_modules"]))));
});

test("AC-5.2 removing a coverage exclude or reordering passes", async (t) => {
  const two = { "package.json": pkg({ test: withFlag("--test-coverage-exclude=a/** --test-coverage-exclude=b/**") }) };
  assertPass(await scenario(t, two, (d) => write(d, "package.json", pkg({ test: withFlag("--test-coverage-exclude=a/**") }))));
  assertPass(await scenario(t, tsBase(["a", "b"]), (d) => write(d, "tsconfig.json", tsconfig(["b", "a"]))));
});

test("AC-5.3 removing all excludes passes", async (t) => {
  const base = { ...tsBase(["node_modules"]), "package.json": pkg({ test: withFlag("--test-coverage-exclude=a/**") }) };
  assertPass(
    await scenario(t, base, (d) => {
      write(d, "tsconfig.json", tsconfig(undefined));
      write(d, "package.json", pkg({ test: TEST_SCRIPT }));
    }),
  );
});

test("AC-4.4 commented tsconfig with glob entries containing comment-like text", async (t) => {
  const head = '// keep\n{\n  /* block */\n  "compilerOptions": {},\n  "exclude": ["lib/*/a", "evil", "**/x", "a\\"b//c",],\n}\n';
  const base = '// keep\n{\n  "exclude": ["lib/*/a", "**/x"]\n}\n';
  const entry = await scenario(t, { "tsconfig.json": base }, (d) => write(d, "tsconfig.json", head));
  assert.equal(entry.status, "fail");
  assert.deepEqual(entry.violations.map((v) => v.message).sort(), ['tsconfig exclude entry "a"b//c" added', 'tsconfig exclude entry "evil" added']);
});

test("AC-4.5 unterminated block comment and unparsable files give a Cannot parse violation", async (t) => {
  const entry = await scenario(t, { "tsconfig.json": tsconfig(["a"]), "package.json": pkg({}) }, (d) => {
    write(d, "tsconfig.json", '{ "exclude": ["a"] /* never closed');
    write(d, "package.json", "{ not json");
  });
  assert.equal(entry.status, "fail");
  assert.deepEqual(entry.violations.map((v) => v.file).sort(), ["package.json", "tsconfig.json"]);
  assert.ok(entry.violations.every((v) => v.message.startsWith("Cannot parse")));
});

test("AC-4.6 trailing-comma removal leaves quoted values alone", async (t) => {
  const base = tsconfig(["keep,]", "remove-me"]);
  const same = await scenario(t, { "tsconfig.json": base }, (d) => write(d, "tsconfig.json", "// c\n" + tsconfig(["keep,]"])));
  assertPass(same);
  const added = await scenario(t, { "tsconfig.json": base }, (d) => write(d, "tsconfig.json", fixture("tsconfig-commented.jsonc")));
  assert.equal(added.status, "fail");
  assert.deepEqual(added.violations.map((v) => v.message), ['tsconfig exclude entry "new,]" added']);
});

test("AC-3.5 a pattern moved between scripts is caught in the script that gains it", async (t) => {
  const entry = await scenario(
    t,
    { "package.json": pkg({ test: TEST_SCRIPT, cov: "node --test --test-coverage-exclude=src/**" }) },
    (d) => write(d, "package.json", pkg({ test: withFlag("--test-coverage-exclude=src/**"), cov: "node --test" })),
  );
  assert.equal(entry.status, "fail");
  assert.equal(entry.violations.length, 1);
  assert.ok(entry.violations[0].message.includes("src/**") && entry.violations[0].message.includes('"test"'));
});

test("AC-3.6 flags are read as whole shell words", async (t) => {
  const scripts = JSON.parse(fixture("scripts-quoted.json"));
  const entry = await scenario(t, { "package.json": pkg({ test: TEST_SCRIPT }) }, (d) => write(d, "package.json", pkg(scripts)));
  assert.equal(entry.status, "fail");
  assert.deepEqual(entry.violations.map((v) => v.message).sort(), [
    'Coverage exclude pattern "src/old files/**" added to package.json script "test"',
    'Coverage include pattern "lib/a b/**" added to package.json script "single"',
  ]);
  const dangling = await scenario(t, { "package.json": pkg({ test: TEST_SCRIPT }) }, (d) =>
    write(d, "package.json", pkg({ test: "node --test --test-coverage-exclude" })),
  );
  assertPass(dangling);
});

test("AC-1.7 symlinks are scanned by link text and never followed", async (t) => {
  const marked = clean(3);
  marked[0] = "// " + TS_IGNORE;
  const entry = await scenario(t, { "src/existing.ts": text(marked) }, (d) => {
    fs.symlinkSync("src/existing.ts", path.join(d, "alias.ts"));
    fs.symlinkSync("src", path.join(d, "dirlink"));
    fs.symlinkSync("../package.json", path.join(d, "tsconfig.json"));
  });
  assertPass(entry);
});

test("AC-1.8 a submodule-like directory entry does not crash the check", async () => {
  const { run } = await load();
  const entry = await run({ root: ROOT, mergeBase: "HEAD", changes: [{ file: "quality", status: "added", lines: [1] }, { file: "no/such/file.ts", status: "added", lines: [1] }] });
  assertPass(entry);
});

test("AC-4.7 only tsconfig.json is compared, not other tsconfig-prefixed json", async (t) => {
  const entry = await scenario(t, { "readme.md": "x\n" }, (d) => write(d, "data/tsconfiguration.json", '{"exclude":["old"]}\n'));
  assertPass(entry);
});

test("AC-3.7 an unparsable base package.json counts as allowing nothing", async (t) => {
  const entry = await scenario(t, { "package.json": "{ broken" }, (d) => write(d, "package.json", pkg({ test: withFlag("--test-coverage-exclude=x/**") })));
  assert.equal(entry.status, "fail");
  assert.ok(entry.violations.some((v) => v.message.includes("x/**")));
});

test("AC-4.8 a template renamed onto tsconfig.json is compared against the base tsconfig.json", async (t) => {
  const entry = await scenario(t, { "sample.json": tsconfig(["a"]) }, (d) => {
    git(d, ["mv", "sample.json", "tsconfig.json"]);
  });
  assert.equal(entry.status, "fail");
  assert.equal(entry.violations[0].file, "tsconfig.json");
  assert.ok(entry.violations[0].message.includes('"a"'));
});

test("AC-3.8 a template renamed onto package.json is compared against the base package.json", async (t) => {
  const entry = await scenario(t, { "sample.json": pkg({ test: withFlag("--test-coverage-exclude=src/**") }) }, (d) => {
    git(d, ["mv", "sample.json", "package.json"]);
  });
  assert.equal(entry.status, "fail");
  assert.ok(entry.violations[0].message.includes("src/**"));
});

test("AC-3.9 escaped spaces stay inside one argument", async (t) => {
  const entry = await scenario(t, { "package.json": pkg({ test: TEST_SCRIPT }) }, (d) =>
    write(d, "package.json", pkg({ test: withFlag("--test-coverage-exclude=src/old\\ files/**") })),
  );
  assert.equal(entry.status, "fail");
  assert.equal(entry.violations.length, 1);
  assert.ok(entry.violations[0].message.includes("src/old files/**"), entry.violations[0].message);
});

test("AC-3.10 comments and other commands are inert; uncommenting activates a flag", async (t) => {
  const flag = "--test-coverage-exclude=src/**";
  const inert = await scenario(t, { "package.json": pkg({ test: TEST_SCRIPT }) }, (d) =>
    write(d, "package.json", pkg({ test: `${TEST_SCRIPT} # ${flag}`, say: `echo "${flag}"`, other: "node x.js" })),
  );
  assertPass(inert);
  const active = await scenario(t, { "package.json": pkg({ test: `${TEST_SCRIPT} # ${flag}` }) }, (d) =>
    write(d, "package.json", pkg({ test: `${TEST_SCRIPT} ${flag}` })),
  );
  assert.equal(active.status, "fail");
  assert.ok(active.violations[0].message.includes("src/**"));
});

test("AC-3.11 a duplicate of an existing pattern in one script passes", async (t) => {
  const flag = "--test-coverage-exclude=lib.cjs";
  const entry = await scenario(t, { "package.json": pkg({ test: withFlag(flag) }) }, (d) =>
    write(d, "package.json", pkg({ test: withFlag(`${flag} ${flag}`) })),
  );
  assertPass(entry);
});

async function expectNodeOptionsFail(t, script, pattern) {
  const entry = await scenario(t, { "package.json": pkg({ test: withFlag("") }) }, (d) =>
    write(d, "package.json", pkg({ test: script })),
  );
  assert.equal(entry.status, "fail");
  assert.ok(entry.violations[0].message.includes(pattern), entry.violations[0].message);
}

const HIDDEN = "src/hidden/**";

test("AC-3.12 underscore spelling with = is detected", (t) =>
  expectNodeOptionsFail(t, withFlag("--test_coverage_exclude=src/hidden/**"), HIDDEN));

test("AC-3.12 underscore spelling with a space is detected", (t) =>
  expectNodeOptionsFail(t, withFlag("--test_coverage_exclude src/hidden/**"), HIDDEN));

test("AC-3.12 bare NODE_OPTIONS value is detected", (t) =>
  expectNodeOptionsFail(t, `NODE_OPTIONS=--test-coverage-exclude=${HIDDEN} ${withFlag("")}`, HIDDEN));

test("AC-3.12 quoted NODE_OPTIONS value is detected", (t) =>
  expectNodeOptionsFail(t, `NODE_OPTIONS='--test-coverage-exclude=${HIDDEN}' ${withFlag("")}`, HIDDEN));

test("AC-3.13 NODE_OPTIONS after env wrapper is detected", (t) =>
  expectNodeOptionsFail(t, `env NODE_OPTIONS=--test-coverage-exclude=${HIDDEN} ${withFlag("")}`, HIDDEN));

test("AC-3.13 NODE_OPTIONS after export before && is detected", (t) =>
  expectNodeOptionsFail(t, `export NODE_OPTIONS=--test-coverage-exclude=${HIDDEN} && ${withFlag("")}`, HIDDEN));

test("AC-3.13 NODE_OPTIONS after cross-env wrapper is detected", (t) =>
  expectNodeOptionsFail(t, `cross-env NODE_OPTIONS=--test-coverage-exclude=${HIDDEN} ${withFlag("")}`, HIDDEN));

test("AC-3.13 a coverage flag inside sh -c is detected", (t) =>
  expectNodeOptionsFail(t, `sh -c "node --test --experimental-test-coverage --test-coverage-exclude=src/hidden/**"`, HIDDEN));

test("AC-3.13 a coverage flag inside bash -c is detected", (t) =>
  expectNodeOptionsFail(t, `bash -c 'node --test --test-coverage-exclude=src/hidden/**'`, HIDDEN));

test("AC-3.13 a coverage flag inside eval is detected", (t) =>
  expectNodeOptionsFail(t, `eval "node --test --test-coverage-exclude=src/hidden/**"`, HIDDEN));

test("AC-3.13 a coverage flag in an echoed shell string stays inert", async (t) => {
  const entry = await scenario(t, { "package.json": pkg({ test: withFlag("") }) }, (d) =>
    write(d, "package.json", pkg({ test: withFlag(""), say: `echo "sh -c 'node --test --test-coverage-exclude=src/hidden/**'"` })),
  );
  assertPass(entry);
});

test("AC-3.12 an unrelated env assignment is untouched", async (t) => {
  const entry = await scenario(t, { "package.json": pkg({ test: withFlag("") }) }, (d) =>
    write(d, "package.json", pkg({ test: `FOO=--test-coverage-exclude=x ${withFlag("")}` })),
  );
  assertPass(entry);
});

test("AC-4.9 a UTF-8 BOM in tsconfig.json is tolerated", async (t) => {
  const entry = await scenario(t, { "tsconfig.json": "﻿" + tsconfig(["node_modules", "remove-me"]) }, (d) =>
    write(d, "tsconfig.json", "﻿" + tsconfig(["node_modules"])),
  );
  assertPass(entry);
});

test("AC-4.10 a line comment ends at a carriage return", async (t) => {
  const entry = await scenario(t, { "tsconfig.json": "{}\n" }, (d) =>
    write(d, "tsconfig.json", '{ // TypeScript config\r"exclude": ["src/legacy"] }\n'),
  );
  assert.equal(entry.status, "fail");
  assert.ok(entry.violations[0].message.includes("src/legacy"), entry.violations[0].message);
});
