"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

test("AC-6.1 limits file holds the agreed limits", () => {
  assert.deepEqual(JSON.parse(read("quality/limits.json")), {
    complexity: { cyclomatic: 15, nloc: 80, parameters: 6 },
    coverage: { changedLines: 80 },
  });
});

test("AC-7.1 lizard is pinned to one exact version", () => {
  const lines = read("quality/requirements.txt")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && /lizard/i.test(line));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^lizard==\d+(\.\d+)+$/);
});

test("AC-7.2 added devDependencies are exact and the lockfile agrees", () => {
  const pkg = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  const existing = {
    "@tailwindcss/postcss": "^4.3.5",
    "@types/node": "^26.6.12",
    "@types/react": "^19.3.4",
    "@types/react-dom": "^19.3.0",
    tailwindcss: "^4.3.5",
    typescript: "^7.1.2",
  };
  for (const [name, version] of Object.entries(pkg.devDependencies)) {
    if (name in existing) assert.equal(version, existing[name]);
    else assert.match(version, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/, name);
  }
  assert.deepEqual(lock.packages[""].devDependencies, pkg.devDependencies);
  assert.ok(pkg.scripts.quality);
});

test("AC-5.3 generated files are git-ignored", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gitignore-"));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  try {
    fs.writeFileSync(path.join(dir, ".gitignore"), read(".gitignore"));
    const init = spawnSync("git", ["init", "-q"], { cwd: dir, env });
    assert.equal(init.status, 0);
    for (const file of ["lcov.info", "quality-report.json", "quality-baseline/lcov.info"]) {
      const result = spawnSync("git", ["-c", "core.excludesFile=/dev/null", "check-ignore", "-q", file], { cwd: dir, env });
      assert.equal(result.status, 0, file);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AC-8.1 AGENTS.md documents the pre-push routine", () => {
  const text = read("AGENTS.md");
  const test_ = text.indexOf("`npm test`");
  const quality = text.indexOf("`npm run quality`");
  assert.ok(test_ >= 0 && quality > test_);
  assert.match(text, /push/);
  assert.match(text, /quality-report\.json[\s\S]{0,40}result/);
  assert.match(text, /<!-- BEGIN:nextjs-agent-rules -->[\s\S]*<!-- END:nextjs-agent-rules -->/);
  // sha256 of the block as it is on main; fails if the block is edited.
  const block = /<!-- BEGIN:nextjs-agent-rules -->[\s\S]*<!-- END:nextjs-agent-rules -->/.exec(text)[0];
  const hash = require("node:crypto").createHash("sha256").update(block).digest("hex");
  assert.equal(hash, "2fbfa7b274e091643f266d9941fa7f6d72b9f16812e94aad69aa8971cd0a7640");
});
