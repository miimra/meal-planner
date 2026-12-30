"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const RULES = require(path.join(ROOT, ".dependency-cruiser.cjs"));
const RULE_APP = "app-not-to-server-side";
const RULE_PB = "pocketbase-not-to-app";
const RULE_TEST = "non-test-not-to-test-file";
const TSCONFIG = JSON.stringify({
  compilerOptions: { allowImportingTsExtensions: true, moduleResolution: "bundler", module: "esnext", paths: { "@/*": ["./*"] } },
});

// The architecture command exactly as quality/config.toml writes it: the quoted strings of its `command = [...]` list.
function configuredCommand() {
  const body = /\[\[architecture\]\][\s\S]*?\ncommand = \[([\s\S]*?)\n\]/.exec(read("quality/config.toml"))[1];
  const args = body.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  return JSON.parse(`[${args.replace(/,\s*$/, "")}]`);
}

function fixture(t, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-architecture-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.copyFileSync(path.join(ROOT, ".dependency-cruiser.cjs"), path.join(dir, ".dependency-cruiser.cjs"));
  // The command names node_modules/..., which the fixture shares with the repository's installed copy.
  fs.symlinkSync(path.join(ROOT, "node_modules"), path.join(dir, "node_modules"), "dir");
  for (const [file, content] of Object.entries({ "tsconfig.json": TSCONFIG, ...files })) {
    const p = path.join(dir, file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  return dir;
}

// Runs the configured command in the fixture; returns the violations of its JSON output as "rule from -> to".
function violations(dir) {
  const [cmd, ...args] = configuredCommand();
  const r = spawnSync(cmd, args, { cwd: dir, encoding: "utf8" });
  const out = JSON.parse(r.stdout);
  return { errors: out.summary.error, found: out.summary.violations.map((v) => `${v.rule.name} ${v.from} -> ${v.to}`).sort() };
}

test("AC-17.1 the three rules keep their names and paths", () => {
  const TEST_FILE = "(^|/)[^/]*\\.test\\.[^/]*$";
  assert.deepEqual(Object.keys(RULES), ["forbidden"]);
  assert.deepEqual(RULES.forbidden.map((r) => [r.name, r.severity]), [[RULE_APP, "error"], [RULE_PB, "error"], [RULE_TEST, "error"]]);
  const [app, pb, nonTest] = RULES.forbidden;
  assert.equal(app.from.path, "^app/");
  assert.equal(app.to.path, "^(pb_hooks|pb_migrations|test|scripts)/");
  assert.equal(pb.from.path, "^(pb_hooks|pb_migrations)/");
  assert.equal(pb.to.path, "^app/");
  assert.equal(nonTest.from.pathNot, TEST_FILE);
  assert.equal(nonTest.to.path, TEST_FILE);
});

test("AC-18.1 an app file importing pb_hooks is an app-not-to-server-side violation", (t) => {
  const dir = fixture(t, { "app/page.ts": 'import "../pb_hooks/x.js";\n', "pb_hooks/x.js": "module.exports = 1;\n" });
  const r = violations(dir);
  assert.deepEqual(r.found, [`${RULE_APP} app/page.ts -> pb_hooks/x.js`]);
  assert.ok(r.errors >= 1, "the JSON output counts the violation as an error");
});

test("AC-18.2 files under the excluded paths are not scanned, other files still are", (t) => {
  const files = { "lib/a.ts": 'import "./a.test.ts";\n', "lib/a.test.ts": "export {};\n", "pb_hooks/x.js": "module.exports = 1;\n", "app/ok.ts": "export {};\n" };
  for (const d of ["node_modules/p", ".next", ".git", "coverage", "out", "build", "backups", "pb_data", ".vercel", "quality-baseline"]) {
    files[`${d}/a.ts`] = 'import "../../pb_hooks/x.js";\nimport "../pb_hooks/x.js";\n';
  }
  const dir = fixture(t, { ...files });
  // The fixture's node_modules is the repository's: only the scan exclusion keeps it out.
  assert.deepEqual(violations(dir).found, [`${RULE_TEST} lib/a.ts -> lib/a.test.ts`]);
});

test("AC-19.1 AC-19.2 pb_hooks and pb_migrations importing app are pocketbase-not-to-app violations", (t) => {
  const dir = fixture(t, {
    "pb_hooks/z.js": 'require("../app/lib/r.ts");\n',
    "pb_migrations/1_x.js": 'require("../app/lib/c.ts");\n',
    "app/lib/r.ts": "export {};\n",
    "app/lib/c.ts": "export {};\n",
  });
  assert.deepEqual(violations(dir).found, [
    `${RULE_PB} pb_hooks/z.js -> app/lib/r.ts`,
    `${RULE_PB} pb_migrations/1_x.js -> app/lib/c.ts`,
  ]);
});

test("AC-20.1 a non-test module importing a test file is a non-test-not-to-test-file violation", (t) => {
  const dir = fixture(t, { "app/lib/util.ts": 'import "./util.test.ts";\n', "app/lib/util.test.ts": "export {};\n" });
  assert.deepEqual(violations(dir).found, [`${RULE_TEST} app/lib/util.ts -> app/lib/util.test.ts`]);
});

test("AC-20.2 allowed imports, including a tsconfig alias, report nothing", (t) => {
  const dir = fixture(t, {
    "test/t.test.js": 'require("./helper.js");\nrequire("./other.test.js");\n',
    "test/helper.js": "module.exports = 1;\n",
    "test/other.test.js": "module.exports = 1;\n",
    "app/page.tsx": 'import "@/lib/x.ts";\n',
    "lib/x.ts": "export {};\n",
  });
  const r = violations(dir);
  assert.deepEqual(r.found, []);
  assert.equal(r.errors, 0);
});
