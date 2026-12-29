// Import boundaries checked by the shared quality gate (quality/config.toml).
// Keep the list in AGENTS.md ("Import boundaries") in step with these rules.
// A *.test.* file name: the match is on the last path component only.
const TEST_FILE = "(^|/)[^/]*\\.test\\.[^/]*$";

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "app-not-to-server-side",
      comment: "app/ must not import from pb_hooks/, pb_migrations/, test/ or scripts/.",
      severity: "error",
      from: { path: "^app/" },
      to: { path: "^(pb_hooks|pb_migrations|test|scripts)/", couldNotResolve: false },
    },
    {
      name: "pocketbase-not-to-app",
      comment: "pb_hooks/ and pb_migrations/ must not import from app/.",
      severity: "error",
      from: { path: "^(pb_hooks|pb_migrations)/" },
      to: { path: "^app/", couldNotResolve: false },
    },
    {
      name: "non-test-not-to-test-file",
      comment: "Non-test modules must not import *.test.* files.",
      severity: "error",
      from: { pathNot: TEST_FILE },
      to: { path: TEST_FILE, couldNotResolve: false },
    },
  ],
};
