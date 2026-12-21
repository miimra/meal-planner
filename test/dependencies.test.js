import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
const pkg = read('package.json');
const lock = read('package-lock.json');
const specs = { ...pkg.dependencies, ...pkg.devDependencies };

const parse = (version) => version.replace(/^[\^~]/, '').split('.').map(Number);
const atLeast = (a, b) => {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
};

test('package.json specifiers name the upgraded releases', () => {
  const minimums = {
    next: '16.5.0',
    react: '19.3.0',
    'react-dom': '19.3.0',
    pocketbase: '0.29.0',
    typescript: '7.0.0',
    '@types/node': '26.0.0',
  };
  for (const [name, minimum] of Object.entries(minimums)) {
    assert.ok(atLeast(parse(specs[name]), parse(minimum)), `${name} ${specs[name]} is below ${minimum}`);
  }
  assert.equal(parse(specs['@types/node'])[0], 26);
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
    const locked = parse(entry.version);
    const wanted = parse(spec);
    if (/^[\^~]/.test(spec)) {
      const sameMajor = locked[0] === wanted[0] && (wanted[0] !== 0 || locked[1] === wanted[1]);
      assert.ok(sameMajor && atLeast(locked, wanted), `${name} ${entry.version} does not satisfy ${spec}`);
    } else {
      assert.equal(entry.version, spec, `${name} lock differs from pinned ${spec}`);
    }
  }
});
