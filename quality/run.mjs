// Quality runner: loads every module in quality/checks, runs it with the shared
// context and writes quality-report.json. It never runs the test suite.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const reportPath = path.join(root, "quality-report.json");

function git(args) {
  const result = spawnSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || "").trim()}`);
  }
  return result.stdout;
}

export function parseDiff(text) {
  const changes = [];
  let current = null;
  let newLine = 0;
  for (const line of text.split("\n")) {
    const header = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (header) {
      current = { file: header[2], status: "modified", lines: [] };
      current.oldPath = header[1];
      changes.push(current);
    } else if (!current) {
      continue;
    } else if (line.startsWith("new file mode")) {
      current.status = "added";
    } else if (line.startsWith("deleted file mode")) {
      current.status = "deleted";
      current.file = current.oldPath;
    } else if (line.startsWith("rename from ")) {
      current.status = "renamed";
      current.oldFile = line.slice("rename from ".length);
    } else if (line.startsWith("rename to ")) {
      current.file = line.slice("rename to ".length);
    } else if (line.startsWith("@@")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        const start = Number(hunk[1]);
        const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
        for (let i = 0; i < count; i++) current.lines.push(start + i);
      }
    }
  }
  return changes.map(({ oldPath, ...change }) => change);
}

function collectContext() {
  const baseRef = process.env.QUALITY_BASE || "origin/main";
  let mergeBase;
  try {
    mergeBase = git(["merge-base", baseRef, "HEAD"]).trim();
  } catch (error) {
    throw new Error(`Cannot resolve QUALITY_BASE "${baseRef}": ${error.message}`);
  }
  const diff = git(["diff", "-M", "--unified=0", "--no-color", "--no-ext-diff", mergeBase, "HEAD"]);
  const limits = JSON.parse(readFileSync(path.join(root, "quality", "limits.json"), "utf8"));
  return { root, baseRef, mergeBase, limits, changes: parseDiff(diff) };
}

function validateEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return "run() must return an object";
  for (const key of ["id", "title", "summary"]) {
    if (typeof entry[key] !== "string") return `${key} must be a string`;
  }
  if (entry.status !== "pass" && entry.status !== "fail") return "status must be 'pass' or 'fail'";
  if (!Array.isArray(entry.violations)) return "violations must be an array";
  return null;
}

async function main() {
  rmSync(reportPath, { force: true });
  const context = collectContext();
  const checksDir = path.join(root, "quality", "checks");
  const files = readdirSync(checksDir).filter((name) => name.endsWith(".mjs")).sort();
  const checks = [];
  let failed = false;
  for (const name of files) {
    try {
      const module = await import(pathToFileURL(path.join(checksDir, name)).href);
      const entry = await module.run(context);
      const problem = validateEntry(entry);
      if (problem) throw new Error(`invalid check entry: ${problem}`);
      checks.push(entry);
      if (entry.status !== "pass") failed = true;
    } catch (error) {
      console.error(`Check ${name} crashed: ${error?.stack || error}`);
      checks.push({
        id: path.basename(name, ".mjs"),
        title: `Check ${name}`,
        status: "fail",
        summary: `Check crashed: ${error?.message || error}`,
        violations: [],
      });
      failed = true;
    }
  }
  writeFileSync(reportPath, JSON.stringify({ version: 1, checks }, null, 2) + "\n");
  for (const check of checks) console.log(`${check.status === "pass" ? "PASS" : "FAIL"} ${check.id}: ${check.summary}`);
  process.exitCode = failed ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
