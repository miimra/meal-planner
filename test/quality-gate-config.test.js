"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");

// A small reader for the subset of TOML the quality config uses: tables, arrays of tables,
// scalars and (multi-line) arrays. It keeps the `#` comment lines directly above every key and array item.
function parseConfig(src) {
  const root = {};
  const comments = new Map(); // "path.to.key" or "path.to.key[i]" -> comment text
  let table = root;
  let tablePath = "";
  let pending = [];
  const lines = src.split("\n");
  const scalar = (v) => JSON.parse(v.replace(/,\s*$/, ""));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "") { pending = []; continue; }
    if (line.startsWith("#")) { pending.push(line.slice(1).trim()); continue; }
    let m = /^\[\[([\w.-]+)\]\]$/.exec(line);
    if (m) {
      const list = (root[m[1]] ||= []);
      table = {};
      list.push(table);
      tablePath = `${m[1]}[${list.length - 1}]`;
      pending = [];
      continue;
    }
    m = /^\[([\w.-]+)\]$/.exec(line);
    if (m) { table = root[m[1]] = {}; tablePath = m[1]; pending = []; continue; }
    m = /^([\w-]+)\s*=\s*(.*)$/.exec(line);
    assert.ok(m, `unreadable line: ${line}`);
    const [, key, rest] = m;
    comments.set(`${tablePath}.${key}`, pending.join(" "));
    pending = [];
    if (!rest.startsWith("[")) { table[key] = scalar(rest); continue; }
    const items = [];
    let body = rest.slice(1);
    const itemComments = [];
    const take = (text) => {
      const t = text.trim();
      if (t.endsWith("]")) { if (t.slice(0, -1).trim()) items.push(...JSON.parse(`[${t.slice(0, -1).replace(/,\s*$/, "")}]`)); return true; }
      if (t) items.push(...JSON.parse(`[${t.replace(/,\s*$/, "")}]`));
      return false;
    };
    let done = take(body);
    while (!done) {
      const l = lines[++i].trim();
      if (l.startsWith("#")) { pending.push(l.slice(1).trim()); continue; }
      const before = items.length;
      done = take(l);
      for (let k = before; k < items.length; k++) itemComments[k] = pending.join(" ");
      if (items.length > before) pending = [];
    }
    table[key] = items;
    items.forEach((_, k) => comments.set(`${tablePath}.${key}[${k}]`, itemComments[k] || ""));
  }
  return { config: root, comments };
}

const { config, comments } = parseConfig(read("quality/config.toml"));

// The exclusions today's tooling had: the test files the coverage total leaves out, and the architecture scan's paths.
const ALLOWED_COVERAGE_EXCLUDES = [
  "test/**",
  "**/{test,test-*}.{js,mjs,cjs,ts,mts,cts}",
  "**/*{-,_,.}test.{js,mjs,cjs,ts,mts,cts}",
];
const SCAN_EXCLUDE = "(^|/)node_modules/|^(\\.next|\\.git|coverage|out|build|backups|pb_data|\\.vercel|quality-baseline)/";
const ALLOWED_KEYS = {
  top: ["version", "base"],
  limits: ["cyclomatic-complexity", "function-lines", "parameters", "changed-line-coverage"],
  coverage: ["name", "report", "format", "include", "exclude"],
  architecture: ["name", "format", "command"],
};

// Every exclusion or allowance of the config, or a throw naming the first one that is not today's or has no reason.
function checkExclusions(cfg, cmt) {
  assert.deepEqual(Object.keys(cfg).sort(), ["architecture", "coverage", "limits", "base", "version"].sort(), "no complexity, suppressions or other section");
  assert.deepEqual(Object.keys(cfg.limits).sort(), ALLOWED_KEYS.limits.slice().sort(), "no total-coverage keys");
  for (const [i, suite] of cfg.coverage.entries()) {
    assert.deepEqual(Object.keys(suite).sort(), ALLOWED_KEYS.coverage.slice().sort());
    suite.exclude.forEach((pattern, k) => {
      assert.ok(ALLOWED_COVERAGE_EXCLUDES.includes(pattern), `exclusion not in today's tooling: ${pattern}`);
      assert.match(cmt.get(`coverage[${i}].exclude[${k}]`) || "", /\S/, `no reason above ${pattern}`);
    });
  }
  for (const [i, rule] of cfg.architecture.entries()) {
    const at = rule.command.indexOf("--exclude");
    assert.ok(at >= 0, "the scan excludes generated paths");
    assert.equal(rule.command[at + 1], SCAN_EXCLUDE);
    assert.match(cmt.get(`architecture[${i}].command[${at + 1}]`) || "", /\S/, "no reason above the scan exclusion");
  }
}

test("AC-9.1 the cyclomatic complexity limit is 15", () => assert.strictEqual(config.limits["cyclomatic-complexity"], 15));
test("AC-10.1 the function length limit is 80 lines", () => assert.strictEqual(config.limits["function-lines"], 80));
test("AC-11.1 the parameter limit is 6", () => assert.strictEqual(config.limits.parameters, 6));
test("AC-12.1 the changed-line coverage limit is 80", () => assert.strictEqual(config.limits["changed-line-coverage"], 80));

test("AC-13.1 exactly one coverage suite, read from lcov.info", () => {
  assert.equal(config.coverage.length, 1);
  assert.equal(config.coverage[0].report, "lcov.info");
  assert.equal(config.coverage[0].format, "lcov");
});

test("AC-13.2 the suite path is the file npm test writes", () => {
  const testScript = JSON.parse(read("package.json")).scripts.test;
  const written = [...testScript.matchAll(/--test-reporter-destination=(\S+)/g)].map((m) => m[1]).filter((d) => d !== "stdout");
  assert.deepEqual(written, [config.coverage[0].report]);
});

test("AC-7.2 the four checks stay: limits, coverage and architecture are defined, none is switched off", () => {
  assert.ok(config.limits && config.coverage.length > 0 && config.architecture.length > 0);
  assert.doesNotMatch(read("quality/config.toml"), /^\s*(enabled\s*=\s*false|disable|skip|without)/im);
  assert.ok(!("suppressions" in config) && !("complexity" in config), "no section that changes the shared complexity or suppression rules");
});

test("AC-14.1 the total-coverage comparison with the base is left at its defaults", () => {
  assert.ok(!Object.keys(config.limits).some((k) => k.startsWith("total-coverage")));
  assert.ok(!("unreported" in config.coverage[0]));
  assert.equal(config.base, "origin/main");
});

test("AC-15.1 every exclusion is one of today's and has a reason", () => {
  assert.doesNotThrow(() => checkExclusions(config, comments));
  assert.deepEqual(config.coverage[0].exclude, ALLOWED_COVERAGE_EXCLUDES);
});

test("AC-15.2 an extra exclusion or a missing reason is rejected", () => {
  const extra = structuredClone(config);
  extra.coverage[0].exclude.push("app/");
  assert.throws(() => checkExclusions(extra, comments), assert.AssertionError);
  const noReason = new Map(comments);
  noReason.set("coverage[0].exclude[0]", "");
  assert.throws(() => checkExclusions(config, noReason), assert.AssertionError);
  const allowance = { ...structuredClone(config), suppressions: { allow: [{ path: "app/**" }] } };
  assert.throws(() => checkExclusions(allowance, comments), assert.AssertionError);
});

test("AC-16.1 the architecture check reads dependency-cruiser over the whole tree with the repository rules", () => {
  assert.equal(config.architecture.length, 1);
  const { format, command } = config.architecture[0];
  assert.equal(format, "dependency-cruiser");
  assert.match(command[1], /dependency-cruiser\.mjs$/);
  assert.equal(command[command.indexOf("--config") + 1], ".dependency-cruiser.cjs");
  assert.equal(command[command.indexOf("--output-type") + 1], "json");
  assert.equal(command[command.length - 1], ".");
});

test("AC-21.1 the old runner, checks, fixtures, limits and requirements are gone", () => {
  for (const f of ["run.mjs", "checks", "fixtures", "limits.json", "requirements.txt"]) assert.equal(fs.existsSync(path.join(ROOT, "quality", f)), false, f);
  assert.ok(fs.existsSync(path.join(ROOT, "quality", "config.toml")));
});

test("AC-22.1 the test files of the old tooling are gone", () => {
  for (const f of ["complexity.test.js", "quality-runner.test.js", "quality-coverage.test.js", "quality-architecture.test.mjs", "quality-suppressions.test.js", "quality-config.test.js"]) {
    assert.equal(fs.existsSync(path.join(ROOT, "test", f)), false, f);
  }
});

test("AC-23.1 package.json has no quality script and keeps the others", () => {
  const pkg = JSON.parse(read("package.json"));
  assert.equal(pkg.scripts.quality, undefined);
  assert.deepEqual(Object.keys(pkg.scripts).sort(), ["build", "dev", "test"]);
  assert.equal(pkg.devDependencies["dependency-cruiser"], "18.9.1");
});

test("AC-26.1 no tracked file references the old tooling", () => {
  const { execFileSync } = require("node:child_process");
  const needles = [["npm run", "quality"].join(" "), ["quality", "run.mjs"].join("/"), ["quality", "checks"].join("/"), ["quality", "limits.json"].join("/"),
    ["quality", "requirements.txt"].join("/"), ["liz", "ard"].join(""), ["QUALITY", "BASE"].join("_"), ["QUALITY_LIZ", "ARD"].join(""), ["coverage", "baseline"].join("-")];
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
  const hits = [];
  for (const f of files) {
    const p = path.join(ROOT, f);
    if (!fs.existsSync(p)) continue;
    const content = fs.readFileSync(p);
    if (content.includes(0)) continue;
    const t = content.toString("utf8").toLowerCase();
    for (const n of needles) if (t.includes(n.toLowerCase())) hits.push(`${f}: ${n}`);
  }
  assert.deepEqual(hits, []);
});

test("AC-27.1 AGENTS.md names the shared action and its config, and lists the rules one to one", () => {
  const text = read("AGENTS.md");
  assert.match(text, /Abaniumbay\/quality-gate/);
  assert.match(text, /quality\/config\.toml/);
  const m = /^(#{1,6})\s+Import boundaries\s*$/m.exec(text);
  assert.ok(m, "section missing");
  const rest = text.slice(m.index + m[0].length);
  const next = new RegExp(`^#{1,${m[1].length}}\\s`, "m").exec(rest);
  const section = next ? rest.slice(0, next.index) : rest;
  const items = section.split("\n").filter((l) => /^\s*(?:[-*]|\d+\.)\s/.test(l));
  const rules = require(path.join(ROOT, ".dependency-cruiser.cjs")).forbidden;
  assert.equal(items.length, rules.length);
  for (const rule of rules) assert.equal(items.filter((i) => i.includes(`\`${rule.name}\``)).length, 1, rule.name);
});
