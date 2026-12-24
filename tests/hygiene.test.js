import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS_DIR = path.join(REPO_ROOT, 'tests');
const SELF_PATH = fileURLToPath(import.meta.url);

/**
 * Strip JS single-line and block comments while preserving string literals, template literals,
 * and line count so reported line numbers stay accurate.
 */
function stripJsComments(source) {
  let out = '';
  let i = 0;
  let state = 'code'; // 'code' | 'line' | 'block' | 'single' | 'double' | 'template'
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line';
        out += '  ';
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        state = 'block';
        out += '  ';
        i += 2;
        continue;
      }
      if (ch === "'") {
        state = 'single';
      } else if (ch === '"') {
        state = 'double';
      } else if (ch === '`') {
        state = 'template';
      }
      out += ch;
      i += 1;
      continue;
    }

    if (state === 'line') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
      } else {
        out += ' ';
      }
      i += 1;
      continue;
    }

    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code';
        out += '  ';
        i += 2;
        continue;
      }
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
      continue;
    }

    // String or template literal: copy verbatim, handling backslash escapes
    if (ch === '\\' && i + 1 < source.length) {
      out += ch + next;
      i += 2;
      continue;
    }
    if (
      (state === 'single' && ch === "'") ||
      (state === 'double' && ch === '"') ||
      (state === 'template' && ch === '`')
    ) {
      state = 'code';
    }
    out += ch;
    i += 1;
  }
  return out;
}

const FORBIDDEN_FS_WATCH_PATTERNS = [
  {
    label: 'named watch import from fs module',
    regex: /\bimport\s*(?:type\s+)?\{[^}]*\bwatch\b[^}]*\}\s*from\s*['"](?:node:)?fs(?:\/promises)?['"]/g,
  },
  {
    label: 'fs.watch / fsPromises.watch call',
    regex: /\b(?:fs|fsPromises|promises)\.watch\s*\(/g,
  },
  {
    label: 'require(fs).watch access',
    regex: /\brequire\s*\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)\.watch\b/g,
  },
];

function findForbiddenFsWatchUsages(source) {
  const codeOnly = stripJsComments(source);
  const hits = [];
  for (const { label, regex } of FORBIDDEN_FS_WATCH_PATTERNS) {
    regex.lastIndex = 0;
    let match;
    while ((match = regex.exec(codeOnly)) !== null) {
      const line = codeOnly.slice(0, match.index).split('\n').length;
      hits.push({ line, label, snippet: match[0].replace(/\s+/g, ' ').trim() });
    }
  }
  return hits;
}

function listTestJsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTestJsFiles(full));
    } else if (entry.isFile() && /\.(?:js|mjs|cjs)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files.sort();
}

test('findForbiddenFsWatchUsages detects fs.watch code and ignores comments', () => {
  assert.equal(findForbiddenFsWatchUsages('// no fs.watch inotify handle needed\nconst x = 1;\n').length, 0);
  assert.equal(findForbiddenFsWatchUsages('/* import { watch } from "node:fs"; */\n').length, 0);
  assert.equal(
    findForbiddenFsWatchUsages("import { watch as fsWatch } from 'node:fs';\n").length,
    1,
  );
  assert.equal(
    findForbiddenFsWatchUsages("import { watch } from 'fs/promises';\n").length,
    1,
  );
  assert.equal(findForbiddenFsWatchUsages('const w = fs.watch(dir);\n').length, 1);
  assert.equal(findForbiddenFsWatchUsages("const w = require('node:fs').watch(dir);\n").length, 1);
});

test('tests/ does not depend on shared OS inotify watchers via fs.watch', () => {
  const violations = [];
  for (const file of listTestJsFiles(TESTS_DIR)) {
    if (path.resolve(file) === path.resolve(SELF_PATH)) continue;
    const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
    const source = readFileSync(file, 'utf8');
    for (const hit of findForbiddenFsWatchUsages(source)) {
      violations.push(`${rel}:${hit.line} (${hit.label}: ${hit.snippet})`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Forbidden fs.watch usage found in tests/ (use deterministic hooks or bounded polling instead):\n${violations.join('\n')}`,
  );
});
