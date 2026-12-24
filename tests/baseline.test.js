import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = new URL('..', import.meta.url);
const REPO_ROOT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepoFile(relativePath) {
  return readFileSync(new URL(relativePath, repoRoot), 'utf8');
}

function listFilesRecursive(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listFilesRecursive(full, acc);
    else if (entry.isFile()) acc.push(full);
  }
  return acc;
}

/**
 * Strip JS comments while preserving single-quoted, double-quoted, and template literals
 * so URLs like "http://..." are never mistaken for line comments.
 */
function stripJsCommentsPreserveStrings(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\' && i + 1 < source.length) {
          out += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        out += source[i];
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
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

test('src/ preserves strict PHP/GPL and zero in-process @wp-playground boundaries', () => {
  const srcFiles = listFilesRecursive(path.join(REPO_ROOT_PATH, 'src'));
  const relFiles = srcFiles.map((f) => path.relative(REPO_ROOT_PATH, f).replace(/\\/g, '/'));

  const phpLeaks = relFiles.filter((f) => f.endsWith('.php') && !f.startsWith('src/wp-bridge/'));
  assert.deepEqual(phpLeaks, [], 'PHP files are allowed only inside src/wp-bridge/');

  const themePhp = relFiles.filter((f) => f.startsWith('src/theme/') && f.endsWith('.php'));
  assert.deepEqual(themePhp, [], 'src/theme/ must remain zero-PHP');

  // Every PHP file inside src/wp-bridge/ must carry a GPL-2.0-or-later header
  const bridgePhpFiles = relFiles.filter((f) => f.startsWith('src/wp-bridge/') && f.endsWith('.php'));
  assert.ok(bridgePhpFiles.includes('src/wp-bridge/baseline-capture.php'));
  assert.ok(bridgePhpFiles.includes('src/wp-bridge/health-probe.php'));
  for (const bridgePhp of bridgePhpFiles) {
    const contents = readRepoFile(bridgePhp);
    assert.match(contents, /GPL-2\.0-or-later/, `${bridgePhp} must declare GPL-2.0-or-later`);
  }

  const importRe =
    /(?:^|[^a-zA-Z0-9_])(?:import(?:\s+[^;'"]*from)?\s*|require\s*\(\s*|createRequire\s*\([^)]*\)\s*\(\s*|import\s*\(\s*)['"][^'"]*@wp-playground\//;
  const jsFiles = srcFiles.filter((f) => /\.(?:js|mjs|cjs|ts|mts|cts)$/.test(f));
  const violations = [];
  for (const file of jsFiles) {
    const codeOnly = stripJsCommentsPreserveStrings(readFileSync(file, 'utf8'));
    if (importRe.test(codeOnly)) {
      violations.push(path.relative(REPO_ROOT_PATH, file).replace(/\\/g, '/'));
    }
  }
  assert.deepEqual(violations, [], 'In-process @wp-playground/ imports are forbidden under src/');
});

test('GD-37 baseline runtime and tests avoid fs.watch / watchFile / named fs watch imports (host inotify limit)', () => {
  const watchTargets = [
    'src/playground/baseline.js',
    'tests/playground/baseline-unit.test.js',
    'tests/playground/wp-baseline.e2e.test.js',
  ];
  for (const rel of watchTargets) {
    if (!existsSync(path.join(REPO_ROOT_PATH, rel))) continue;
    const codeOnly = stripJsCommentsPreserveStrings(readRepoFile(rel));
    const hasMemberWatch = /\b(?:fs|fsPromises|promises)\s*\.\s*(?:watch|watchFile)\s*\(/.test(codeOnly);
    const hasNamedWatchImport =
      /\bimport\s*\{[^}]*\b(?:watch|watchFile)\b[^}]*\}\s*from\s*['"](?:node:)?fs(?:\/promises)?['"]/.test(codeOnly);
    const hasDirectWatchCall = hasNamedWatchImport && /(?:^|[^\w$.])(?:watch|watchFile)\s*\(/.test(codeOnly);
    assert.equal(hasMemberWatch, false, `${rel} must not call fs.watch / fs.watchFile / fsPromises.watch`);
    assert.equal(hasNamedWatchImport || hasDirectWatchCall, false, `${rel} must not import watch / watchFile from node:fs`);
  }
});

test('npm pack --dry-run includes GD-37 runtime/bridge/theme files and excludes caches, archives, SQLite, secrets, internal-docs, and WordPress core', () => {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: REPO_ROOT_PATH,
    encoding: 'utf8',
  });
  const packed = JSON.parse(out);
  const pkgEntry = Array.isArray(packed) ? packed[0] : Object.values(packed)[0];
  const files = pkgEntry.files.map((f) => f.path);

  for (const required of [
    'LICENSE',
    'src/wp-bridge/LICENSE',
    'src/wp-bridge/gutendocs-bridge.php',
    'src/playground/index.js',
    'src/playground/baseline.js',
    'src/wp-bridge/baseline-capture.php',
    'src/wp-bridge/health-probe.php',
    'src/theme/theme.json',
  ]) {
    assert.ok(files.includes(required), `Published tarball must include ${required}`);
  }

  assert.deepEqual(
    files.filter((f) => f.endsWith('.php') && !f.startsWith('src/wp-bridge/')),
    [],
    'No PHP files outside src/wp-bridge/',
  );
  assert.deepEqual(
    files.filter((f) =>
      /(?:wp-baselines|\.locks|\.staging-|\.quarantine-|\.sqlite3?(?:-wal|-shm|-journal)?$|\.db$|internal-docs\/|\.paseo\/|^dist\/|(?:^|\/)\.env(?:\.|$)|credentials|\.(?:pem|key)$|id_rsa|id_ed25519|wp-includes|wp-admin|(?:^|\/)\d+\.\d+(?:\.\d+)?\.zip$|wordpress-.*\.zip)/i.test(
        f,
      ),
    ),
    [],
    'Tarball must exclude caches, locks, staging, archives, SQLite DBs, secrets, internal-docs, .paseo, dist, and WordPress core',
  );
});
