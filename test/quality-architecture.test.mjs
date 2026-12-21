import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { run } from "../quality/checks/architecture.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const config = require(path.join(ROOT, ".dependency-cruiser.cjs"));
const RULE_APP = "app-not-to-server-side";
const RULE_PB = "pocketbase-not-to-app";
const RULE_TEST = "non-test-not-to-test-file";

const TSCONFIG = JSON.stringify({
  compilerOptions: { allowImportingTsExtensions: true, moduleResolution: "bundler", module: "esnext", paths: { "@/*": ["./*"] } },
});

function fixture(t, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "architecture-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [file, content] of Object.entries({ "tsconfig.json": TSCONFIG, ...files })) {
    const p = path.join(dir, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

function cleanEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  return env;
}

function git(dir, ...args) {
  const g = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: cleanEnv() });
  assert.equal(g.status, 0, g.stderr);
}

// A throwaway repository with one commit on main, so nothing depends on the checkout's git metadata.
function gitRepo(t, files) {
  const dir = fixture(t, files);
  for (const args of [["init", "-q", "-b", "main"], ["config", "user.email", "t@example.invalid"], ["config", "user.name", "T"], ["add", "-A"], ["commit", "-qm", "base"]]) git(dir, ...args);
  return dir;
}

function assertViolation(v, file, rule, imported) {
  assert.equal(v.file, file);
  assert.ok(v.message.includes(rule), v.message);
  assert.ok(v.message.includes(imported), v.message);
}

test("AC-1.1 dependency-cruiser is pinned, locked and the rule file is tracked", (t) => {
  const pkg = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  const version = pkg.devDependencies["dependency-cruiser"];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.dependencies["dependency-cruiser"], undefined);
  assert.deepEqual(lock.packages[""].devDependencies, pkg.devDependencies);
  assert.equal(lock.packages["node_modules/dependency-cruiser"].version, version);
  assert.ok(fs.existsSync(path.join(ROOT, ".dependency-cruiser.cjs")));
  const repo = gitRepo(t, { ".gitignore": read(".gitignore") });
  const ignored = spawnSync("git", ["check-ignore", "-q", ".dependency-cruiser.cjs"], { cwd: repo, env: cleanEnv() });
  assert.equal(ignored.status, 1, ".gitignore must not ignore .dependency-cruiser.cjs");
  assert.ok(Array.isArray(config.forbidden));
});

test("AC-1.2 the rule file has exactly three error rules", () => {
  assert.equal(config.forbidden.length, 3);
  const names = config.forbidden.map((r) => r.name);
  assert.equal(new Set(names).size, 3);
  for (const rule of config.forbidden) {
    assert.ok(rule.name);
    assert.equal(rule.severity, "error");
    assert.equal(rule.allowed, undefined);
  }
  assert.equal(config.allowed, undefined);
});

test("AC-2.1 the check passes on the real repository", async () => {
  const r = await run({ root: ROOT, changes: [], limits: {} });
  assert.equal(r.id, "architecture");
  assert.equal(typeof r.title, "string");
  assert.ok(r.title.length > 0);
  assert.equal(r.status, "pass");
  assert.equal(typeof r.summary, "string");
  assert.ok(r.summary.length > 0);
  assert.ok(Number(/across (\d+) modules/.exec(r.summary)?.[1]) > 0, r.summary);
  assert.deepEqual(r.violations, []);
});

test("AC-2.2 the runner discovers the architecture check", (t) => {
  // The real runner and checks run inside a throwaway repository: its report, git history and
  // scanned tree are all the fixture's, never the checkout's.
  const files = { "README.md": "base\n", "app/page.ts": "export const p = 1;\n", ".dependency-cruiser.cjs": read(".dependency-cruiser.cjs"), "quality/limits.json": read("quality/limits.json") };
  for (const f of ["run.mjs", ...fs.readdirSync(path.join(ROOT, "quality/checks")).map((c) => `checks/${c}`)]) files[`quality/${f}`] = read(`quality/${f}`);
  const repo = gitRepo(t, files);
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(repo, "node_modules"));
  const env = { ...cleanEnv(), QUALITY_BASE: "main" };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync("node", ["quality/run.mjs"], { cwd: repo, env, encoding: "utf8" });
  assert.equal(child.error, undefined);
  assert.equal(child.signal, null);
  const report = JSON.parse(fs.readFileSync(path.join(repo, "quality-report.json"), "utf8"));
  const entries = report.checks.filter((c) => c.id === "architecture");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "pass");
  assert.deepEqual(entries[0].violations, []);
});

test("AC-2.3 the whole repository is scanned, not only changes", async (t) => {
  const dir = fixture(t, { "app/page.ts": 'import "../pb_hooks/x.js";\n', "pb_hooks/x.js": "module.exports = {};\n", "quality/other.mjs": "export const o = 1;\n" });
  for (const changes of [[], [{ file: "quality/other.mjs", status: "modified", lines: [1] }]]) {
    const r = await run({ root: dir, changes });
    assert.equal(r.status, "fail");
    assert.equal(r.violations.length, 1);
    assertViolation(r.violations[0], "app/page.ts", RULE_APP, "pb_hooks/x.js");
  }
});

test("AC-2.4 template-literal requires and alias imports do not break the check", async (t) => {
  const dir = fixture(t, {
    "pb_hooks/a.pb.js": "const m = require(`${__hooks}/mcp/b.js`);\n",
    "pb_hooks/mcp/b.js": "module.exports = {};\n",
    "app/page.ts": 'import { a } from "./lib.ts";\nimport { b } from "@/lib.ts";\nexport const c = a + b;\n',
    "app/lib.ts": "export const a = 1;\nexport const b = 2;\n",
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "pass");
  assert.deepEqual(r.violations, []);
});

test("AC-2.5 an unusable root never passes", async () => {
  const missing = path.join(os.tmpdir(), `does-not-exist-${process.pid}-${Date.now()}`);
  const outcome = await run({ root: missing }).then((r) => r, (e) => e);
  if (outcome instanceof Error) return;
  assert.equal(outcome.status, "fail");
});

test("AC-3.1 app importing pb_hooks is reported", async (t) => {
  const dir = fixture(t, {
    "app/lib/foo.ts": 'import { x } from "../../pb_hooks/shared/json.js";\nexport const y = x;\n',
    "pb_hooks/shared/json.js": "exports.x = 1;\n",
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 1);
  assertViolation(r.violations[0], "app/lib/foo.ts", RULE_APP, "pb_hooks/shared/json.js");
  assert.match(r.summary, /1/);
});

test("AC-3.2 app may not import pb_migrations, test or scripts", async (t) => {
  const dir = fixture(t, {
    "app/a.ts": 'import "../pb_migrations/m.js";\n',
    "app/b.ts": 'import "../test/helper.js";\n',
    "app/c.ts": 'import "../scripts/s.mjs";\n',
    "pb_migrations/m.js": "",
    "test/helper.js": "",
    "scripts/s.mjs": "",
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 3);
  const by = Object.fromEntries(r.violations.map((v) => [v.file, v]));
  assertViolation(by["app/a.ts"], "app/a.ts", RULE_APP, "pb_migrations/m.js");
  assertViolation(by["app/b.ts"], "app/b.ts", RULE_APP, "test/helper.js");
  assertViolation(by["app/c.ts"], "app/c.ts", RULE_APP, "scripts/s.mjs");
});

test("AC-3.3 the @/* alias cannot bypass the app rule", async (t) => {
  const dir = fixture(t, {
    "app/page.tsx": 'import { y } from "@/pb_hooks/shared/y.ts";\nexport default y;\n',
    "pb_hooks/shared/y.ts": "export const y = 1;\n",
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 1);
  assertViolation(r.violations[0], "app/page.tsx", RULE_APP, "pb_hooks/shared/y.ts");
});

test("AC-3.4 allowed imports do not trigger the app rule", async (t) => {
  const dir = fixture(t, {
    "app/page.tsx": 'import { x } from "./lib/x.ts";\nimport fs from "node:fs";\nimport { p } from "somepkg";\nexport default [x, fs, p];\n',
    "node_modules/somepkg/package.json": '{"name":"somepkg","main":"index.js"}',
    "node_modules/somepkg/index.js": "exports.p = 1;\n",
    "app/lib/x.ts": "export const x = 1;\n",
    "pb_hooks/a.js": 'require("./b.js");\n',
    "pb_hooks/b.js": "",
    "test/t.test.js": 'require("../pb_hooks/a.js");\nrequire("../app/lib/x.ts");\n',
    "scripts/s.mjs": 'import "../pb_hooks/a.js";\n',
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "pass", JSON.stringify(r.violations));
  assert.deepEqual(r.violations, []);
});

test("AC-4.1 pb_hooks importing app is reported", async (t) => {
  const dir = fixture(t, {
    "pb_hooks/mcp/tools/z.js": 'const z = require("../../../app/lib/rotation.ts");\n',
    "app/lib/rotation.ts": "export const r = 1;\n",
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 1);
  assertViolation(r.violations[0], "pb_hooks/mcp/tools/z.js", RULE_PB, "app/lib/rotation.ts");
});

test("AC-4.2 pb_migrations importing app is reported", async (t) => {
  const dir = fixture(t, { "pb_migrations/1_x.js": 'import "../app/lib/categories.ts";\n', "app/lib/categories.ts": "export const c = 1;\n" });
  const r = await run({ root: dir });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 1);
  assertViolation(r.violations[0], "pb_migrations/1_x.js", RULE_PB, "app/lib/categories.ts");
});

test("AC-4.3 app-like names inside pb_hooks are not violations", async (t) => {
  const dir = fixture(t, {
    "pb_hooks/a.js": 'require("./app-helper.js");\nrequire("./application/b.js");\n',
    "pb_hooks/app-helper.js": "",
    "pb_hooks/application/b.js": "",
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "pass");
  assert.deepEqual(r.violations, []);
});

test("AC-5.1 a non-test module importing a test file is reported", async (t) => {
  const dir = fixture(t, {
    "app/lib/util.ts": 'import { helper } from "./util.test.ts";\nexport const u = helper;\n',
    "app/lib/util.test.ts": "export const helper = 1;\n",
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 1);
  assertViolation(r.violations[0], "app/lib/util.ts", RULE_TEST, "app/lib/util.test.ts");
});

test("AC-5.2 require and .test.js/.test.mjs files are covered", async (t) => {
  const dir = fixture(t, {
    "pb_hooks/meal_planning/x.js": 'require("./x.test.js");\n',
    "pb_hooks/meal_planning/x.test.js": "",
    "quality/y.mjs": 'import "./y.test.mjs";\n',
    "quality/y.test.mjs": "",
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 2);
  const by = Object.fromEntries(r.violations.map((v) => [v.file, v]));
  assertViolation(by["pb_hooks/meal_planning/x.js"], "pb_hooks/meal_planning/x.js", RULE_TEST, "pb_hooks/meal_planning/x.test.js");
  assertViolation(by["quality/y.mjs"], "quality/y.mjs", RULE_TEST, "quality/y.test.mjs");
});

test("AC-5.3 test files may import tests and normal modules", async (t) => {
  const dir = fixture(t, {
    "pb_hooks/a.test.js": 'require("./a.js");\nrequire("./helpers.test.js");\n',
    "pb_hooks/a.js": "",
    "pb_hooks/helpers.test.js": "",
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "pass");
  assert.deepEqual(r.violations, []);
});

test("AC-6.1 AGENTS.md lists exactly the configured rules", () => {
  const text = read("AGENTS.md");
  const m = /^(#{1,6})\s+Import boundaries\s*$/m.exec(text);
  assert.ok(m, "section missing");
  const rest = text.slice(m.index + m[0].length);
  const next = new RegExp(`^#{1,${m[1].length}}\\s`, "m").exec(rest);
  const section = next ? rest.slice(0, next.index) : rest;
  const items = section.split("\n").filter((l) => /^\s*(?:[-*]|\d+\.)\s/.test(l));
  assert.equal(items.length, config.forbidden.length);
  const expected = {
    [RULE_APP]: ["app/", "pb_hooks/", "pb_migrations/", "test/", "scripts/"],
    [RULE_PB]: ["pb_hooks/", "pb_migrations/", "app/"],
    [RULE_TEST]: ["*.test.*"],
  };
  assert.deepEqual(config.forbidden.map((r) => r.name).sort(), Object.keys(expected).sort());
  for (const rule of config.forbidden) {
    const own = items.filter((i) => i.includes(`\`${rule.name}\``));
    assert.equal(own.length, 1, rule.name);
    const names = config.forbidden.filter((r) => own[0].includes(`\`${r.name}\``));
    assert.equal(names.length, 1, own[0]);
    const body = own[0].slice(own[0].indexOf(":") + 1);
    for (const dir of expected[rule.name]) assert.ok(body.includes(dir), `${rule.name}: ${dir}`);
  }
  // direction: the importer comes first, the target after "from"/"import"
  const [appItem, pbItem] = [RULE_APP, RULE_PB].map((n) => items.find((i) => i.includes(`\`${n}\``)));
  assert.match(appItem, /`app\/` must not import from `pb_hooks\/`, `pb_migrations\/`, `test\/` or `scripts\/`/);
  assert.match(pbItem, /`pb_hooks\/` and `pb_migrations\/` must not import from `app\/`/);
  const testItem = items.find((i) => i.includes(`\`${RULE_TEST}\``));
  assert.match(testItem, /non-test modules must not import test files \(`\*\.test\.\*`\)/);
  // the complete description of each rule, so extra exceptions or prohibitions fail
  const desc = (i) => i.slice(i.indexOf(":") + 1).trim().replace(/\s+/g, " ");
  assert.equal(desc(appItem), "`app/` must not import from `pb_hooks/`, `pb_migrations/`, `test/` or `scripts/`.");
  assert.equal(desc(pbItem), "`pb_hooks/` and `pb_migrations/` must not import from `app/`.");
  assert.equal(desc(testItem), "non-test modules must not import test files (`*.test.*`).");
});

// AC-6.2 is covered by the unchanged "AC-8.1 AGENTS.md documents the pre-push routine" test in test/quality-config.test.js.

test("a source directory named build, out or coverage is still scanned", async (t) => {
  const dir = fixture(t, {
    "app/build/page.ts": 'import "../../pb_hooks/x.js";\n',
    "pb_hooks/x.js": "",
    "pb_migrations/a.js": 'require("../app/build/item.ts");\n',
    "app/build/item.ts": "export const i = 1;\n",
    "quality/src/coverage/use.js": 'require("./use.test.js");\n',
    "quality/src/coverage/use.test.js": "",
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "fail");
  assert.deepEqual(r.violations.map((v) => v.file).sort(), ["app/build/page.ts", "pb_migrations/a.js", "quality/src/coverage/use.js"]);
});

test("generated root directories are not scanned", async (t) => {
  const files = { "pb_hooks/x.js": "" };
  for (const d of ["backups", "pb_data", ".vercel", "quality-baseline", ".next", "coverage"]) {
    files[`${d}/a.js`] = 'require("./b.test.js");\n';
    files[`${d}/b.test.js`] = "";
  }
  const dir = fixture(t, files);
  const r = await run({ root: dir });
  assert.equal(r.status, "pass");
  assert.deepEqual(r.violations, []);
});

test("directory imports resolved through package.json types are checked", async (t) => {
  const dir = fixture(t, {
    "app/page.ts": 'import type { S } from "../pb_hooks/local";\nexport type T = S;\n',
    "pb_hooks/local/package.json": '{"types":"shapes.d.ts"}',
    "pb_hooks/local/shapes.d.ts": "export type S = number;\n",
  });
  const r = await run({ root: dir });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 1);
  assertViolation(r.violations[0], "app/page.ts", RULE_APP, "pb_hooks/local/shapes.d.ts");
});

test("type-only imports follow declaration entry points, runtime imports follow main", async (t) => {
  const dir = fixture(t, {
    "app/page.ts": 'import type { S } from "../pb_hooks/both";\nimport { r } from "../pb_hooks/rt";\nexport type T = S;\nexport const x = r;\n',
    "pb_hooks/both/package.json": '{"main":"index.js","types":"shapes.d.ts"}',
    "pb_hooks/both/index.js": "",
    "pb_hooks/both/shapes.d.ts": "export type S = number;\n",
    "pb_hooks/rt/package.json": '{"main":"index.js","types":"safe.d.ts"}',
    "pb_hooks/rt/index.js": "exports.r = 1;\n",
    "pb_hooks/rt/safe.d.ts": "export const r: number;\n",
    "pb_hooks/ok/package.json": '{"main":"index.test.js","types":"shapes.d.ts"}',
    "pb_hooks/ok/index.test.js": "",
    "pb_hooks/ok/shapes.d.ts": "export type S = number;\n",
    "quality/q.ts": 'import type { S } from "../pb_hooks/ok";\nexport type T = S;\n',
  });
  const r = await run({ root: dir });
  const got = r.violations.map((v) => `${v.file} ${v.message.split("imports ")[1]}`).sort();
  assert.equal(got.length, 2, JSON.stringify(got));
  assert.match(got[0], /^app\/page\.ts pb_hooks\/both\/shapes\.d\.ts,/);
  assert.match(got[1], /^app\/page\.ts pb_hooks\/rt\/index\.js,/);
});

test("a type-only import across the boundary is reported", async (t) => {
  const dir = fixture(t, { "app/page.ts": 'import type { X } from "../pb_hooks/types.ts";\nexport type Y = X;\n', "pb_hooks/types.ts": "export type X = number;\n" });
  const r = await run({ root: dir });
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 1);
  assertViolation(r.violations[0], "app/page.ts", RULE_APP, "pb_hooks/types.ts");
});

test("an unresolved specifier is not reported as a violation", async (t) => {
  const dir = fixture(t, { "app/use.js": 'require("pb_hooks/nonexistent.js");\n', "app/page.ts": 'import "./missing.test.ts";\n' });
  const r = await run({ root: dir });
  assert.equal(r.status, "pass", JSON.stringify(r.violations));
});

test("*.test.* is matched on the file name, not on directory names", async (t) => {
  const dir = fixture(t, {
    "app/use.js": 'require("./fixtures.test.data/normal.js");\n',
    "app/fixtures.test.data/normal.js": 'require("../mod.test.js");\n',
    "app/mod.test.js": "",
  });
  const r = await run({ root: dir });
  // use.js importing a normal file in a ".test." directory is fine; normal.js importing a test file is not
  assert.equal(r.status, "fail");
  assert.equal(r.violations.length, 1);
  assertViolation(r.violations[0], "app/fixtures.test.data/normal.js", RULE_TEST, "app/mod.test.js");
  const ok = await run({ root: fixture(t, { "app/use.js": 'require("./fixtures.test.data/normal.js");\n', "app/fixtures.test.data/normal.js": "" }) });
  assert.equal(ok.status, "pass");
});
