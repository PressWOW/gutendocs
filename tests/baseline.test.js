import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRootUrl = new URL('..', import.meta.url);
const REPO_ROOT = fileURLToPath(repoRootUrl);

function readRepoFile(relativePath) {
  return readFileSync(new URL(relativePath, repoRootUrl), 'utf8');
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

function cmpSemver(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function parseDeclaredFloor(field, range) {
  const match = typeof range === 'string' && /^>=(\d+)\.(\d+)\.(\d+)$/.exec(range.trim());
  assert.ok(match, `engines.${field} must use exact >=X.Y.Z format, got ${JSON.stringify(range)}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function parseComparatorLowerBound(rawComp) {
  const comp = rawComp.trim();
  if (!comp || /^[*xX](?:\.[*xX]){0,2}$/.test(comp) || /^<=?/.test(comp)) {
    return [0, 0, 0];
  }
  const match =
    /^(>=|>|\^|~|=)?v?(\d+)(?:\.(\d+|\*|x|X))?(?:\.(\d+|\*|x|X))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      comp,
    );
  assert.ok(match, `unparseable semver comparator "${comp}"`);
  const op = match[1] || '';
  const maj = Number(match[2]);
  const hasMin = match[3] !== undefined && match[3] !== '*' && match[3] !== 'x' && match[3] !== 'X';
  const hasPat = match[4] !== undefined && match[4] !== '*' && match[4] !== 'x' && match[4] !== 'X';
  const min = hasMin ? Number(match[3]) : 0;
  const pat = hasPat ? Number(match[4]) : 0;
  if (op === '>') {
    if (!hasMin) return [maj + 1, 0, 0];
    if (!hasPat) return [maj, min + 1, 0];
    return [maj, min, pat + 1];
  }
  return [maj, min, pat];
}

function parseRangeLowerBound(rangeStr) {
  const branches = String(rangeStr)
    .split('||')
    .map((branch) => branch.trim())
    .filter(Boolean);
  if (branches.length === 0) return [0, 0, 0];
  let minBranch = null;
  for (const branch of branches) {
    const leftSide = branch.split(/\s+-\s+/)[0].trim();
    const normalized = leftSide.replace(/([<>^~=]+)\s+/g, '$1');
    const comparators = normalized.split(/\s+/).filter(Boolean);
    let maxComp = [0, 0, 0];
    for (const comp of comparators) {
      const bound = parseComparatorLowerBound(comp);
      if (cmpSemver(bound, maxComp) > 0) maxComp = bound;
    }
    if (minBranch === null || cmpSemver(maxComp, minBranch) < 0) minBranch = maxComp;
  }
  return minBranch ?? [0, 0, 0];
}

test('root LICENSE uses Business Source License 1.1', () => {
  const license = readRepoFile('LICENSE');
  assert.match(license, /Business Source License 1\.1/);
});

test('src/wp-bridge/LICENSE uses GNU General Public License', () => {
  const license = readRepoFile('src/wp-bridge/LICENSE');
  assert.match(license, /GNU GENERAL PUBLIC LICENSE/);
});

test('package.json matches the distribution metadata contract', () => {
  const pkgRaw = readRepoFile('package.json');
  const pkg = JSON.parse(pkgRaw);

  assert.equal(pkg.name, '@presswow/gutendocs');
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  assert.equal(typeof pkg.description, 'string');
  assert.ok(pkg.description.trim().length > 0);
  assert.match(pkg.description, /source-available/i);
  assert.doesNotMatch(pkg.description, /open[- ]source/i);
  assert.equal(pkg.type, 'module');
  assert.deepEqual(pkg.engines, {
    node: '>=24.18.0',
    npm: '>=11.16.0',
  });
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE');
  assert.deepEqual(pkg.publishConfig, { access: 'public' });
  assert.deepEqual(pkg.repository, {
    type: 'git',
    url: 'git+https://github.com/PressWOW/gutendocs.git',
  });
  assert.equal(pkg.homepage, 'https://gutendocs.com');
  assert.deepEqual(pkg.bugs, {
    url: 'https://github.com/PressWOW/gutendocs/issues',
  });
  assert.deepEqual(pkg.author, {
    name: 'EVERYWOW AG (PressWOW)',
    url: 'https://www.everywow.ch',
  });
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length > 0);
  assert.ok(pkg.keywords.every((kw) => typeof kw === 'string' && kw.trim().length > 0));
  assert.doesNotMatch(pkgRaw, /gutendocs-internal/i);
  assert.equal(pkg.bin?.gutendocs, 'src/cli/index.js');
  assert.ok(Array.isArray(pkg.files));
  for (const entry of ['src/', 'skills/', 'LICENSE', 'README.md']) {
    assert.ok(pkg.files.includes(entry), `files must include ${entry}`);
  }
  for (const excluded of ['CHANGELOG.md', 'public-docs/', 'tests/']) {
    assert.ok(!pkg.files.includes(excluded), `files must not include ${excluded}`);
  }
  assert.equal(pkg.scripts?.test, 'node tests/runner/run-tests.js --full');
  assert.equal(pkg.scripts?.['test:fast'], 'node tests/runner/run-tests.js --fast');
  assert.equal(pkg.scripts?.['test:select'], 'node tests/runner/run-tests.js --select');
  assert.equal(pkg.devDependencies?.ajv, '8.18.0');
  assert.equal(Object.hasOwn(pkg.dependencies ?? {}, 'ajv'), false);
});

test('package-lock.json root matches package.json and engines cover all locked dependencies', () => {
  const pkg = JSON.parse(readRepoFile('package.json'));
  const lock = JSON.parse(readRepoFile('package-lock.json'));
  const rootEntry = lock.packages?.[''];
  assert.ok(rootEntry, 'package-lock.json must define packages[""]');
  assert.equal(lock.version, pkg.version);
  assert.equal(rootEntry.name, pkg.name);
  assert.equal(rootEntry.version, pkg.version);
  assert.equal(rootEntry.license, pkg.license);
  assert.deepEqual(rootEntry.bin, pkg.bin);
  assert.deepEqual(rootEntry.engines, pkg.engines);
  assert.equal(rootEntry.devDependencies?.ajv, '8.18.0');

  for (const field of ['node', 'npm']) {
    const declared = parseDeclaredFloor(field, pkg.engines[field]);
    let maxRequired = [0, 0, 0];
    let maxPkg = '';
    let maxRange = '';
    for (const [pkgPath, entry] of Object.entries(lock.packages || {})) {
      if (!pkgPath) continue;
      const range = entry?.engines?.[field];
      if (!range) continue;
      const bound = parseRangeLowerBound(range);
      if (cmpSemver(bound, maxRequired) > 0) {
        maxRequired = bound;
        maxPkg = pkgPath;
        maxRange = range;
      }
    }
    assert.ok(
      cmpSemver(declared, maxRequired) >= 0,
      `package.json engines.${field} (${pkg.engines[field]}) must be >= ${maxRequired.join('.')} required by ${maxPkg} (${maxRange})`,
    );
  }
});

test('package-lock.json covers initial platform targets for pagefind and sharp without install scripts', () => {
  const lock = JSON.parse(readRepoFile('package-lock.json'));
  const packages = lock.packages || {};

  assert.notEqual(packages['node_modules/pagefind']?.hasInstallScript, true, 'pagefind must not declare an install script');
  assert.notEqual(packages['node_modules/sharp']?.hasInstallScript, true, 'sharp must not declare an install script');

  const pagefindOptional = Object.entries(packages)
    .filter(([pkgPath, entry]) => pkgPath.startsWith('node_modules/@pagefind/') && entry?.optional === true)
    .map(([, entry]) => entry);
  const sharpOptional = Object.entries(packages)
    .filter(([pkgPath, entry]) => /^node_modules\/@img\/sharp-(?!libvips-)/.test(pkgPath) && entry?.optional === true)
    .map(([, entry]) => entry);

  const requiredTargets = [
    { os: 'darwin', cpu: 'x64' },
    { os: 'darwin', cpu: 'arm64' },
    { os: 'linux', cpu: 'x64', libc: 'glibc' },
    { os: 'linux', cpu: 'arm64', libc: 'glibc' },
    { os: 'win32', cpu: 'x64' },
    { os: 'win32', cpu: 'arm64' },
  ];

  for (const target of requiredTargets) {
    const hasPagefind = pagefindOptional.some(
      (entry) =>
        Array.isArray(entry.os) &&
        entry.os.includes(target.os) &&
        Array.isArray(entry.cpu) &&
        entry.cpu.includes(target.cpu),
    );
    assert.ok(hasPagefind, `package-lock.json missing optional @pagefind/* package for ${target.os}-${target.cpu}`);

    const hasSharp = sharpOptional.some(
      (entry) =>
        Array.isArray(entry.os) &&
        entry.os.includes(target.os) &&
        Array.isArray(entry.cpu) &&
        entry.cpu.includes(target.cpu) &&
        (!target.libc || (Array.isArray(entry.libc) && entry.libc.includes(target.libc))),
    );
    assert.ok(
      hasSharp,
      `package-lock.json missing optional @img/sharp-* package for ${target.os}-${target.cpu}${target.libc ? `-${target.libc}` : ''}`,
    );
  }
});

test('src/ preserves strict PHP/GPL and zero in-process @wp-playground boundaries', () => {
  const srcFiles = listFilesRecursive(path.join(REPO_ROOT, 'src'));
  const relFiles = srcFiles.map((f) => path.relative(REPO_ROOT, f).replace(/\\/g, '/'));

  const phpLeaks = relFiles.filter((f) => /\.php$/i.test(f) && !f.startsWith('src/wp-bridge/'));
  assert.deepEqual(phpLeaks, [], 'PHP files are allowed only inside src/wp-bridge/');

  const themePhp = relFiles.filter((f) => f.startsWith('src/theme/') && /\.php$/i.test(f));
  assert.deepEqual(themePhp, [], 'src/theme/ must remain zero-PHP');

  // Every PHP file inside src/wp-bridge/ must carry a GPL-2.0-or-later header
  const bridgePhpFiles = relFiles.filter((f) => f.startsWith('src/wp-bridge/') && /\.php$/i.test(f));
  assert.ok(bridgePhpFiles.includes('src/wp-bridge/baseline-capture.php'));
  assert.ok(bridgePhpFiles.includes('src/wp-bridge/health-probe.php'));
  assert.ok(bridgePhpFiles.includes('src/wp-bridge/includes/writer-preview.php'));
  for (const bridgePhp of bridgePhpFiles) {
    const contents = readRepoFile(bridgePhp);
    assert.match(contents, /GPL-2\.0-or-later/, `${bridgePhp} must declare GPL-2.0-or-later`);
  }

  // WordPress integration JS lives under src/wp-bridge/ (GPL-2.0-or-later directory) and never declares BSL 1.1
  assert.ok(relFiles.includes('src/wp-bridge/assets/writer-preview.js'));
  const bridgeJsFiles = relFiles.filter((f) => f.startsWith('src/wp-bridge/') && /\.(?:js|mjs|cjs)$/.test(f));
  for (const bridgeJs of bridgeJsFiles) {
    const contents = readRepoFile(bridgeJs);
    assert.doesNotMatch(contents, /BUSL-1\.1|BSL 1\.1/, `${bridgeJs} must stay inside the GPL-2.0-or-later bridge`);
  }

  // Zero JS imports may cross the src/wp-bridge/ license boundary in either direction
  const jsFiles = srcFiles.filter((f) => /\.(?:js|mjs|cjs|ts|mts|cts)$/.test(f));
  const staticOrDynamicImportRe =
    /(?:import(?:\s+[^;'"]*from)?\s*|require\s*\(\s*|createRequire\s*\([^)]*\)\s*\(\s*|import\s*\(\s*)['"]([^'"]+)['"]/g;
  const boundaryViolations = [];
  for (const file of jsFiles) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
    const inBridge = rel.startsWith('src/wp-bridge/');
    const codeOnly = stripJsCommentsPreserveStrings(readFileSync(file, 'utf8'));
    for (const match of codeOnly.matchAll(staticOrDynamicImportRe)) {
      const spec = match[1];
      if (!inBridge && /(?:^|\/)wp-bridge(?:\/|$)/.test(spec)) {
        boundaryViolations.push(`${rel} -> ${spec}`);
      } else if (inBridge && spec.startsWith('.')) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
        if (!resolved.startsWith('src/wp-bridge/')) {
          boundaryViolations.push(`${rel} -> ${spec}`);
        }
      }
    }
  }
  assert.deepEqual(boundaryViolations, [], 'JS imports must not cross the src/wp-bridge/ boundary');

  const importRe =
    /(?:^|[^a-zA-Z0-9_])(?:import(?:\s+[^;'"]*from)?\s*|require\s*\(\s*|createRequire\s*\([^)]*\)\s*\(\s*|import\s*\(\s*)['"][^'"]*@wp-playground\//;
  const violations = [];
  for (const file of jsFiles) {
    const codeOnly = stripJsCommentsPreserveStrings(readFileSync(file, 'utf8'));
    if (importRe.test(codeOnly)) {
      violations.push(path.relative(REPO_ROOT, file).replace(/\\/g, '/'));
    }
  }
  assert.deepEqual(violations, [], 'In-process @wp-playground/ imports are forbidden under src/');
});

test('GD-37 baseline runtime and tests avoid fs.watch / watchFile / named fs watch imports (host inotify limit)', () => {
  const watchTargets = [
    'src/playground/baseline.js',
    'tests/playground/baseline-unit.test.js',
    'tests/playground/wp-baseline-helpers.js',
    'tests/playground/wp-baseline-cold.e2e.test.js',
    'tests/playground/wp-baseline-concurrency.e2e.test.js',
    'tests/playground/wp-baseline-isolation.e2e.test.js',
    'tests/playground/wp-baseline-parity.e2e.test.js',
    'tests/playground/wp-baseline-recovery.e2e.test.js',
  ];
  for (const rel of watchTargets) {
    if (!existsSync(path.join(REPO_ROOT, rel))) continue;
    const codeOnly = stripJsCommentsPreserveStrings(readRepoFile(rel));
    const hasMemberWatch = /\b(?:fs|fsPromises|promises)\s*\.\s*(?:watch|watchFile)\s*\(/.test(codeOnly);
    const hasNamedWatchImport =
      /\bimport\s*\{[^}]*\b(?:watch|watchFile)\b[^}]*\}\s*from\s*['"](?:node:)?fs(?:\/promises)?['"]/.test(codeOnly);
    const hasDirectWatchCall = hasNamedWatchImport && /(?:^|[^\w$.])(?:watch|watchFile)\s*\(/.test(codeOnly);
    assert.equal(hasMemberWatch, false, `${rel} must not call fs.watch / fs.watchFile / fsPromises.watch`);
    assert.equal(hasNamedWatchImport || hasDirectWatchCall, false, `${rel} must not import watch / watchFile from node:fs`);
  }
});

test('GD-38 writer preview runtime avoids fs.watch, declares BSL 1.1, and keeps IPC at v1', () => {
  const previewJsFiles = [
    'src/playground/writer-preview.js',
    'src/playground/writer-preview-worker.js',
    'src/playground/writer-preview-inputs.js',
    'src/playground/writer-preview-http.js',
    'src/playground/writer-preview-client.js',
  ];
  const previewTestFiles = [
    'tests/playground/writer-preview-unit.test.js',
    'tests/playground/writer-preview-http.test.js',
    'tests/playground/writer-preview-parity-helpers.js',
    'tests/playground/writer-preview-parity-root.e2e.test.js',
    'tests/playground/writer-preview-parity-subpath.e2e.test.js',
    'tests/playground/writer-preview-parity-errors.e2e.test.js',
    'tests/playground/writer-preview-browser-helpers.js',
    'tests/playground/writer-preview-browser-handoff.test.js',
    'tests/playground/writer-preview-browser-network-draft.test.js',
    'tests/wp-bridge/writer-preview.test.js',
  ];
  for (const rel of previewJsFiles) {
    const raw = readRepoFile(rel);
    assert.match(raw, /BUSL-1\.1|BSL 1\.1/, `${rel} must declare BSL 1.1 license`);
    const codeOnly = stripJsCommentsPreserveStrings(raw);
    assert.doesNotMatch(
      codeOnly,
      /(?:import(?:\s+[^;'"]*from)?\s*|require\s*\(\s*|import\s*\(\s*)['"][^'"]*ipc\.js['"]/,
      `${rel} must not import ipc.js`,
    );
  }
  for (const rel of [...previewJsFiles, ...previewTestFiles]) {
    if (!existsSync(path.join(REPO_ROOT, rel))) continue;
    const codeOnly = stripJsCommentsPreserveStrings(readRepoFile(rel));
    const hasMemberWatch = /\b(?:fs|fsPromises|promises)\s*\.\s*(?:watch|watchFile)\s*\(/.test(codeOnly);
    const hasNamedWatchImport =
      /\bimport\s*\{[^}]*\b(?:watch|watchFile)\b[^}]*\}\s*from\s*['"](?:node:)?fs(?:\/promises)?['"]/.test(codeOnly);
    assert.equal(hasMemberWatch, false, `${rel} must not call fs.watch / fs.watchFile / fsPromises.watch`);
    assert.equal(hasNamedWatchImport, false, `${rel} must not import watch / watchFile from node:fs`);
  }

  const nodeIpc = readRepoFile('src/playground/ipc.js');
  const phpIpc = readRepoFile('src/wp-bridge/includes/ipc.php');
  assert.match(nodeIpc, /export const IPC_PROTOCOL_VERSION = 1;/);
  assert.match(phpIpc, /'version'\s*=>\s*1\b/);
  assert.doesNotMatch(nodeIpc, /writer[-_]?preview|preview[-_]?build/i);
  assert.doesNotMatch(phpIpc, /writer[-_]?preview|preview[-_]?build/i);
});

test('npm pack --dry-run enforces license split, entrypoints, GD-37 runtime files, and leak boundaries', () => {
  const raw = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(raw);
  const packEntry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  assert.ok(packEntry && Array.isArray(packEntry.files), 'npm pack --dry-run --json must list files');

  const byPath = new Map(packEntry.files.map((entry) => [entry.path, entry]));
  const paths = [...byPath.keys()];

  for (const required of [
    'package.json',
    'LICENSE',
    'src/wp-bridge/LICENSE',
    'README.md',
    'skills/gutendocs/SKILL.md',
    'src/cli/index.js',
    'src/cli/version.js',
    'src/playground/index.js',
    'src/playground/baseline.js',
    'src/playground/writer-preview.js',
    'src/playground/writer-preview-worker.js',
    'src/playground/writer-preview-inputs.js',
    'src/playground/writer-preview-http.js',
    'src/playground/writer-preview-client.js',
    'src/wp-bridge/gutendocs-bridge.php',
    'src/wp-bridge/includes/writer-preview.php',
    'src/wp-bridge/assets/writer-preview.js',
    'src/wp-bridge/baseline-capture.php',
    'src/wp-bridge/health-probe.php',
    'src/blocks/block.schema.json',
    'src/theme/theme.json',
  ]) {
    assert.ok(byPath.has(required), `tarball must include ${required}`);
    assert.ok(byPath.get(required).size > 0, `tarball entry ${required} must be non-empty`);
  }

  const unsafePaths = paths.filter(
    (p) => p.startsWith('/') || p.includes('\\') || p.split('/').includes('..') || p.startsWith('node_modules/'),
  );
  assert.deepEqual(unsafePaths, [], 'tarball must not contain absolute, traversal, backslash, or node_modules paths');

  const allowedExact = new Set(['package.json', 'LICENSE', 'README.md']);
  const unexpectedPaths = paths.filter(
    (p) => !allowedExact.has(p) && !p.startsWith('src/') && !p.startsWith('skills/'),
  );
  assert.deepEqual(unexpectedPaths, [], 'tarball must contain only allowlisted root files, src/, and skills/');

  const symlinksFound = [];
  function scanForSymlinks(absDir) {
    for (const entry of readdirSync(absDir)) {
      const full = path.join(absDir, entry);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        symlinksFound.push(path.relative(REPO_ROOT, full));
      } else if (stat.isDirectory()) {
        scanForSymlinks(full);
      }
    }
  }
  scanForSymlinks(path.join(REPO_ROOT, 'src'));
  scanForSymlinks(path.join(REPO_ROOT, 'skills'));
  assert.deepEqual(symlinksFound, [], 'src/ and skills/ must contain zero symbolic links');

  assert.match(readRepoFile('LICENSE'), /Business Source License 1\.1/);
  assert.match(readRepoFile('src/wp-bridge/LICENSE'), /GNU GENERAL PUBLIC LICENSE/);

  const cliEntry = byPath.get('src/cli/index.js');
  assert.ok((cliEntry.mode & 0o111) !== 0, `src/cli/index.js must be executable in tarball, got mode 0o${cliEntry.mode.toString(8)}`);
  const cliBytes = readFileSync(new URL('src/cli/index.js', repoRootUrl));
  assert.equal(cliBytes.includes(13), false, 'src/cli/index.js must not contain CR bytes');
  assert.ok(
    cliBytes.toString('utf8').startsWith('#!/usr/bin/env node\n'),
    'src/cli/index.js must start with LF #!/usr/bin/env node',
  );

  const phpLeaks = paths.filter((p) => /\.php$/i.test(p) && !p.startsWith('src/wp-bridge/'));
  assert.deepEqual(phpLeaks, [], 'no PHP files allowed outside src/wp-bridge/');

  const wpCoreLeaks = paths.filter((p) =>
    /(?:^|\/)(?:wp-includes|wp-admin)(?:\/|$)|(?:^|\/)\d+\.\d+(?:\.\d+)?\.zip$|wordpress-.*\.zip$/i.test(p),
  );
  assert.deepEqual(wpCoreLeaks, [], 'WordPress Core must never be bundled');

  const runtimeCacheLeaks = paths.filter((p) =>
    /(?:wp-baselines|gutendocs-preview-|\.locks|\.staging-|\.quarantine-|\.sqlite3?(?:-wal|-shm|-journal)?$|\.db$|^dist\/|credentials)/i.test(
      p,
    ),
  );
  assert.deepEqual(runtimeCacheLeaks, [], 'tarball must exclude baseline caches, locks, staging, SQLite DBs, dist, and credentials');

  const forbiddenPrefixes = [
    'internal-docs/',
    '.paseo/',
    'AGENTS.md',
    'CLAUDE.md',
    'paseo.json',
    '.githooks/',
    'bin/',
    '.gutendocs/',
    'tests/',
    'public-docs/',
    'CHANGELOG.md',
    '.gitattributes',
    'src/cli/public-revision.txt',
  ];
  const prefixLeaks = paths.filter((p) =>
    forbiddenPrefixes.some((prefix) => (prefix.endsWith('/') ? p.startsWith(prefix) : p === prefix)),
  );
  assert.deepEqual(prefixLeaks, [], 'forbidden internal, test, public-docs, or marker paths leaked into tarball');

  const secretLeaks = paths.filter((p) => {
    const base = path.posix.basename(p);
    return (
      base === '.env' ||
      (base.startsWith('.env.') && base !== '.env.example') ||
      base === '.npmrc' ||
      /\.(?:key|pem|p12|pfx)$/i.test(base) ||
      base === 'id_rsa' ||
      base === 'id_ed25519'
    );
  });
  assert.deepEqual(secretLeaks, [], 'sensitive files must never leak into tarball');
});
