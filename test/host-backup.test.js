"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const SCRIPT_PATH = path.join(ROOT, "scripts", "deploy-host.sh");
const BUILT_AT = "2026-01-02T03:04:05Z";

const DOCKER_STUB = `#!/usr/bin/env bash
echo "$*" >> "$DOCKER_LOG"
case "$1" in
  inspect) exit 1 ;;
  run)
    if [[ "\${DOCKER_RUN_FAIL:-}" == 1 ]]; then echo "backup failed" >&2; exit 1; fi
    shift
    while [[ "$1" != alpine:* ]]; do shift; done
    shift
    args=()
    for arg in "$@"; do
      arg="\${arg/#\\/backup/$BACKUP_DIR}"
      arg="\${arg/#\\/source/$FIXTURE_DIR}"
      args+=("$arg")
    done
    "\${args[@]}"
    ;;
  *) exit 0 ;;
esac
`;

function git(directory, args) {
  const result = spawnSync("git", args, { cwd: directory, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function createDeployment(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "host-backup-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, "scripts"));
  fs.copyFileSync(SCRIPT_PATH, path.join(directory, "scripts", "deploy-host.sh"));
  git(directory, ["init", "-q"]);
  git(directory, ["config", "user.email", "tests@example.invalid"]);
  git(directory, ["config", "user.name", "Host Backup Test"]);
  git(directory, ["add", "scripts"]);
  git(directory, ["commit", "-qm", "initial"]);
  fs.writeFileSync(
    path.join(directory, ".env"),
    `TELEGRAM_BOT_TOKEN=test-token\nTELEGRAM_WEBHOOK_SECRET=${"a".repeat(24)}\n`,
  );
  const bin = path.join(directory, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "docker"), DOCKER_STUB, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "curl"), '#!/usr/bin/env bash\necho \'{"ok":true}\'\n', { mode: 0o755 });
  const fixture = path.join(directory, "fixture");
  fs.mkdirSync(path.join(fixture, "storage"), { recursive: true });
  fs.writeFileSync(path.join(fixture, "data.db"), "fixture-db");
  fs.writeFileSync(path.join(fixture, "storage", "note.txt"), "fixture-note");
  return { directory, bin, fixture, log: path.join(directory, "docker.log") };
}

function deploy(deployment, extraEnv = {}) {
  const { directory, bin, fixture, log } = deployment;
  const commit = git(directory, ["rev-parse", "HEAD"]);
  return spawnSync("bash", ["scripts/deploy-host.sh", commit, "0.1.0", BUILT_AT], {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      DOCKER_LOG: log,
      FIXTURE_DIR: fixture,
      BACKUP_DIR: path.join(directory, "backups"),
      ...extraEnv,
    },
  });
}

function dockerCalls(deployment) {
  return fs.readFileSync(deployment.log, "utf8").split("\n").filter(Boolean);
}

test("pre-deployment backup runs in alpine:3.25", (t) => {
  const deployment = createDeployment(t);
  const result = deploy(deployment);
  assert.equal(result.status, 0, result.stderr);
  const runs = dockerCalls(deployment).filter((call) => call.startsWith("run "));
  assert.equal(runs.length, 1);
  const args = runs[0].split(" ");
  assert.ok(args.includes("--rm"));
  assert.ok(args.includes("meal-planner-pb-data:/source:ro"));
  assert.ok(args.indexOf("alpine:3.25") > args.lastIndexOf("-v"));
  assert.ok(args.indexOf("alpine:3.25") < args.indexOf("tar"));
  assert.ok(!runs[0].includes("alpine:3.20"));
});

test("backup helper image matches the Dockerfile runtime Alpine tag", () => {
  const script = fs.readFileSync(SCRIPT_PATH, "utf8");
  const dockerfile = fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
  const last = dockerfile.split("\n").filter((line) => /^FROM /.test(line)).at(-1);
  const runtime = /^FROM (alpine:\d+\.\d+(\.\d+)?)$/.exec(last);
  assert.ok(runtime, last);
  assert.deepEqual(script.match(/alpine:\d+(\.\d+)*/g), ["alpine:3.25"]);
  assert.equal(runtime[1], "alpine:3.25");
  assert.ok(!script.includes("alpine:3.20"));
});

test("a failing backup container stops the deployment before build and start", (t) => {
  const deployment = createDeployment(t);
  const result = deploy(deployment, { DOCKER_RUN_FAIL: "1" });
  assert.notEqual(result.status, 0);
  assert.ok(!result.stdout.includes("PocketBase backup created"));
  const calls = dockerCalls(deployment);
  assert.ok(!calls.some((call) => call.startsWith("compose build")));
  assert.ok(!calls.some((call) => call.startsWith("compose up")));
});

test("backup step archives the fixture volume as a readable tar.gz", (t) => {
  const deployment = createDeployment(t);
  const result = deploy(deployment);
  assert.equal(result.status, 0, result.stderr);
  const backups = path.join(deployment.directory, "backups");
  const files = fs.readdirSync(backups);
  assert.equal(files.length, 1);
  assert.match(files[0], /^meal-planner-pb-data-\d{8}T\d{6}Z\.tar\.gz$/);
  assert.ok(result.stdout.includes(`PocketBase backup created: ${path.join(backups, files[0])}`));
  const archive = path.join(backups, files[0]);
  const listing = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
  assert.equal(listing.status, 0, listing.stderr);
  const entries = listing.stdout.split("\n").map((entry) => entry.replace(/^\.\//, ""));
  assert.ok(entries.includes("data.db"));
  assert.ok(entries.includes("storage/note.txt"));
  const extracted = path.join(deployment.directory, "extracted");
  fs.mkdirSync(extracted);
  const extract = spawnSync("tar", ["-xzf", archive, "-C", extracted], { encoding: "utf8" });
  assert.equal(extract.status, 0, extract.stderr);
  assert.equal(fs.readFileSync(path.join(extracted, "data.db"), "utf8"), "fixture-db");
  assert.equal(fs.readFileSync(path.join(extracted, "storage", "note.txt"), "utf8"), "fixture-note");
});
