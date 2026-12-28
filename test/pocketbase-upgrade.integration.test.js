"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const FIXTURE = path.join(ROOT, "test", "fixtures", "pocketbase-0.40.6");
const ADMIN_EMAIL = "upgrade@example.com";
const ADMIN_PASSWORD = "upgrade-integration-password";
const HOOK_FAILURE = /\b(ERROR|FATAL|panic|ReferenceError|TypeError|SyntaxError|GoError)\b|failed to execute|^\s*- \w*Error\b|migrat\w* .*\b(failed|error)\b/im;

function findPocketBase() {
  if (process.env.POCKETBASE_BIN && fs.existsSync(process.env.POCKETBASE_BIN)) return process.env.POCKETBASE_BIN;
  const lookup = spawnSync("sh", ["-c", "command -v pocketbase"], { encoding: "utf8" });
  return lookup.status === 0 ? lookup.stdout.trim() : "";
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

test("the fixture records that PocketBase 0.40.6 generated it", () => {
  assert.match(fs.readFileSync(path.join(FIXTURE, "README.md"), "utf8"), /generator version: 0\.40\.6/);
  assert.ok(fs.existsSync(path.join(FIXTURE, "pb_data", "data.db")));
});

test("the pinned PocketBase opens a populated 0.40.6 database and still serves its meal assignment", { timeout: 90_000 }, async (t) => {
  const pocketbase = findPocketBase();
  if (!pocketbase) {
    if (process.env.GITHUB_ACTIONS === "true") assert.fail("no PocketBase binary in CI");
    return t.skip("set POCKETBASE_BIN to run PocketBase integration tests");
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-upgrade-"));
  const dataDir = path.join(tempDir, "pb_data");
  fs.cpSync(path.join(FIXTURE, "pb_data"), dataDir, { recursive: true });
  const dirs = ["--dir", dataDir, "--migrationsDir", path.join(ROOT, "pb_migrations"), "--hooksDir", path.join(ROOT, "pb_hooks"), "--dev=false"];
  const migrate = spawnSync(pocketbase, ["migrate", "up", ...dirs], { encoding: "utf8" });
  assert.equal(migrate.status, 0, migrate.stdout + migrate.stderr);
  const admin = spawnSync(pocketbase, ["superuser", "upsert", ADMIN_EMAIL, ADMIN_PASSWORD, ...dirs], { encoding: "utf8" });
  assert.equal(admin.status, 0, admin.stdout + admin.stderr);
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(pocketbase, ["serve", ...dirs, "--publicDir", path.join(tempDir, "public"), "--http", `127.0.0.1:${port}`, "--automigrate=false", "--hooksWatch=false"], { stdio: ["ignore", "pipe", "pipe"] });
  let logs = migrate.stdout + migrate.stderr + admin.stdout + admin.stderr;
  child.stdout.on("data", (c) => { logs += c; });
  child.stderr.on("data", (c) => { logs += c; });
  t.after(async () => {
    if (child.exitCode === null) await new Promise((resolve) => { child.once("exit", resolve); child.kill("SIGTERM"); });
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  for (let attempt = 0; ; attempt += 1) {
    if (child.exitCode !== null || attempt >= 600) assert.fail("PocketBase did not start\n" + logs);
    try { if ((await fetch(baseUrl + "/api/health")).ok) break; } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const login = await fetch(baseUrl + "/api/collections/_superusers/auth-with-password", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ identity: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  });
  const headers = { Authorization: "Bearer " + (await login.json()).token };

  await t.test("the seeded assignment is returned by id and by date", async () => {
    const byId = await fetch(baseUrl + "/api/collections/meal_assignments/records/fixtureassign01", { headers });
    assert.equal(byId.status, 200);
    const record = await byId.json();
    assert.equal(record.id, "fixtureassign01");
    assert.equal(record.date, "2026-03-02");
    assert.equal(record.meal, "dinner");
    assert.equal(record.dish, "fixturedish0001");
    const byDate = await (await fetch(baseUrl + "/api/collections/meal_assignments/records?filter=" + encodeURIComponent('date = "2026-03-02"'), { headers })).json();
    assert.deepEqual(byDate.items.map((i) => i.id), ["fixtureassign01"]);
  });

  await t.test("an unknown id is 404 and the list holds exactly the seeded record", async () => {
    assert.equal((await fetch(baseUrl + "/api/collections/meal_assignments/records/doesnotexist000", { headers })).status, 404);
    const all = await (await fetch(baseUrl + "/api/collections/meal_assignments/records?perPage=500", { headers })).json();
    assert.equal(all.totalItems, 1);
  });

  assert.doesNotMatch(logs, HOOK_FAILURE, logs);
});
