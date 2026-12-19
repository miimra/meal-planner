// Architecture check: dependency-cruiser enforces the import boundaries in
// .dependency-cruiser.cjs over the whole tree under context.root. Imports a static
// resolver cannot follow (PocketBase's require(`${__hooks}/...`)) are not seen.
import { existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cruise } from "dependency-cruiser";

const ID = "architecture";
const TITLE = "Import boundaries";
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// node_modules at any depth, plus generated or local-only directories at the repository root.
const EXCLUDE = "(^|/)node_modules/|^(\\.next|\\.git|coverage|out|build|backups|pb_data|\\.vercel|quality-baseline)/";

export async function run(context) {
  const root = context.root;
  if (!root || !existsSync(root) || !statSync(root).isDirectory()) {
    throw new Error(`Cannot scan "${root}": not a directory`);
  }
  const ruleSet = createRequire(import.meta.url)(path.join(REPO, ".dependency-cruiser.cjs"));
  const tsconfig = path.join(root, "tsconfig.json");
  const options = {
    baseDir: root,
    ruleSet,
    validate: true,
    exclude: { path: EXCLUDE },
    doNotFollow: { path: "(^|/)node_modules/" },
    tsPreCompilationDeps: true,
    ...(existsSync(tsconfig) ? { tsConfig: { fileName: tsconfig } } : {}),
  };
  // Runtime imports resolve a package's `main`; type-only imports resolve its declaration
  // entry point first, as TypeScript does. Each edge is judged by the matching resolution.
  const runtime = (await cruise(["."], options, { mainFields: ["main"] })).output;
  const typed = (await cruise(["."], options, { mainFields: ["types", "typings", "main"] })).output;
  const isTypeOnly = (v) => (v.dependencyTypes || []).includes("type-only");
  const output = runtime;
  const found = [
    ...runtime.summary.violations.filter((v) => !isTypeOnly(v)),
    ...typed.summary.violations.filter(isTypeOnly),
  ];
  const violations = found.map((v) => ({
    file: v.from,
    message: `${v.from} imports ${v.to}, breaking rule ${v.rule.name}`,
  }));
  const failed = violations.length > 0;
  return {
    id: ID,
    title: TITLE,
    status: failed ? "fail" : "pass",
    summary: failed
      ? `${violations.length} import boundary violation(s) across ${output.summary.totalCruised} modules`
      : `No import boundary violations across ${output.summary.totalCruised} modules`,
    violations,
  };
}
