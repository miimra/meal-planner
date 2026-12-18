// Suppressions check: a change must not silence the tools that measure it.
// It fails on suppression markers added on changed lines and on widened
// coverage or tsconfig excludes. Marker names are assembled from fragments so
// this file never contains a literal marker itself.
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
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

// Reads a changed entry without following links: a symlink yields its link
// text (what git tracks), and anything that is not a file or link yields null.
function readEntry(root, file) {
  const full = path.join(root, file);
  let stat;
  try {
    stat = lstatSync(full);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink()) return { text: readlinkSync(full), symlink: true };
  return stat.isFile() ? { text: readFileSync(full, "utf8"), symlink: false } : null;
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
  // Trailing commas are dropped only where they are syntax, never inside strings.
  return out.replace(/("(?:[^"\\]|\\.)*")|,(\s*[}\]])/g, (match, str, close) => str ?? close);
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return JSON.parse(stripJsonc(text));
  }
}

// The base side only supplies what was already allowed; if it cannot be read, nothing was.
function parseBase(text) {
  try {
    return text === null ? null : parseJson(text);
  } catch {
    return null;
  }
}

function scanMarkers(root, change, violations) {
  if (change.status === "deleted" || !change.lines.length) return;
  const entry = readEntry(root, change.file);
  if (entry === null) return;
  const fileLines = entry.text.split("\n");
  for (const lineNo of change.lines) {
    const content = fileLines[lineNo - 1];
    if (content === undefined) continue;
    const marker = MARKERS.find((m) => m.regex.test(content));
    if (marker) violations.push({ file: change.file, line: lineNo, message: `Suppression marker "${marker.name}" added` });
  }
}

// Splits a shell command into words, keeping quoted text together.
function shellWords(script) {
  const words = [];
  let word = null;
  let quote = null;
  for (const ch of script) {
    if (quote) {
      if (ch === quote) quote = null;
      else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      word ??= "";
    } else if (/[\s;&|]/.test(ch)) {
      if (word !== null) words.push(word);
      word = null;
    } else {
      word = (word ?? "") + ch;
    }
  }
  if (word !== null) words.push(word);
  return words;
}

const COVERAGE_FLAG = /^--test-coverage-(exclude|include)(?:=([\s\S]*))?$/;

// Returns Map<script name, Map<"kind\0pattern", occurrences>>.
function coverageFlags(pkg) {
  const scripts = new Map();
  for (const [name, script] of Object.entries(pkg?.scripts ?? {})) {
    if (typeof script !== "string") continue;
    const counts = new Map();
    const words = shellWords(script);
    for (let i = 0; i < words.length; i += 1) {
      const match = COVERAGE_FLAG.exec(words[i]);
      if (!match) continue;
      const pattern = match[2] ?? words[(i += 1)];
      if (pattern === undefined) continue;
      const key = `${match[1]}\u0000${pattern}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    scripts.set(name, counts);
  }
  return scripts;
}

function checkPackage(context, change, entry, violations) {
  const base = coverageFlags(parseBase(gitShow(context.root, context.mergeBase, change.oldFile ?? change.file)));
  for (const [name, flags] of coverageFlags(parseJson(entry.text))) {
    const before = base.get(name);
    for (const [key, count] of flags) {
      if (count <= (before?.get(key) ?? 0)) continue;
      const [kind, pattern] = key.split("\u0000");
      violations.push({ file: change.file, message: `Coverage ${kind} pattern "${pattern}" added to package.json script "${name}"` });
    }
  }
}

function checkTsconfig(context, change, entry, violations) {
  const base = parseBase(gitShow(context.root, context.mergeBase, change.oldFile ?? change.file));
  const known = new Set(Array.isArray(base?.exclude) ? base.exclude : []);
  const head = parseJson(entry.text);
  for (const item of Array.isArray(head?.exclude) ? head.exclude : []) {
    if (!known.has(item)) violations.push({ file: change.file, message: `tsconfig exclude entry "${item}" added` });
  }
}

export async function run(context) {
  const violations = [];
  for (const change of context.changes) {
    if (change.status === "deleted") continue;
    scanMarkers(context.root, change, violations);
    const entry = readEntry(context.root, change.file);
    if (entry === null || entry.symlink) continue;
    try {
      if (change.file === "package.json") checkPackage(context, change, entry, violations);
      else if (change.file === "tsconfig.json") checkTsconfig(context, change, entry, violations);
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
