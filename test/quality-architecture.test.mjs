import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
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

const summarize = (r) => r.violations.map((v) => [v.file, v.message]).sort();
function assertViolation(v, file, rule, imported) {
  assert.equal(v.file, file);
  assert.ok(v.message.includes(rule), v.message);
  assert.ok(v.message.includes(imported), v.message);
}

test("AC-1.1 dependency-cruiser is pinned, locked and the rule file is tracked", () => {
  const pkg = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  const version = pkg.devDependencies["dependency-cruiser"];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(pkg.dependencies["dependency-cruiser"], undefined);
  assert.deepEqual(lock.packages[""].devDependencies, pkg.devDependencies);
  assert.equal(lock.packages["node_modules/dependency-cruiser"].version, version);
  const tracked = spawnSync("git", ["ls-files", ".dependency-cruiser.cjs"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(tracked.stdout.trim(), ".dependency-cruiser.cjs");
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
  assert.ok(r.title);
  assert.equal(r.status, "pass");
  assert.ok(r.summary);
  assert.deepEqual(r.violations, []);
});

test("AC-2.2 the runner discovers the architecture check", () => {
  const env = { ...process.env, QUALITY_BASE: "HEAD" };
  delete env.NODE_TEST_CONTEXT;
  spawnSync("node", ["quality/run.mjs"], { cwd: ROOT, env, encoding: "utf8" });
  const report = JSON.parse(read("quality-report.json"));
  const entries = report.checks.filter((c) => c.id === "architecture");
  assert.equal(entries.length, 1);
  assert.equal(entries[0].status, "pass");
  assert.deepEqual(entries[0].violations, []);
});

test("AC-2.3 the whole repository is scanned, not only changes", async (t) => {
  const dir = fixture(t, { "app/page.ts": 'import "../pb_hooks/x.js";\n', "pb_hooks/x.js": "module.exports = {};\n" });
  for (const changes of [[], [{ file: "README.md", status: "modified", lines: [1] }]]) {
    const r = await run({ root: dir, changes });
    assert.equal(r.status, "fail");
    assert.equal(r.violations.length, 1);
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
    "app/page.tsx": 'import { x } from "./lib/x.ts";\nimport fs from "node:fs";\nexport default [x, fs];\n',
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
  for (const rule of config.forbidden) {
    assert.equal(items.filter((i) => i.includes(`\`${rule.name}\``)).length, 1, rule.name);
  }
  const all = items.join("\n");
  for (const dir of ["app/", "pb_hooks/", "pb_migrations/", "test/", "scripts/", "*.test.*"]) {
    assert.ok(all.includes(dir), dir);
  }
});

test("AC-6.2 the Import boundaries section leaves the agent-rules block and pre-push routine intact", () => {
  const text = read("AGENTS.md");
  const block = /<!-- BEGIN:nextjs-agent-rules -->[\s\S]*<!-- END:nextjs-agent-rules -->/.exec(text)[0];
  const hash = createHash("sha256").update(block).digest("hex");
  assert.equal(hash, "2fbfa7b274e091643f266d9941fa7f6d72b9f16812e94aad69aa8971cd0a7640");
  assert.ok(text.indexOf("`npm run quality`") > text.indexOf("`npm test`"));
  assert.match(text, /Import boundaries/);
});
