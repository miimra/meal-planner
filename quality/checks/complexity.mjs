// Complexity check: every function the change adds or touches must stay within the
// cyclomatic / lines-of-code / parameter limits, unless it was already over a limit
// on the base branch and did not get worse. Metrics come from the pinned lizard.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const ID = "complexity";
const TITLE = "Complexity of changed functions";
const SUPPORTED = new Set([".ts", ".tsx", ".js", ".mjs"]);
const METRICS = [
  { key: "cyclomatic", limitKey: "cyclomatic", label: "cyclomatic complexity" },
  { key: "nloc", limitKey: "nloc", label: "lines of code" },
  { key: "parameters", limitKey: "parameters", label: "parameter count" },
];

function isMeasured(change) {
  return change.status !== "deleted" && SUPPORTED.has(path.extname(change.file));
}

// Source order; when starts tie the enclosing (longer) function comes first.
function bySource(a, b) {
  return a.startLine - b.startLine || b.endLine - a.endLine;
}

function byName(functions) {
  const groups = new Map();
  for (const fn of functions) {
    if (!groups.has(fn.name)) groups.set(fn.name, []);
    groups.get(fn.name).push(fn);
  }
  return groups;
}

// Pair each head function with the base function of the same name and the same
// rank by source start line among functions sharing that name (lizard may list a
// nested function before the one enclosing it, so its output order is not usable).
function pairWithBase(headFunctions, baseFunctions) {
  const baseGroups = byName(baseFunctions);
  for (const group of baseGroups.values()) group.sort(bySource);
  const rank = new Map();
  for (const group of byName(headFunctions).values()) {
    group.sort(bySource).forEach((fn, i) => rank.set(fn, i));
  }
  return headFunctions.map((fn) => ({ fn, base: (baseGroups.get(fn.name) || [])[rank.get(fn)] }));
}

// A head function with no base counterpart is new, even if the diff only deleted lines.
function isChanged(change, { fn, base }) {
  if (change.status === "added" || !base) return true;
  return change.lines.some((line) => line >= fn.startLine && line <= fn.endLine);
}

function violationsFor(file, { fn, base }, limits) {
  const found = [];
  for (const metric of METRICS) {
    const value = fn[metric.key];
    const limit = limits[metric.limitKey];
    if (!(value > limit)) continue;
    if (base && !(value > base[metric.key])) continue;
    const suffix = base ? ` (${base[metric.key]} on the base branch)` : "";
    found.push({
      file,
      line: fn.startLine,
      message: `${fn.name}(): ${metric.label} ${value}, limit ${limit}${suffix}`,
    });
  }
  return found;
}

/**
 * Pure evaluation. headMetrics / baseMetrics map a file path to the lizard functions
 * `{ name, startLine, endLine, cyclomatic, nloc, parameters }` of that file.
 */
export function evaluate({ changes, headMetrics, baseMetrics, limits }) {
  const violations = [];
  let checked = 0;
  for (const change of changes.filter(isMeasured)) {
    const head = headMetrics[change.file] || [];
    const base = change.status === "added" ? [] : baseMetrics[change.oldFile || change.file] || [];
    for (const pair of pairWithBase(head, base)) {
      if (!isChanged(change, pair)) continue;
      checked += 1;
      violations.push(...violationsFor(change.file, pair, limits));
    }
  }
  const summary = violations.length
    ? `${violations.length} complexity violation(s) in ${checked} changed function(s)`
    : `${checked} changed function(s) within the complexity limits`;
  return { id: ID, title: TITLE, status: violations.length ? "fail" : "pass", summary, violations };
}

function splitCsvLine(line) {
  const fields = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (quoted && char === '"' && line[i + 1] === '"') {
      field += '"';
      i += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === "," && !quoted) {
      fields.push(field);
      field = "";
    } else {
      field += char;
    }
  }
  fields.push(field);
  return fields;
}

// lizard --csv columns: NLOC,CCN,token,PARAM,length,location,file,function,long_name,start,end
export function parseLizardCsv(text) {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => splitCsvLine(line.replace(/\r$/, "")))
    .filter((fields) => fields.length >= 11)
    .map((fields) => ({
      name: fields[7],
      startLine: Number(fields[9]),
      endLine: Number(fields[10]),
      cyclomatic: Number(fields[1]),
      nloc: Number(fields[0]),
      parameters: Number(fields[3]),
    }));
}

function lizardCommand() {
  const candidates = [];
  if (process.env.QUALITY_LIZARD) candidates.push(process.env.QUALITY_LIZARD.split(" "));
  candidates.push(["lizard"], ["python3", "-m", "lizard"]);
  for (const command of candidates) {
    const probe = spawnSync(command[0], [...command.slice(1), "--version"], { encoding: "utf8" });
    if (!probe.error && probe.status === 0) return command;
  }
  throw new Error("lizard is not installed; run pip install -r quality/requirements.txt");
}

function measure(command, content, extension) {
  const dir = mkdtempSync(path.join(tmpdir(), "quality-lizard-"));
  try {
    // lizard picks its parser from the extension; .mjs is parsed as .js
    const name = `source${extension === ".mjs" ? ".js" : extension}`;
    writeFileSync(path.join(dir, name), content);
    const result = spawnSync(command[0], [...command.slice(1), "--csv", name], {
      cwd: dir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error || result.status !== 0) {
      throw new Error(`lizard failed: ${result.error?.message || (result.stderr || "").trim()}`);
    }
    return parseLizardCsv(result.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readBase(root, mergeBase, file) {
  const result = spawnSync("git", ["show", `${mergeBase}:${file}`], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`git show ${mergeBase}:${file} failed: ${result.error?.message || (result.stderr || "").trim()}`);
  }
  return result.stdout;
}

export async function run(context) {
  const measured = context.changes.filter(isMeasured);
  const headMetrics = {};
  const baseMetrics = {};
  if (measured.length > 0) {
    const command = lizardCommand();
    for (const change of measured) {
      const extension = path.extname(change.file);
      headMetrics[change.file] = measure(command, readFileSync(path.join(context.root, change.file), "utf8"), extension);
      if (change.status === "added") continue;
      const oldFile = change.oldFile || change.file;
      baseMetrics[oldFile] = measure(command, readBase(context.root, context.mergeBase, oldFile), extension);
    }
  }
  return evaluate({
    changes: context.changes,
    headMetrics,
    baseMetrics,
    limits: context.limits.complexity,
  });
}
