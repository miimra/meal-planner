// Suppressions check: a change must not silence the tools that measure it.
// It fails on suppression markers added on changed lines and on widened
// coverage or tsconfig excludes. Marker names are assembled from fragments so
// this file never contains a literal marker itself.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const j = (...parts) => parts.join("");

const MARKERS = [
  j("eslint", "-disable"),
  j("@ts", "-ignore"),
  j("@ts", "-expect-error"),
  j("@ts", "-nocheck"),
  j("# ", "noqa"),
  j("# type", ": ignore"),
  j("# pragma", ": no cover"),
  j("#pragma", " warning disable"),
  j("// ", "ignore:"),
  j("istanbul", " ignore"),
  j("c8", " ignore"),
  j("node:coverage", " ignore"),
  j("node:coverage", " disable"),
].map((name) => ({
  name,
  regex: new RegExp(
    name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/# /g, "#\\s*").replace(/: /g, ":\\s*").replace(/ /g, "\\s+"),
  ),
}));

function gitShow(root, rev, file) {
  const result = spawnSync("git", ["show", `${rev}:${file}`], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

function readHead(root, file) {
  const full = path.join(root, file);
  return existsSync(full) ? readFileSync(full, "utf8") : null;
}

// Removes comments and trailing commas outside of string literals.
function stripJsonc(text) {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      out += text.slice(i, end + 1);
      i = end + 1;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
    } else if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

function parseJson(text) {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(stripJsonc(text));
  }
}

function scanMarkers(root, change, violations) {
  if (change.status === "deleted" || !change.lines.length) return;
  const text = readHead(root, change.file);
  if (text === null) return;
  const fileLines = text.split("\n");
  for (const lineNo of change.lines) {
    const content = fileLines[lineNo - 1];
    if (content === undefined) continue;
    const marker = MARKERS.find((m) => m.regex.test(content));
    if (marker) violations.push({ file: change.file, line: lineNo, message: `Suppression marker "${marker.name}" added` });
  }
}

const COVERAGE_FLAG = /--test-coverage-(exclude|include)(?:=|\s+)("[^"]*"|'[^']*'|\S+)/g;

function coverageFlags(pkg) {
  const counts = new Map();
  for (const script of Object.values(pkg?.scripts ?? {})) {
    if (typeof script !== "string") continue;
    for (const match of script.matchAll(COVERAGE_FLAG)) {
      const key = `${match[1]}\u0000${match[2].replace(/^(["'])(.*)\1$/, "$2")}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
}

function checkPackage(context, change, violations) {
  const headText = readHead(context.root, change.file);
  if (headText === null) return;
  const base = parseJson(gitShow(context.root, context.mergeBase, change.oldFile ?? change.file));
  const before = coverageFlags(base);
  for (const [key, count] of coverageFlags(parseJson(headText))) {
    if (count <= (before.get(key) ?? 0)) continue;
    const [kind, pattern] = key.split("\u0000");
    violations.push({ file: change.file, message: `Coverage ${kind} pattern "${pattern}" added to package.json scripts` });
  }
}

function checkTsconfig(context, change, violations) {
  const headText = readHead(context.root, change.file);
  if (headText === null) return;
  const base = parseJson(gitShow(context.root, context.mergeBase, change.oldFile ?? change.file));
  const known = new Set(Array.isArray(base?.exclude) ? base.exclude : []);
  const head = parseJson(headText);
  for (const entry of Array.isArray(head?.exclude) ? head.exclude : []) {
    if (!known.has(entry)) violations.push({ file: change.file, message: `tsconfig exclude entry "${entry}" added` });
  }
}

export async function run(context) {
  const violations = [];
  for (const change of context.changes) {
    if (change.status === "deleted") continue;
    scanMarkers(context.root, change, violations);
    const name = path.posix.basename(change.file);
    try {
      if (change.file === "package.json") checkPackage(context, change, violations);
      else if (/^tsconfig.*\.json$/.test(name)) checkTsconfig(context, change, violations);
    } catch (error) {
      violations.push({ file: change.file, message: `Cannot parse ${change.file}: ${error.message}` });
    }
  }
  const pass = violations.length === 0;
  return {
    id: "suppressions",
    title: "No new suppressions",
    status: pass ? "pass" : "fail",
    summary: pass
      ? "No suppression markers or widened excludes in this change"
      : `${violations.length} suppression violation(s) in this change`,
    violations,
  };
}
