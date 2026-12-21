"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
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

function downloadPins(file) {
  const m = /releases\/download\/v([^/]+)\/pocketbase_([^_]+)_linux_/.exec(file);
  assert.ok(m, "no PocketBase download URL");
  return [m[1], m[2]];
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

test("AC-4.2 the installed lizard is the pinned version", (t) => {
  const pinned = /lizard==(\S+)/.exec(read("quality/requirements.txt"))[1];
  const candidates = [["lizard"], ["python3", "-m", "lizard"]];
  let out = null;
  for (const c of candidates) {
    const r = spawnSync(c[0], [...c.slice(1), "--version"], { encoding: "utf8" });
    if (r.status === 0) {
      out = r.stdout.trim();
      break;
    }
  }
  if (out === null) {
    if (process.env.GITHUB_ACTIONS === "true") assert.fail("lizard is not installed in CI");
    return t.skip("pinned lizard is not installed");
  }
  assert.equal(out, pinned);
});

test("AC-5.1 every PocketBase pin names the same version", () => {
  const wf = read(".github/workflows/pull-request.yml");
  assert.equal(/^ {6}POCKETBASE_VERSION: (.+)$/m.exec(wf)[1].trim(), PB);
  assert.equal(dockerfilePin(read("Dockerfile")), PB);
  const deploy = read("deploy.sh");
  assert.deepEqual(downloadPins(deploy), [PB, PB]);
  assert.ok(deploy.includes("pocketbase_" + PB + "_linux_${pocketbase_arch}"));
  assert.deepEqual(downloadPins(read("README.md")), [PB, PB]);
});

test("AC-5.2 no tracked file references the previous PocketBase version", () => {
  const old = ["0", "39", "10"].join(".");
  const files = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).stdout.split("\0").filter(Boolean);
  assert.ok(files.length > 0);
  const hits = files.filter((f) => fs.existsSync(path.join(ROOT, f)) && read(f).includes(old));
  assert.deepEqual(hits, []);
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
  assert.match(r.stdout, /\b0\.40\.6\b/);
  assert.equal(/\b(\d+\.\d+\.\d+)\b/.exec(r.stdout)[1], /^ {6}POCKETBASE_VERSION: (.+)$/m.exec(read(".github/workflows/pull-request.yml"))[1].trim());
});
