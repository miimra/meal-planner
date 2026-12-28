"use strict";

// The full CI is every run except a push to a Conveyor branch, which gets the quick checks until
// the run-ci label is added. The workflow tests are about the full CI's own jobs.
const FULL_CI = "github.event_name != 'pull_request' || github.event.label.name == 'run-ci' || (github.event.action != 'labeled' && !startsWith(github.head_ref, 'conveyor/'))";
const TYPES = "    types: [opened, synchronize, reopened, labeled]\n";

/** The workflow without the quick checks, the gate and the lines that say when the full CI runs. */
const fullCiPart = (workflow) => (workflow.split("\n  quick:\n")[0].trimEnd() + "\n").split(`    if: ${FULL_CI}\n`).join("").replace(TYPES, "");

module.exports = { FULL_CI, TYPES, fullCiPart };
