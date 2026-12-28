// Coverage check: changed executable lines against the limit, and total line
// coverage against the base branch's lcov.info when one is available.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const MINIMUM_TOTAL_PERCENT = 80;

/** Total coverage of 80% or more always passes; below it, it may not drop under the base. */
function totalRegressed(head, base) {
  return base.found > 0 && head.hit * base.found < base.hit * head.found && head.hit * 100 < MINIMUM_TOTAL_PERCENT * head.found;
}
const ID = "coverage";
const TITLE = "Test coverage";

// Returns Map<repo-relative file, Map<line, hits>>.
function parseLcov(text, root) {
  const files = new Map();
  let lines = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      let file = line.slice(3);
      if (path.isAbsolute(file)) file = path.relative(root, file);
      file = path.normalize(file).split(path.sep).join("/");
      if (!files.has(file)) files.set(file, new Map());
      lines = files.get(file);
    } else if (line.startsWith("DA:") && lines) {
      const [num, hits] = line.slice(3).split(",");
      const n = Number(num);
      if (Number.isInteger(n)) lines.set(n, (lines.get(n) || 0) + (Number(hits) || 0));
    } else if (line === "end_of_record") {
      lines = null;
    }
  }
  return files;
}

// Node 22 reports the test files themselves in lcov; Node 23+ leaves them out. The total
// excludes them (Node's own default test-file patterns) so a baseline recorded on either
// version compares with the same set of files.
const EXT = "[cm]?[jt]s";
const TEST_FILE = new RegExp(`(^|/)test/(.+/)?[^/]+\\.${EXT}$|(^|/)(test|test-[^/]*)\\.${EXT}$|[-_.]test\\.${EXT}$`);

function totals(files) {
  let found = 0;
  let hit = 0;
  for (const [file, lines] of files) {
    if (TEST_FILE.test(file)) continue;
    for (const hits of lines.values()) {
      found++;
      if (hits > 0) hit++;
    }
  }
  return { found, hit };
}

const pct = (hit, found) => (found === 0 ? 100 : (hit / found) * 100);
const fmt = (value) => `${Math.floor(value * 100) / 100}%`;

export function run(context) {
  const { root, changes = [] } = context;
  const limit = context.limits.coverage.changedLines;
  const headPath = path.join(root, "lcov.info");
  const basePath = path.join(root, "quality-baseline", "lcov.info");

  if (!existsSync(headPath)) {
    return {
      id: ID,
      title: TITLE,
      status: "fail",
      summary: "lcov.info not found: run `npm test` first (the quality command does not run the tests).",
      violations: [],
    };
  }

  const head = parseLcov(readFileSync(headPath, "utf8"), root);
  const hasBase = existsSync(basePath);
  const violations = [];
  const notMeasured = [];
  let executable = 0;
  let covered = 0;

  for (const change of changes) {
    if (!change.lines || change.lines.length === 0) continue;
    const record = head.get(change.file);
    if (!record) {
      notMeasured.push(change.file);
      continue;
    }
    for (const line of [...new Set(change.lines)].sort((a, b) => a - b)) {
      if (!record.has(line)) continue;
      executable++;
      if (record.get(line) > 0) {
        covered++;
      } else {
        violations.push({ file: change.file, line, message: `Changed line ${line} is not covered by tests` });
      }
    }
  }

  const changedPct = pct(covered, executable);
  const changedOk = covered * 100 >= limit * executable;
  const parts = [
    executable === 0
      ? "No changed executable lines"
      : `Changed-line coverage ${fmt(changedPct)} (${covered}/${executable}) against the limit of ${limit}%`,
  ];
  if (changedOk) violations.length = 0;

  let totalOk = true;
  if (hasBase) {
    const h = totals(head);
    const b = totals(parseLcov(readFileSync(basePath, "utf8"), root));
    if (totalRegressed(h, b)) {
      totalOk = false;
      violations.push({
        file: "lcov.info",
        message: `Total line coverage ${fmt(pct(h.hit, h.found))} (${h.hit}/${h.found}) is below the base branch's ${fmt(pct(b.hit, b.found))} (${b.hit}/${b.found})`,
      });
      parts.push("total coverage is below the base branch");
    }
  } else {
    parts.push("no base-branch coverage baseline was available, so only changed lines were checked");
  }
  if (notMeasured.length > 0) parts.push(`not measured (no lcov record): ${notMeasured.join(", ")}`);

  return {
    id: ID,
    title: TITLE,
    status: changedOk && totalOk ? "pass" : "fail",
    summary: parts.join("; ") + ".",
    violations,
  };
}
