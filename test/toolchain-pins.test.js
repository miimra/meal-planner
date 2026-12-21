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

// The PocketBase version(s) named by the URL argument of the `curl` command(s) that actually run in
// `text`: comments are dropped, line continuations joined, and the whole URL (host, tag, archive
// version, architecture, suffix) must match. `arch` is the exact architecture token expected.
function downloadUrl(text, arch) {
  const joined = text.replace(/\\\n\s*/g, " ");
  const urls = [];
  for (const raw of joined.split("\n")) {
    const line = raw.trim();
    if (!/^curl\s/.test(line)) continue;
    const args = line.replace(/\s+#.*$/, "").split(/\s+/).map((a) => a.replace(/^(["'])(.*)\1$/, "$2"));
    urls.push(...args.filter((a) => /^https?:/.test(a)));
  }
  assert.equal(urls.length, 1, "exactly one URL is passed to curl");
  const m = new RegExp(`^https://github\\.com/pocketbase/pocketbase/releases/download/v(\\d+\\.\\d+\\.\\d+)/pocketbase_(\\d+\\.\\d+\\.\\d+)_linux_${arch}\\.zip$`).exec(urls[0]);
  assert.ok(m, `no PocketBase download URL with the expected architecture: ${urls[0]}`);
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

test("AC-3.2 the quality tooling runs on Python 3.15.3 with the pinned lizard", (t) => {
  // The Test job installs quality/requirements.txt before npm test; this checks that interpreter's result.
  const py = spawnSync("python3", ["--version"], { encoding: "utf8" });
  assert.equal(py.status, 0, "python3 is available");
  if (!/^Python 3\.15\.3\b/.test(py.stdout.trim())) {
    if (process.env.GITHUB_ACTIONS === "true") assert.fail(`CI python3 is ${py.stdout.trim()}, not 3.15.3`);
    return t.skip(`python3 is ${py.stdout.trim()}, not 3.15.3`);
  }
  const pinned = /lizard==(\S+)/.exec(read("quality/requirements.txt"))[1];
  const v = spawnSync("python3", ["-I", "-m", "lizard", "--version"], { encoding: "utf8", cwd: os.tmpdir() });
  if (v.status !== 0 && process.env.GITHUB_ACTIONS !== "true" && /No module named lizard/.test(v.stderr)) return t.skip("lizard is not installed for python3");
  assert.equal(v.status, 0, v.stderr);
  assert.equal(v.stdout.trim(), pinned);
});

test("AC-5.1 every PocketBase pin names the same version", () => {
  const wf = read(".github/workflows/pull-request.yml");
  assert.equal(/^ {6}POCKETBASE_VERSION: (.+)$/m.exec(wf)[1].trim(), PB);
  assert.equal(dockerfilePin(read("Dockerfile")), PB);
  assert.deepEqual(downloadUrl(read("deploy.sh"), "\\$\\{pocketbase_arch\\}"), [PB, PB]);
  assert.deepEqual(downloadUrl(section(read("README.md"), "Development"), "amd64"), [PB, PB]);
});

test("AC-5.1 the download check reads the section and the whole URL it is given", () => {
  const good = "https://github.com/pocketbase/pocketbase/releases/download/v" + PB + "/pocketbase_" + PB + "_linux_amd64.zip";
  const stale = good.replace("v" + PB, "v0.40.5");
  const cmd = (u) => `curl -Lo /tmp/pb.zip \\\n  ${u}\n`;
  assert.deepEqual(downloadUrl(cmd(good), "amd64"), [PB, PB]);
  assert.deepEqual(downloadUrl(cmd(stale), "amd64"), ["0.40.5", PB]);
  assert.throws(() => downloadUrl(cmd(good), "arm64"), assert.AssertionError);
  assert.throws(() => downloadUrl(cmd(good + "x"), "amd64"), assert.AssertionError);
  assert.throws(() => downloadUrl(cmd(good.replace("pocketbase/pocketbase", "evil/pocketbase")), "amd64"), assert.AssertionError);
  // A correct URL in a comment must not stand in for the URL the command really downloads.
  assert.deepEqual(downloadUrl(`# ${good}\n${cmd(stale)}`, "amd64"), ["0.40.5", PB]);
  assert.deepEqual(downloadUrl(`${cmd(stale)}# ${good}\n`, "amd64"), ["0.40.5", PB]);
  assert.throws(() => downloadUrl(`# ${good}\n`, "amd64"), assert.AssertionError);
  // A correct URL in an earlier section must not stand in for the Development one.
  const md = `## Other\n\n${cmd(good)}\n## Development\n\n${cmd(stale)}\n## Production\n\n${cmd(good)}`;
  assert.deepEqual(downloadUrl(section(md, "Development"), "amd64"), ["0.40.5", PB]);
});

test("AC-5.2 no tracked file references the previous PocketBase version", () => {
  const old = ["0", "39", "10"].join(".");
  const ls = spawnSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
  assert.equal(ls.status, 0, ls.stderr);
  const files = ls.stdout.split("\0").filter(Boolean);
  assert.ok(files.length > 0);
  assert.ok(files.includes("package-lock.json"), "the lockfile is tracked and inspected");
  // Current worktree contents; a file missing from the worktree is inspected as its indexed blob.
  const hits = [];
  for (const f of files) {
    let buf;
    try {
      buf = fs.readFileSync(path.join(ROOT, f));
    } catch {
      const blob = spawnSync("git", ["show", `:${f}`], { cwd: ROOT, maxBuffer: 1 << 28 });
      assert.equal(blob.status, 0, `cannot read ${f}`);
      buf = blob.stdout;
    }
    if (buf.includes(0)) continue;
    if (buf.toString("utf8").includes(old)) hits.push(f);
  }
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
  // The whole reported version token must equal the pin: a pre-release such as 0.40.6-rc.1 is a different binary.
  const reported = /^pocketbase version (\S+)\s*$/.exec(r.stdout.trim());
  assert.ok(reported, `unexpected --version output: ${r.stdout}`);
  assert.equal(reported[1], PB);
  assert.equal(reported[1], /^ {6}POCKETBASE_VERSION: (.+)$/m.exec(read(".github/workflows/pull-request.yml"))[1].trim());
});

// PocketBase logs a hook that fails to load and still exits 0, so the output itself is the signal.
const HOOK_FAILURE = /\b(ERROR|FATAL|panic|ReferenceError|TypeError|SyntaxError|GoError)\b|failed to execute|^\s*- \w*Error\b|migrat\w* .*\b(failed|error)\b/im;

test("AC-6.3 the log check flags PocketBase's hook-load and migration failure diagnostics", () => {
  assert.match("Error: failed to execute /x/pb_hooks/a.pb.js:\n  - Error: boom", HOOK_FAILURE);
  assert.match("failed to execute /x/pb_hooks/a.pb.js", HOOK_FAILURE);
  assert.match("  - Error: boom at a.pb.js:1", HOOK_FAILURE);
  assert.match("migration failed: x", HOOK_FAILURE);
  assert.doesNotMatch("Server started at http://127.0.0.1:1\n└─ REST API: /api/\nApplied 3 migrations", HOOK_FAILURE);
});

test("AC-6.3 a hook that throws is flagged even though PocketBase exits 0", (t) => {
  const bin = resolvePocketBase();
  if (!bin) {
    if (process.env.GITHUB_ACTIONS === "true") assert.fail("no PocketBase binary in CI");
    return t.skip("set POCKETBASE_BIN to run PocketBase");
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pins-pb-bad-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hooks = path.join(dir, "pb_hooks");
  fs.cpSync(path.join(ROOT, "pb_hooks"), hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, "zz_broken.pb.js"), 'throw new Error("broken hook");\n');
  const r = spawnSync(bin, ["migrate", "up", "--dir", path.join(dir, "pb_data"), "--hooksDir", hooks, "--migrationsDir", path.join(ROOT, "pb_migrations"), "--dev=false"], { encoding: "utf8" });
  assert.match(r.stdout + r.stderr, HOOK_FAILURE);
});

test("AC-6.3 PocketBase starts with the repository hooks and migrations and logs no error", async (t) => {
  const bin = resolvePocketBase();
  if (!bin) {
    if (process.env.GITHUB_ACTIONS === "true") assert.fail("no PocketBase binary in CI");
    return t.skip("set POCKETBASE_BIN to start PocketBase");
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pins-pb-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const hooks = path.join(dir, "pb_hooks");
  fs.cpSync(path.join(ROOT, "pb_hooks"), hooks, { recursive: true });
  const migrations = path.join(ROOT, "pb_migrations");
  const common = ["--dir", path.join(dir, "pb_data"), "--hooksDir", hooks, "--migrationsDir", migrations, "--dev=false"];
  const migrate = spawnSync(bin, ["migrate", "up", ...common], { encoding: "utf8" });
  assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr);
  const port = await new Promise((resolve) => {
    const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const child = require("node:child_process").spawn(bin, ["serve", ...common, "--automigrate=false", "--hooksWatch=false", "--http", `127.0.0.1:${port}`], { stdio: ["ignore", "pipe", "pipe"] });
  let logs = migrate.stdout + migrate.stderr;
  child.stdout.on("data", (c) => { logs += c; });
  child.stderr.on("data", (c) => { logs += c; });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  t.after(async () => { if (child.exitCode === null) { child.kill("SIGTERM"); await exited; } });
  let ready = false;
  for (let i = 0; i < 600 && !ready && child.exitCode === null; i++) {
    try { ready = (await fetch(`http://127.0.0.1:${port}/api/health`)).ok; } catch {}
    if (!ready) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(ready, `PocketBase did not become healthy\n${logs}`);
  assert.doesNotMatch(logs, HOOK_FAILURE, logs);
});
