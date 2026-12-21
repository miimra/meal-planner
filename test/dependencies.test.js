import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
const pkg = read('package.json');
const lock = read('package-lock.json');
const specs = { ...pkg.dependencies, ...pkg.devDependencies };

const SPEC = /^([\^~]?)(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-.+)?$/;

function parseSpec(name, spec) {
  const m = SPEC.exec(spec);
  assert.ok(m, `${name} specifier ${spec} is not exact, ^ or ~`);
  return { op: m[1], min: m.slice(2).map(Number) };
}

function parseVersion(name, version) {
  const m = VERSION.exec(version);
  assert.ok(m, `${name} locked version ${version} is not semver`);
  return { parts: m.slice(1, 4).map(Number), prerelease: Boolean(m[4]) };
}

const compare = (a, b) => {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};

// npm semver semantics for the specifiers this repository uses: a prerelease never
// satisfies a range whose bounds carry no prerelease tag.
function satisfies(version, { op, min }) {
  if (version.prerelease) return false;
  const v = version.parts;
  if (compare(v, min) < 0) return false;
  if (op === '') return compare(v, min) === 0;
  if (op === '~') return v[0] === min[0] && v[1] === min[1];
  if (min[0] > 0) return v[0] === min[0];
  if (min[1] > 0) return v[0] === 0 && v[1] === min[1];
  return v[0] === 0 && v[1] === 0 && v[2] === min[2];
}

test('package.json specifiers name the upgraded releases', () => {
  const minimums = {
    next: [16, 5, 0],
    react: [19, 3, 0],
    'react-dom': [19, 3, 0],
    pocketbase: [0, 29, 0],
    typescript: [7, 0, 0],
    '@types/node': [26, 0, 0],
  };
  for (const [name, minimum] of Object.entries(minimums)) {
    assert.ok(compare(parseSpec(name, specs[name]).min, minimum) >= 0, `${name} ${specs[name]} is below ${minimum.join('.')}`);
  }
  assert.equal(parseSpec('@types/node', specs['@types/node']).min[0], 26);
});

test('every specifier starts at the locked major and minor, so no stale range is accepted', () => {
  for (const [name, spec] of Object.entries(specs)) {
    const entry = lock.packages[`node_modules/${name}`];
    assert.ok(entry, `${name} missing from the lock`);
    const { min } = parseSpec(name, spec);
    const { parts } = parseVersion(name, entry.version);
    assert.deepEqual(min.slice(0, 2), parts.slice(0, 2), `${name} ${spec} does not start at locked ${entry.version}`);
  }
});

test('package-lock.json root mirrors package.json', () => {
  const root = lock.packages[''];
  assert.deepEqual(root.dependencies, pkg.dependencies);
  assert.deepEqual(root.devDependencies, pkg.devDependencies);
  assert.equal(lock.lockfileVersion, 3);
});

test('locked versions satisfy every direct specifier', () => {
  for (const [name, spec] of Object.entries(specs)) {
    const entry = lock.packages[`node_modules/${name}`];
    assert.ok(entry, `${name} missing from the lock`);
    assert.ok(satisfies(parseVersion(name, entry.version), parseSpec(name, spec)), `${name} ${entry.version} does not satisfy ${spec}`);
  }
});

test('malformed numeric components are rejected like npm does', () => {
  assert.throws(() => parseVersion('x', '04.3.5'));
  assert.throws(() => parseVersion('x', '4.03.5'));
  assert.throws(() => parseSpec('x', '^4.3.05'));
});

test('satisfaction rejects prereleases, tilde overshoot and exact mismatches', () => {
  const check = (version, spec) => satisfies(parseVersion('x', version), parseSpec('x', spec));
  assert.equal(check('4.4.0-rc.1', '^4.3.5'), false);
  assert.equal(check('4.3.5', '^4.3.5'), true);
  assert.equal(check('4.9.0', '^4.3.5'), true);
  assert.equal(check('5.0.0', '^4.3.5'), false);
  assert.equal(check('4.4.0', '~4.3.5'), false);
  assert.equal(check('4.3.9', '~4.3.5'), true);
  assert.equal(check('0.30.0', '^0.29.0'), false);
  assert.equal(check('0.29.2', '^0.29.0'), true);
  assert.equal(check('16.5.4', '16.5.3'), false);
  assert.equal(check('16.5.3', '16.5.3'), true);
});
