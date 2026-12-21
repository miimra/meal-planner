"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const PB = "0.40.6";
const SEMVER = /^\d+\.\d+\.\d+$/;

// Returns the PocketBase version a Dockerfile pins; throws unless it is a semver.
function dockerfilePin(dockerfile) {
  const m = /^ARG PB_VERSION=(.*)$/m.exec(dockerfile);
  assert.ok(m, "ARG PB_VERSION is missing");
  assert.match(m[1].trim(), SEMVER);
  return m[1].trim();
}

// Matches a full PocketBase download URL; the tag, the archive version and the architecture are
// validated together in one match. `arch` is the exact architecture token the caller expects.
function downloadUrl(text, arch) {
  const m = new RegExp(`releases/download/v(\\d+\\.\\d+\\.\\d+)/pocketbase_(\\d+\\.\\d+\\.\\d+)_linux_${arch}\\.zip`).exec(text);
  assert.ok(m, "no PocketBase download URL with the expected architecture");
  return [m[1], m[2]];
}

// The body of a `## <title>` section of a Markdown file, up to the next `## ` heading.
function section(markdown, title) {
  const start = markdown.indexOf(`\n## ${title}\n`);
  assert.ok(start >= 0, `README section ${title} exists`);
  const rest = markdown.slice(start + 1);
  const next = rest.indexOf("\n## ", 1);
  return next < 0 ? rest : rest.slice(0, next);
}

function stages(dockerfile) {
  return dockerfile.split("\n").filter((l) => /^FROM /.test(l));
}

function resolvePocketBase() {
  if (process.env.POCKETBASE_BIN && fs.existsSync(process.env.POCKETBASE_BIN)) return process.env.POCKETBASE_BIN;
  const lookup = spawnSync("sh", ["-c", "command -v pocketbase"], { encoding: "utf8" });
  return lookup.status === 0 ? lookup.stdout.trim() : "";
}

test("AC-2.1 the Dockerfile builder stage uses Node 26 and node:22 is gone", () => {
  const d = read("Dockerfile");
  const builder = stages(d).find((l) => / AS builder$/.test(l));
  assert.match(builder, /^FROM node:26(\.\d+){0,2}-alpine(\d+\.\d+)? AS builder$/);
  assert.ok(!d.includes("node:22"));
});

test("AC-8.1 the Dockerfile runtime stage uses an Alpine newer than 3.20", () => {
  const d = read("Dockerfile");
  const last = stages(d).at(-1);
  const m = /^FROM alpine:(\d+)\.(\d+)(\.\d+)?$/.exec(last);
  assert.ok(m, last);
  assert.ok(Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) > 20), last);
  assert.ok(!d.includes("alpine:3.20"));
});

test("AC-4.1 quality/requirements.txt pins exactly lizard==1.26.2", () => {
  const lines = read("quality/requirements.txt").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  assert.deepEqual(lines, ["lizard==1.26.2"]);
});

function lizardVersion(t, run) {
  const out = run();
  if (out === null) {
    if (process.env.GITHUB_ACTIONS === "true") assert.fail("lizard is not installed in CI");
    t.skip("pinned lizard is not installed");
  }
  return out;
}

test("AC-4.2 the installed lizard is the pinned version", (t) => {
  const pinned = /lizard==(\S+)/.exec(read("quality/requirements.txt"))[1];
  const out = lizardVersion(t, () => {
    for (const c of [["lizard"], ["python3", "-m", "lizard"]]) {
      const r = spawnSync(c[0], [...c.slice(1), "--version"], { encoding: "utf8" });
      if (r.status === 0) return r.stdout.trim();
    }
    return null;
  });
  if (out === null) return;
  assert.equal(out, pinned);
});

test("AC-3.2 the quality requirements install into a fresh Python 3.15.3 virtualenv", (t) => {
  const py = spawnSync("python3", ["--version"], { encoding: "utf8" });
  assert.equal(py.status, 0, "python3 is available");
  if (!/^Python 3\.15\.3\b/.test(py.stdout.trim())) {
    if (process.env.GITHUB_ACTIONS === "true") assert.fail(`CI python3 is ${py.stdout.trim()}, not 3.15.3`);
    return t.skip(`python3 is ${py.stdout.trim()}, not 3.15.3`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pins-venv-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const venv = spawnSync("python3", ["-I", "-m", "venv", path.join(dir, "venv")], { encoding: "utf8" });
  assert.equal(venv.status, 0, venv.stderr);
  const vpy = path.join(dir, "venv", "bin", "python");
  const install = spawnSync(vpy, ["-I", "-m", "pip", "install", "--disable-pip-version-check", "--retries", "0", "--timeout", "5", "-r", path.join(ROOT, "quality", "requirements.txt")], { encoding: "utf8", cwd: dir });
  if (install.status !== 0 && process.env.GITHUB_ACTIONS !== "true" && /(403|Forbidden|Connection|Temporary failure|No matching distribution|Could not find)/i.test(install.stderr)) {
    return t.skip("pip cannot reach a package index here");
  }
  assert.equal(install.status, 0, install.stderr);
  const v = spawnSync(vpy, ["-I", "-m", "lizard", "--version"], { encoding: "utf8", cwd: dir });
  assert.equal(v.status, 0, v.stderr);
  assert.equal(v.stdout.trim(), /lizard==(\S+)/.exec(read("quality/requirements.txt"))[1]);
});

test("AC-5.1 every PocketBase pin names the same version", () => {
  const wf = read(".github/workflows/pull-request.yml");
  assert.equal(/^ {6}POCKETBASE_VERSION: (.+)$/m.exec(wf)[1].trim(), PB);
  assert.equal(dockerfilePin(read("Dockerfile")), PB);
  assert.deepEqual(downloadUrl(read("deploy.sh"), "\\$\\{pocketbase_arch\\}"), [PB, PB]);
  assert.deepEqual(downloadUrl(section(read("README.md"), "Development"), "amd64"), [PB, PB]);
});

test("AC-5.1 the download check reads the section and the whole URL it is given", () => {
  const good = "releases/download/v" + PB + "/pocketbase_" + PB + "_linux_amd64.zip";
  const stale = good.replace("v" + PB, "v0.40.5");
  assert.deepEqual(downloadUrl(good, "amd64"), [PB, PB]);
  assert.deepEqual(downloadUrl(stale, "amd64"), ["0.40.5", PB]);
  assert.throws(() => downloadUrl(good, "arm64"), assert.AssertionError);
  // A correct URL in an earlier section must not stand in for the Development one.
  const md = `## Other\n\n${good}\n\n## Development\n\n${stale}\n\n## Production\n\n${good}\n`;
  assert.deepEqual(downloadUrl(section(md, "Development"), "amd64"), ["0.40.5", PB]);
});

test("AC-5.2 no tracked file references the previous PocketBase version", () => {
  const old = ["0", "39", "10"].join(".");
  const ls = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(ls.status, 0, ls.stderr);
  const files = ls.stdout.split("\0").filter(Boolean);
  assert.ok(files.length > 0);
  assert.ok(files.includes("package-lock.json"), "the lockfile is tracked and inspected");
  // Search the staged blobs, so a file missing from the working tree is still inspected.
  const grep = spawnSync("git", ["grep", "--cached", "-I", "-l", "-F", "-e", old], { cwd: ROOT, encoding: "utf8" });
  assert.ok(grep.status === 0 || grep.status === 1, `git grep failed: ${grep.stderr}`);
  assert.equal(grep.stdout.trim(), "");
});

test("AC-5.3 a malformed Dockerfile pin is rejected", () => {
  assert.equal(dockerfilePin(`ARG PB_VERSION=${PB}\n`), PB);
  assert.throws(() => dockerfilePin("ARG PB_VERSION=latest\n"), assert.AssertionError);
  assert.throws(() => dockerfilePin("ARG PB_VERSION=\n"), assert.AssertionError);
  assert.throws(() => dockerfilePin("FROM alpine\n"), assert.AssertionError);
});

test("AC-6.2 the PocketBase binary the integration tests start is the pinned version", (t) => {
  const bin = resolvePocketBase();
  if (!bin) {
    if (process.env.GITHUB_ACTIONS === "true") assert.fail("no PocketBase binary in CI");
    return t.skip("set POCKETBASE_BIN to check the PocketBase version");
  }
  const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  // The whole reported version token must equal the pin: a pre-release such as 0.40.6-rc.1 is a different binary.
  const reported = /^pocketbase version (\S+)\s*$/.exec(r.stdout.trim());
  assert.ok(reported, `unexpected --version output: ${r.stdout}`);
  assert.equal(reported[1], PB);
  assert.equal(reported[1], /^ {6}POCKETBASE_VERSION: (.+)$/m.exec(read(".github/workflows/pull-request.yml"))[1].trim());
});

test("AC-1.2 the npm test script's Node flags run on the Node 26 runtime", (t) => {
  assert.match(process.version, /^v26\./);
  const script = JSON.parse(read("package.json")).scripts.test;
  const flags = script.replace(/^node\s+/, "").split(/\s+/).filter((f) => f && !f.startsWith("--test-reporter-destination") && !f.startsWith("--test-reporter="));
  assert.ok(flags.includes("--experimental-strip-types") && flags.includes("--experimental-test-coverage"));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pins-flags-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "sample.test.js"), 'require("node:test")("ok", () => {});\n');
  fs.writeFileSync(path.join(dir, "dep.js"), "module.exports = 1;\n");
  const lcov = path.join(dir, "lcov.info");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  // The script's own flags, with the reporters pointed at the temporary directory.
  const r = spawnSync(process.execPath, [
    ...flags, "--test-reporter=spec", "--test-reporter-destination=stdout", "--test-reporter=lcov", `--test-reporter-destination=${lcov}`, path.join(dir, "sample.test.js"),
  ], { encoding: "utf8", cwd: dir, env });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /bad option/);
  assert.match(r.stdout, /✔ ok/);
  assert.match(r.stdout, /pass 1/);
  assert.ok(fs.existsSync(lcov), "lcov.info is written");
});
