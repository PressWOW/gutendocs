import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const repoRoot = new URL('..', import.meta.url);

function readRepoFile(relativePath) {
  return readFileSync(new URL(relativePath, repoRoot), 'utf8');
}

test('root LICENSE uses Business Source License 1.1', () => {
  const license = readRepoFile('LICENSE');
  assert.match(license, /Business Source License 1\.1/);
});

test('src/wp-bridge/LICENSE uses GNU General Public License', () => {
  const license = readRepoFile('src/wp-bridge/LICENSE');
  assert.match(license, /GNU GENERAL PUBLIC LICENSE/);
});

test('package.json matches the Wave 1 baseline metadata', () => {
  const pkg = JSON.parse(readRepoFile('package.json'));

  assert.equal(pkg.name, '@presswow/gutendocs');
  assert.equal(typeof pkg.version, 'string');
  assert.ok(pkg.version.length > 0);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.engines?.node, '>=24.0.0');
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE');
  assert.equal(pkg.bin?.gutendocs, 'src/cli/index.js');
  assert.ok(Array.isArray(pkg.files));
  for (const entry of ['src/', 'skills/', 'LICENSE', 'README.md']) {
    assert.ok(pkg.files.includes(entry), `files must include ${entry}`);
  }
  assert.equal(pkg.scripts?.test, 'node tests/runner/run-tests.js --full');
});
