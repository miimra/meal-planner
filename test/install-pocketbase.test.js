"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const FIXTURE = path.join(ROOT, "test", "fixtures", "pocketbase-download", "fixture.zip");
const FIXTURE_SHA = crypto.createHash("sha256").update(fs.readFileSync(FIXTURE)).digest("hex");
const V = "0.43.3";
const ENDPOINT = "https://ganigeorgiev.com/meta/pocketbase/pocketbase/download";
const archive = (arch, v = V) => `pocketbase_${v}_linux_${arch}.zip`;

// A temp copy of scripts/ whose pins file is replaced by `pins`, and a PATH-level curl stub that
// records every URL it is asked for and writes `payload` to the --output target.
function sandbox(t, pins, payload = fs.readFileSync(FIXTURE)) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "install-pb-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scripts = path.join(dir, "scripts");
  fs.cpSync(path.join(ROOT, "scripts"), scripts, { recursive: true });
  fs.writeFileSync(path.join(scripts, "pocketbase-checksums.txt"), pins);
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(dir, "payload.zip"), payload);
  fs.writeFileSync(path.join(bin, "curl"), [
    "#!/bin/sh",
    'out=""; url=""',
    'while [ "$#" -gt 0 ]; do case "$1" in --output|-o) out="$2"; shift ;; http*) url="$1" ;; esac; shift; done',
    `printf '%s\\n' "$url" >> "${dir}/urls"`,
    `case "$url" in */checksums.txt) printf '%s  %s\\n' "${FIXTURE_SHA}" "x.zip" > "$out" ;; *) cp "${dir}/payload.zip" "$out" ;; esac`,
    "",
  ].join("\n"), { mode: 0o755 });
  const dest = path.join(dir, "dest");
  const install = (version, arch, extra = []) => spawnSync("sh", [path.join(scripts, "install-pocketbase.sh"), version, arch, dest, ...extra], {
    encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  const urls = () => (fs.existsSync(path.join(dir, "urls")) ? fs.readFileSync(path.join(dir, "urls"), "utf8").split("\n").filter(Boolean) : []);
  const extracted = () => (fs.existsSync(dest) ? fs.readdirSync(dest) : []);
  return { install, urls, extracted, dest, dir };
}

const pinsFor = (...entries) => entries.map(([sha, name]) => `${sha}  ${name}\n`).join("");
const OTHER = "0".repeat(64);

test("AC-1.2 the script requests only the maintainer's versioned archive URL for each architecture", (t) => {
  for (const arch of ["amd64", "arm64", "armv7"]) {
    const s = sandbox(t, pinsFor([FIXTURE_SHA, archive(arch)]));
    const r = s.install(V, arch);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(s.urls(), [`${ENDPOINT}/v${V}/${archive(arch)}`]);
  }
});

test("AC-8.1 extraction happens after the pin for the archive's own release and architecture matches", (t) => {
  const ok = sandbox(t, pinsFor([FIXTURE_SHA, archive("amd64")]));
  const r = ok.install(V, "amd64");
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(ok.extracted(), ["pocketbase"]);
  assert.ok(fs.statSync(path.join(ok.dest, "pocketbase")).mode & 0o100, "extracted binary stays executable");

  const wrongArch = sandbox(t, pinsFor([FIXTURE_SHA, archive("amd64")], [OTHER, archive("arm64")]));
  const w = wrongArch.install(V, "arm64");
  assert.notEqual(w.status, 0);
  assert.deepEqual(wrongArch.extracted(), []);

  const wrongRelease = sandbox(t, pinsFor([FIXTURE_SHA, archive("amd64", "0.43.2")]));
  assert.notEqual(wrongRelease.install(V, "amd64").status, 0);
  assert.deepEqual(wrongRelease.extracted(), []);
});

test("AC-9.1 a checksum mismatch fails before extraction and names the archive", (t) => {
  const s = sandbox(t, pinsFor([OTHER, archive("amd64")]));
  const r = s.install(V, "amd64");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, new RegExp(`${archive("amd64")}.*mismatch|mismatch.*${archive("amd64")}`));
  assert.deepEqual(s.extracted(), []);
  assert.equal(fs.existsSync(s.dest), false, "nothing is created at the destination");
});

test("AC-9.2 a corrupted archive, an empty archive and a missing pin are each rejected before extraction", (t) => {
  const flipped = Buffer.from(fs.readFileSync(FIXTURE));
  flipped[Math.floor(flipped.length / 2)] ^= 0xff;
  const pins = pinsFor([FIXTURE_SHA, archive("amd64")]);
  const corrupt = sandbox(t, pins, flipped);
  assert.notEqual(corrupt.install(V, "amd64").status, 0);
  assert.deepEqual(corrupt.extracted(), []);

  const empty = sandbox(t, pins, Buffer.alloc(0));
  assert.notEqual(empty.install(V, "amd64").status, 0);
  assert.deepEqual(empty.extracted(), []);

  const missing = sandbox(t, pins);
  const r = missing.install(V, "armv7");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no single pinned SHA-256/);
  assert.deepEqual(missing.urls(), [], "a missing pin fails before any download");
  assert.deepEqual(missing.extracted(), []);
});

test("AC-14.1 the script takes exactly version, architecture and destination and no digest from anywhere else", (t) => {
  const s = sandbox(t, pinsFor([FIXTURE_SHA, archive("amd64")]));
  const extra = s.install(V, "amd64", [FIXTURE_SHA]);
  assert.notEqual(extra.status, 0);
  assert.deepEqual(s.urls(), []);
  const text = fs.readFileSync(path.join(ROOT, "scripts", "install-pocketbase.sh"), "utf8");
  assert.ok(!/checksums\.txt|\.sha256|\$\{?(PB_SHA|SHA256|CHECKSUM)/i.test(text.replace(/pocketbase-checksums\.txt/g, "")));
  // An environment digest cannot replace the pin.
  const tampered = sandbox(t, pinsFor([OTHER, archive("amd64")]));
  const r = spawnSync("sh", [path.join(tampered.dir, "scripts", "install-pocketbase.sh"), V, "amd64", tampered.dest], {
    encoding: "utf8", env: { ...process.env, PATH: `${path.join(tampered.dir, "bin")}:${process.env.PATH}`, SHA256: FIXTURE_SHA, PB_SHA256: FIXTURE_SHA },
  });
  assert.notEqual(r.status, 0);
});

test("AC-14.2 the checksum is the pins-file entry, never anything the server returns", (t) => {
  const s = sandbox(t, pinsFor([OTHER, archive("amd64")]));
  const r = s.install(V, "amd64");
  assert.notEqual(r.status, 0);
  assert.deepEqual(s.urls(), [`${ENDPOINT}/v${V}/${archive("amd64")}`]);
  assert.deepEqual(s.extracted(), []);
});

test("AC-8.2 the script aborts on error and verifies before it extracts", () => {
  const lines = fs.readFileSync(path.join(ROOT, "scripts", "install-pocketbase.sh"), "utf8").split("\n").filter((l) => !l.trim().startsWith("#"));
  assert.ok(lines.some((l) => /^set -eu$/.test(l)));
  const verify = lines.findIndex((l) => /sha256sum/.test(l));
  const compare = lines.findIndex((l) => /"\$actual" = "\$expected"/.test(l) && /exit 1/.test(l));
  const unzip = lines.findIndex((l) => /^\s*unzip /.test(l));
  assert.ok(verify >= 0 && verify < compare && compare < unzip, "sha256 check, then abort on mismatch, then unzip");
});
