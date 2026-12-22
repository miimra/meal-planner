"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const SUPERUSER_EMAIL = "build-identity@example.test";
const SUPERUSER_PASSWORD = "build-identity-password";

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

async function startPocketBase(t, identity, withSuperuser = false) {
  const pocketbase = findPocketBase();
  if (!pocketbase) {
    t.skip("set POCKETBASE_BIN to run PocketBase integration tests");
    return null;
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "build-identity-"));
  const hooksDir = path.join(tempDir, "pb_hooks");
  fs.cpSync(path.join(ROOT, "pb_hooks"), hooksDir, { recursive: true });
  if (identity) {
    fs.writeFileSync(
      path.join(hooksDir, "build_identity.js"),
      `module.exports = Object.freeze(${JSON.stringify(identity)});\n`,
    );
  }

  const dataDir = path.join(tempDir, "pb_data");
  // Apply the repository migrations to the temporary database, as the deployed server does.
  const migrationsDir = path.join(ROOT, "pb_migrations");
  const migrate = spawnSync(pocketbase, ["migrate", "up", "--dir", dataDir, "--migrationsDir", migrationsDir, "--hooksDir", hooksDir, "--dev=false"], { encoding: "utf8" });
  assert.equal(migrate.status, 0, migrate.stdout + "\n" + migrate.stderr);
  const migrationFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".js"));
  assert.ok(migrationFiles.length > 0);
  for (const f of migrationFiles) assert.ok(migrate.stdout.includes("Applied " + f), `migration ${f} applied:\n${migrate.stdout}`);
  if (withSuperuser) {
    const setup = spawnSync(pocketbase, [
      "superuser", "upsert", SUPERUSER_EMAIL, SUPERUSER_PASSWORD,
      "--dir", dataDir,
      "--hooksDir", hooksDir, "--migrationsDir", migrationsDir,
      "--dev=false",
    ], { encoding: "utf8" });
    assert.equal(setup.status, 0, setup.stdout + "\n" + setup.stderr);
  }

  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(pocketbase, [
    "serve", "--dir", dataDir,
    "--hooksDir", hooksDir, "--migrationsDir", migrationsDir,
    "--publicDir", path.join(tempDir, "public"),
    "--http", `127.0.0.1:${port}`,
    "--automigrate=false", "--hooksWatch=false", "--dev=false",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk; });
  child.stderr.on("data", (chunk) => { logs += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      await new Promise((resolve) => {
        child.once("exit", resolve);
        child.kill("SIGTERM");
      });
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  let lastHealthResponse = "no response";
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (child.exitCode !== null) assert.fail(`PocketBase exited before starting\n${logs}`);
    try {
      const response = await fetch(baseUrl + "/api/health");
      if (response.ok) return baseUrl;
      lastHealthResponse = `${response.status} ${await response.text()}`;
    } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`PocketBase did not start (${lastHealthResponse})\n${logs}`);
}

async function json(baseUrl, pathname) {
  const response = await fetch(baseUrl + pathname);
  assert.equal(response.status, 200);
  return response.json();
}

test("PocketBase exposes injected build identity consistently", { timeout: 15_000 }, async (t) => {
  const identity = {
    service: "meal-planner",
    version: "0.1.0+2.abc1234",
    commit: "0123456789abcdef0123456789abcdef01234567",
    builtAt: "2026-10-16T02:30:00Z",
  };
  const baseUrl = await startPocketBase(t, identity);
  if (!baseUrl) return;

  const version = await json(baseUrl, "/version");
  const versionAgain = await json(baseUrl, "/version");
  const apiVersion = await json(baseUrl, "/api/version");
  const health = await json(baseUrl, "/api/health");

  assert.deepEqual(version, identity);
  assert.deepEqual(versionAgain, identity);
  assert.deepEqual(apiVersion, identity);
  assert.deepEqual(Object.fromEntries(Object.keys(identity).map((key) => [key, health[key]])), identity);
  assert.deepEqual(Object.keys(health).sort(), ["builtAt", "code", "commit", "data", "message", "service", "version"]);
  assert.equal(health.message, "API is healthy.");
  assert.equal(health.code, 200);
  assert.deepEqual(health.data, {});
});

test("PocketBase uses development identity without injected metadata", { timeout: 15_000 }, async (t) => {
  const baseUrl = await startPocketBase(t);
  if (!baseUrl) return;

  const version = await json(baseUrl, "/version");
  const apiVersion = await json(baseUrl, "/api/version");
  const health = await json(baseUrl, "/api/health");

  assert.deepEqual(version, {
    service: "meal-planner",
    version: "development",
    commit: "development",
    builtAt: "development",
  });
  assert.deepEqual(apiVersion, version);
  assert.deepEqual(Object.fromEntries(Object.keys(version).map((key) => [key, health[key]])), version);
});

test("PocketBase health preserves superuser fields alongside build identity", { timeout: 15_000 }, async (t) => {
  const identity = {
    service: "meal-planner",
    version: "0.1.0+2.abc1234",
    commit: "0123456789abcdef0123456789abcdef01234567",
    builtAt: "2026-10-16T02:30:00Z",
  };
  const baseUrl = await startPocketBase(t, identity, true);
  if (!baseUrl) return;

  const authResponse = await fetch(baseUrl + "/api/collections/_superusers/auth-with-password", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ identity: SUPERUSER_EMAIL, password: SUPERUSER_PASSWORD }),
  });
  const auth = await authResponse.json();
  assert.equal(authResponse.status, 200, JSON.stringify(auth));

  const response = await fetch(baseUrl + "/api/health", {
    headers: {
      Authorization: "Bearer " + auth.token,
      "CF-Connecting-IP": "203.0.113.12",
    },
  });
  const health = await response.json();
  assert.equal(response.status, 200, JSON.stringify(health));
  assert.deepEqual(Object.fromEntries(Object.keys(identity).map((key) => [key, health[key]])), identity);
  assert.deepEqual(Object.keys(health.data).sort(), ["canBackup", "possibleProxyHeader", "realIP"]);
  assert.equal(health.data.canBackup, true);
  assert.equal(health.data.possibleProxyHeader, "CF-Connecting-IP");
  assert.equal(health.data.realIP, "127.0.0.1");

  const forwardedResponse = await fetch(baseUrl + "/api/health", {
    headers: {
      Authorization: "Bearer " + auth.token,
      "X-Forwarded-For": "203.0.113.12",
    },
  });
  const forwardedHealth = await forwardedResponse.json();
  assert.equal(forwardedResponse.status, 200, JSON.stringify(forwardedHealth));
  assert.equal(forwardedHealth.data.possibleProxyHeader, "");
});

test("the static Next.js export builds with its pages and stylesheet", { timeout: 300_000 }, (t) => {
  // Built in a disposable project so the checkout's out/.next are never touched and no cache is reused.
  const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "export-build-")));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  for (const entry of ["app", "public", "package.json", "next.config.ts", "tsconfig.json", "postcss.config.mjs"]) {
    if (fs.existsSync(path.join(ROOT, entry))) fs.cpSync(path.join(ROOT, entry), path.join(project, entry), { recursive: true });
  }
  fs.cpSync(path.join(ROOT, "node_modules"), path.join(project, "node_modules"), { recursive: true, verbatimSymlinks: true });
  const env = { ...process.env, NODE_TEST_CONTEXT: "", NEXT_TELEMETRY_DISABLED: "1" };
  delete env.NODE_V8_COVERAGE; // generated bundles must not enter the suite's coverage
  const build = spawnSync("npm", ["run", "build"], { cwd: project, encoding: "utf8", env });
  assert.equal(build.status, 0, build.stdout + "\n" + build.stderr);
  const out = path.join(project, "out");
  for (const file of ["index.html", "manifest.webmanifest", "week/index.html", "categories/index.html"]) {
    assert.ok(fs.statSync(path.join(out, file)).size > 0, file);
  }
  const html = fs.readFileSync(path.join(out, "index.html"), "utf8");
  const css = /href="(\/_next\/static\/[^"]+\.css)"/.exec(html);
  assert.ok(css, "index.html does not reference a compiled stylesheet");
  assert.ok(fs.statSync(path.join(out, css[1])).size > 0);
});
