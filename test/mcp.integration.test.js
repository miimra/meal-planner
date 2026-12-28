"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const TOKEN = "mcp-test-token-" + "x".repeat(32);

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

const ADMIN_EMAIL = "mcp-logs@example.com";
const ADMIN_PASSWORD = "mcp-logs-integration-password";

// `dev` makes PocketBase print per-request lines and creates a superuser so the stored request logs can be read.
async function start(t, mcpToken, { dev = false } = {}) {
  const pocketbase = findPocketBase();
  if (!pocketbase) {
    t.skip("set POCKETBASE_BIN to run PocketBase integration tests");
    return null;
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-"));
  const hooksDir = path.join(tempDir, "pb_hooks");
  fs.cpSync(path.join(ROOT, "pb_hooks"), hooksDir, { recursive: true });
  // Apply the repository migrations to the temporary database, as the deployed server does.
  const migrationsDir = path.join(ROOT, "pb_migrations");
  const migrate = spawnSync(pocketbase, ["migrate", "up", "--dir", path.join(tempDir, "pb_data"), "--migrationsDir", migrationsDir, "--hooksDir", hooksDir, "--dev=false"], { encoding: "utf8" });
  assert.equal(migrate.status, 0, migrate.stdout + "\n" + migrate.stderr);
  const migrationFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".js"));
  assert.ok(migrationFiles.length > 0);
  for (const f of migrationFiles) assert.ok(migrate.stdout.includes("Applied " + f), `migration ${f} applied:\n${migrate.stdout}`);
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = { ...process.env };
  delete env.MCP_AUTH_TOKEN;
  if (mcpToken !== undefined) env.MCP_AUTH_TOKEN = mcpToken;
  if (dev) {
    const admin = spawnSync(pocketbase, ["superuser", "upsert", ADMIN_EMAIL, ADMIN_PASSWORD, "--dir", path.join(tempDir, "pb_data"), "--migrationsDir", migrationsDir, "--hooksDir", hooksDir, "--dev=false"], { encoding: "utf8" });
    assert.equal(admin.status, 0, admin.stdout + admin.stderr);
  }
  const child = spawn(pocketbase, [
    "serve", "--dir", path.join(tempDir, "pb_data"),
    "--hooksDir", hooksDir, "--migrationsDir", migrationsDir,
    "--publicDir", path.join(tempDir, "public"),
    "--http", `127.0.0.1:${port}`,
    "--automigrate=false", "--hooksWatch=false", `--dev=${dev}`,
  ], { stdio: ["ignore", "pipe", "pipe"], env });
  const state = { logs: "" };
  child.stdout.on("data", (chunk) => { state.logs += chunk; });
  child.stderr.on("data", (chunk) => { state.logs += chunk; });
  t.after(async () => {
    if (child.exitCode === null) {
      await new Promise((resolve) => { child.once("exit", resolve); child.kill("SIGTERM"); });
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  for (let attempt = 0; attempt < 600; attempt += 1) {
    if (child.exitCode !== null) assert.fail(`PocketBase exited before starting\n${state.logs}`);
    try {
      const response = await fetch(baseUrl + "/api/health");
      if (response.ok) return { baseUrl, state };
    } catch (_) {}
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`PocketBase did not start\n${state.logs}`);
}

function rpc(baseUrl, body, headers = {}) {
  return fetch(baseUrl + "/api/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const auth = { Authorization: "Bearer " + TOKEN };
const PING = { jsonrpc: "2.0", id: 1, method: "ping" };

test("AC-15.1 the PocketBase binary under test is the pinned version", (t) => {
  // Only an explicitly selected binary is held to the pin; an ambient one on PATH is not what CI installs.
  const pocketbase = process.env.POCKETBASE_BIN && fs.existsSync(process.env.POCKETBASE_BIN) ? process.env.POCKETBASE_BIN : "";
  if (!pocketbase) {
    if (process.env.GITHUB_ACTIONS === "true") assert.fail("no PocketBase binary in CI");
    return t.skip("set POCKETBASE_BIN to run PocketBase integration tests");
  }
  const pinned = /^ARG PB_VERSION=(.*)$/m.exec(fs.readFileSync(path.join(ROOT, "Dockerfile"), "utf8"))[1].trim();
  const expected = process.env.POCKETBASE_COMPATIBILITY_VERSION && process.env.GITHUB_ACTIONS !== "true" ? process.env.POCKETBASE_COMPATIBILITY_VERSION : pinned;
  const r = spawnSync(pocketbase, ["--version"], { encoding: "utf8" });
  const found = r.stdout.trim();
  // Outside CI and without an opt-in, a host binary that is not the pin skips the guard instead of failing the local gate.
  if (found !== `pocketbase version ${expected}` && expected === pinned && process.env.GITHUB_ACTIONS !== "true") {
    return t.skip(`${found} found, pinned version is ${pinned}`);
  }
  assert.equal(found, `pocketbase version ${expected}`);
});

test("MCP endpoint authenticates and dispatches when a token is configured", { timeout: 30_000 }, async (t) => {
  const server = await start(t, TOKEN);
  if (!server) return;
  const { baseUrl, state } = server;

  // AC-16, AC-17: missing, empty and wrong credentials all get exactly the same detail-free 401.
  const rejected = [
    {},
    { Authorization: "" },
    { Authorization: "Bearer " },
    { Authorization: "Bearer " + "w".repeat(10) },
    { Authorization: "Bearer " + "w".repeat(TOKEN.length) },
    { Authorization: "Basic " + Buffer.from("user:" + TOKEN).toString("base64") },
  ];
  for (const headers of rejected) {
    const response = await rpc(baseUrl, PING, headers);
    const body = await response.text();
    assert.equal(response.status, 401, JSON.stringify(headers));
    assert.deepEqual(JSON.parse(body), { error: "unauthorized" });
    assert.equal(response.headers.get("www-authenticate"), "Bearer");
  }

  // AC-12: ping and notifications.
  const ping = await rpc(baseUrl, PING, auth);
  assert.equal(ping.status, 200);
  assert.deepEqual(await ping.json(), { jsonrpc: "2.0", id: 1, result: {} });
  const note = await rpc(baseUrl, { jsonrpc: "2.0", method: "notifications/initialized" }, auth);
  assert.equal(note.status, 202);
  assert.equal(await note.text(), "");

  // AC-10, AC-11.
  const malformed = await rpc(baseUrl, "{nope", auth);
  assert.equal((await malformed.json()).error.code, -32700);
  const unknown = await rpc(baseUrl, { jsonrpc: "2.0", id: 2, method: "does/not/exist" }, auth);
  assert.equal((await unknown.json()).error.code, -32601);

  // AC-9: GET with a valid token.
  const get = await fetch(baseUrl + "/api/mcp", { headers: auth });
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("allow"), "POST");
  assert.deepEqual(await get.json(), { error: "method_not_allowed" });
  assert.equal((await fetch(baseUrl + "/api/mcp")).status, 401);

  // AC-8: bodies over 64 KB.
  const big = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping", params: { pad: "a".repeat(70 * 1024) } });
  assert.equal((await rpc(baseUrl, big, auth)).status, 413);
  const edge = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping", params: { pad: "a".repeat(60 * 1024) } });
  assert.equal((await rpc(baseUrl, edge, auth)).status, 200);

  // AC-7: the token never shows up in logs.
  assert.equal(state.logs.includes(TOKEN), false);
  assert.equal(/MCP endpoint disabled/.test(state.logs), false);
});

test("MCP endpoint is 404 without MCP_AUTH_TOKEN and logs one disabled line", { timeout: 30_000 }, async (t) => {
  const server = await start(t, undefined);
  if (!server) return;
  const { baseUrl, state } = server;
  assert.equal((await rpc(baseUrl, PING)).status, 404);
  assert.equal((await rpc(baseUrl, PING, auth)).status, 404);
  assert.equal((await fetch(baseUrl + "/api/mcp", { headers: auth })).status, 404);
  assert.equal((await fetch(baseUrl + "/api/health")).status, 200);
  assert.equal(state.logs.split("\n").filter((line) => /MCP.*disabled/i.test(line)).length, 1);
});

test("MCP endpoint is 404 when the token is shorter than 32 characters", { timeout: 30_000 }, async (t) => {
  const short = "s".repeat(31);
  const server = await start(t, short);
  if (!server) return;
  const { baseUrl, state } = server;
  assert.equal((await rpc(baseUrl, PING, { Authorization: "Bearer " + short })).status, 404);
  assert.equal((await fetch(baseUrl + "/api/health")).status, 200);
  assert.equal(state.logs.split("\n").filter((line) => /MCP.*disabled/i.test(line)).length, 1);
  assert.equal(state.logs.includes(short), false);
});

test("AC-19.2 an empty MCP_AUTH_TOKEN is treated as unset", { timeout: 30_000 }, async (t) => {
  const server = await start(t, "");
  if (!server) return;
  assert.equal((await rpc(server.baseUrl, PING, { Authorization: "Bearer " })).status, 404);
  assert.equal((await rpc(server.baseUrl, PING)).status, 404);
});

test("AC-20.1 a 32-character token enables the endpoint", { timeout: 30_000 }, async (t) => {
  const exact = "e".repeat(32);
  const server = await start(t, exact);
  if (!server) return;
  const response = await rpc(server.baseUrl, PING, { Authorization: "Bearer " + exact });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 1, result: {} });
});

test("AC-21.1 the bearer token never reaches the server logs or the stored request logs", { timeout: 60_000 }, async (t) => {
  const server = await start(t, TOKEN, { dev: true });
  if (!server) return;
  const { baseUrl, state } = server;
  const wrong = "wrong-token-" + "q".repeat(32);
  assert.equal((await rpc(baseUrl, PING, auth)).status, 200);
  assert.equal((await rpc(baseUrl, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_context", arguments: {} } }, auth)).status, 200);
  assert.equal((await fetch(baseUrl + "/api/mcp", { headers: auth })).status, 405);
  assert.equal((await rpc(baseUrl, PING, { Authorization: "Bearer " + wrong })).status, 401);

  assert.ok(state.logs.includes("MCP call: get_context -> ok"));
  assert.ok(/\/api\/mcp/.test(state.logs), "dev mode prints request lines, so the check is meaningful");
  for (const secret of [TOKEN, wrong, "Bearer " + TOKEN]) assert.equal(state.logs.includes(secret), false);

  const login = await fetch(baseUrl + "/api/collections/_superusers/auth-with-password", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ identity: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  });
  const logs = await fetch(baseUrl + "/api/logs?perPage=200", { headers: { Authorization: "Bearer " + (await login.json()).token } });
  assert.equal(logs.status, 200);
  const stored = JSON.stringify(await logs.json());
  for (const secret of [TOKEN, wrong]) assert.equal(stored.includes(secret), false);
});

test("AC-10.1 other routes keep PocketBase's own 401 for the MCP token and for unknown tokens", { timeout: 30_000 }, async (t) => {
  const server = await start(t, TOKEN);
  if (!server) return;
  const { baseUrl } = server;
  for (const token of [TOKEN, "w".repeat(40)]) {
    const response = await fetch(baseUrl + "/api/collections/users/records", { headers: { Authorization: "Bearer " + token } });
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.status, 401);
    assert.equal(typeof body.message, "string");
    assert.notEqual(body.error, "unauthorized");
  }
});

test("AC-10.2 sibling paths of /api/mcp are not treated as the MCP route", { timeout: 30_000 }, async (t) => {
  const server = await start(t, TOKEN);
  if (!server) return;
  const { baseUrl } = server;
  for (const route of ["/api/mcpx", "/api/mcp/"]) {
    const withToken = await fetch(baseUrl + route, { headers: auth });
    const withWrong = await fetch(baseUrl + route, { headers: { Authorization: "Bearer " + "w".repeat(40) } });
    const body = await withToken.text();
    assert.notEqual(withToken.status, 200);
    assert.notEqual(withToken.status, 405);
    assert.equal(body.includes('"unauthorized"'), false);
    assert.equal(withToken.status, withWrong.status);
    assert.equal(body, await withWrong.text());
  }
});

test("MCP initialize, tools/list and tools/call work over HTTP", { timeout: 30_000 }, async (t) => {
  const server = await start(t, TOKEN);
  if (!server) return;
  const { baseUrl, state } = server;

  const init = await (await rpc(baseUrl, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }, auth)).json();
  assert.equal(init.result.protocolVersion, "2025-03-26");
  assert.deepEqual(init.result.capabilities, { tools: {} });
  assert.equal(init.result.serverInfo.name, "meal-planner");
  assert.ok(init.result.instructions.length < 2000);

  const list = await (await rpc(baseUrl, { jsonrpc: "2.0", id: 2, method: "tools/list" }, auth)).json();
  const names = list.result.tools.map((tool) => tool.name);
  assert.ok(names.includes("get_context"));
  for (const tool of list.result.tools) {
    assert.ok(tool.title && tool.description);
    assert.equal(tool.inputSchema.type, "object");
  }

  const called = await (await rpc(baseUrl, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_context", arguments: {} } }, auth)).json();
  assert.match(called.result.structuredContent.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(JSON.parse(called.result.content[0].text), called.result.structuredContent);

  const unknown = await (await rpc(baseUrl, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "nope" } }, auth)).json();
  assert.equal(typeof unknown.error.code, "number");
  assert.ok(state.logs.includes("MCP call: get_context -> ok"));
  assert.equal(state.logs.includes(TOKEN), false);
});
