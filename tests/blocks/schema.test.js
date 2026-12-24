import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import { discoverBlocks } from '../../src/blocks/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCHEMA_PATH = path.join(REPO_ROOT, 'src', 'blocks', 'block.schema.json');
const BUNDLED_BLOCKS_DIR = path.join(REPO_ROOT, 'src', 'blocks');
const UPSTREAM_WP_SCHEMA_URL = 'https://schemas.wp.org/trunk/block.json';

function loadGutendocsSchema() {
  return JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
}

function createValidator() {
  const ajv = new Ajv({ allErrors: true });
  return ajv.compile(loadGutendocsSchema());
}

/**
 * Unescape a JSON Pointer segment (RFC 6901).
 */
function unescapePointerSegment(seg) {
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

/**
 * Find the 1-based line and column for a JSON Pointer inside raw formatted JSON text.
 * Uses a lightweight structural JSON scanner so IDE-style diagnostics point at the exact
 * offending property or array element rather than always reporting line 1.
 */
function locateJsonPointer(jsonText, instancePath = '', extraProperty = null) {
  const segments = instancePath
    ? instancePath
        .split('/')
        .slice(1)
        .map(unescapePointerSegment)
    : [];
  if (extraProperty !== null && extraProperty !== undefined) {
    segments.push(String(extraProperty));
  }

  let i = 0;
  const len = jsonText.length;

  const lineColAt = (offset) => {
    const clamped = Math.max(0, Math.min(offset, len));
    let line = 1;
    let lastNl = -1;
    let idx = -1;
    while ((idx = jsonText.indexOf('\n', idx + 1)) !== -1 && idx < clamped) {
      line += 1;
      lastNl = idx;
    }
    return { line, column: clamped - lastNl };
  };

  const skipWs = () => {
    while (i < len && (jsonText[i] === ' ' || jsonText[i] === '\t' || jsonText[i] === '\r' || jsonText[i] === '\n')) {
      i += 1;
    }
  };

  const parseStringToken = () => {
    const start = i;
    i += 1; // opening quote
    let raw = '';
    while (i < len) {
      const ch = jsonText[i];
      if (ch === '\\' && i + 1 < len) {
        raw += ch + jsonText[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return { start, end: i, value: JSON.parse(`"${raw}"`) };
      }
      raw += ch;
      i += 1;
    }
    return { start, end: len, value: '' };
  };

  const skipValue = () => {
    skipWs();
    if (i >= len) return;
    const ch = jsonText[i];
    if (ch === '"') {
      parseStringToken();
      return;
    }
    if (ch === '{') {
      i += 1;
      skipWs();
      if (jsonText[i] === '}') {
        i += 1;
        return;
      }
      while (i < len) {
        skipWs();
        if (jsonText[i] === '"') parseStringToken();
        skipWs();
        if (jsonText[i] === ':') i += 1;
        skipValue();
        skipWs();
        if (jsonText[i] === ',') {
          i += 1;
          continue;
        }
        if (jsonText[i] === '}') {
          i += 1;
          return;
        }
        break;
      }
      return;
    }
    if (ch === '[') {
      i += 1;
      skipWs();
      if (jsonText[i] === ']') {
        i += 1;
        return;
      }
      while (i < len) {
        skipValue();
        skipWs();
        if (jsonText[i] === ',') {
          i += 1;
          continue;
        }
        if (jsonText[i] === ']') {
          i += 1;
          return;
        }
        break;
      }
      return;
    }
    while (i < len && !',}] \t\r\n'.includes(jsonText[i])) {
      i += 1;
    }
  };

  const walkTo = (depth) => {
    skipWs();
    if (depth >= segments.length) {
      return i;
    }
    const seg = segments[depth];
    if (jsonText[i] === '{') {
      const objStart = i;
      i += 1;
      skipWs();
      if (jsonText[i] === '}') return objStart;
      while (i < len) {
        skipWs();
        if (jsonText[i] !== '"') break;
        const keyTok = parseStringToken();
        skipWs();
        if (jsonText[i] === ':') i += 1;
        skipWs();
        if (keyTok.value === seg) {
          if (depth === segments.length - 1) return keyTok.start;
          return walkTo(depth + 1);
        }
        skipValue();
        skipWs();
        if (jsonText[i] === ',') {
          i += 1;
          continue;
        }
        break;
      }
      return objStart;
    }
    if (jsonText[i] === '[') {
      const arrStart = i;
      const targetIndex = Number.parseInt(seg, 10);
      if (!Number.isInteger(targetIndex) || targetIndex < 0) return arrStart;
      i += 1;
      let idx = 0;
      skipWs();
      if (jsonText[i] === ']') return arrStart;
      while (i < len) {
        skipWs();
        if (idx === targetIndex) {
          return walkTo(depth + 1);
        }
        skipValue();
        skipWs();
        idx += 1;
        if (jsonText[i] === ',') {
          i += 1;
          continue;
        }
        break;
      }
      return arrStart;
    }
    return i;
  };

  try {
    const offset = walkTo(0);
    return lineColAt(offset);
  } catch {
    return { line: 1, column: 1 };
  }
}

/**
 * Produce IDE-style diagnostics from Ajv errors plus source-mapped JSON line/column positions.
 * Note: Dev-1 has no desktop vscode-json-language-server binary installed; these diagnostics
 * come directly from Ajv (8.18.0) against src/blocks/block.schema.json with RFC 6901 locations.
 */
function collectIdeDiagnostics(validate, jsonText) {
  const data = JSON.parse(jsonText);
  const ok = validate(data);
  if (ok || !Array.isArray(validate.errors)) {
    return [];
  }
  return validate.errors.map((err) => {
    const extraProp =
      err.keyword === 'additionalProperties' ? err.params?.additionalProperty ?? null : null;
    const pointer = extraProp
      ? `${err.instancePath}/${extraProp.replace(/~/g, '~0').replace(/\//g, '~1')}`
      : err.instancePath || '/';
    const { line, column } = locateJsonPointer(jsonText, err.instancePath || '', extraProp);
    return {
      line,
      column,
      pointer,
      keyword: err.keyword,
      message: err.message ?? 'Schema validation failed',
    };
  });
}

function getBundledBlockDirs() {
  return readdirSync(BUNDLED_BLOCKS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

const GD42_INSTALL_OPTION_LEGACY = {
  $schema: 'https://schemas.wp.org/trunk/block.json',
  apiVersion: 3,
  name: 'gutendocs/install-option',
  version: '1.0.0',
  title: 'Install Option',
  category: 'design',
  icon: 'download',
  description: 'Display an operating-system install option with progressive OS suggestion and copyable command.',
  attributes: {
    slug: { type: 'string', enum: ['macos', 'linux', 'windows'] },
    title: { type: 'string' },
  },
  supports: { html: false, customClassName: false },
  editorScript: 'file:./editor.js',
  style: 'file:./style.css',
  viewScript: 'file:./view.js',
};

const GD42_INSTALL_OPTION_INLINE = {
  apiVersion: 3,
  name: 'gutendocs/install-option',
  version: '1.0.0',
  title: 'Install Option',
  category: 'design',
  icon: 'download',
  description: 'Display an operating-system install option with progressive OS suggestion and copyable command.',
  attributes: {
    slug: { type: 'string', enum: ['macos', 'linux', 'windows'] },
    title: { type: 'string' },
  },
  supports: { html: false, customClassName: false },
  gutendocs: {
    version: 1,
    directive: 'install-option',
    required: ['slug', 'title'],
    render: {
      tag: 'section',
      className: 'gd-install-option',
      text: { tag: 'h3', attribute: 'title' },
      data: { os: 'slug' },
    },
  },
};

test('src/blocks/block.schema.json compiles cleanly as Draft-07 with Ajv', () => {
  const schema = loadGutendocsSchema();
  assert.equal(schema.$schema, 'http://json-schema.org/draft-07/schema#');
  assert.equal(schema.additionalProperties, false);
  const validate = createValidator();
  assert.equal(typeof validate, 'function');
});

test('block.schema.json accepts valid authored manifests including minimal global-install (zero $schema), full one-file, overrides, opt-outs, bundled blocks, and GD-42 install-option', () => {
  const validate = createValidator();

  const validCases = [
    [
      'minimal global-install one-file mapped block (zero $schema, zero asset fields)',
      {
        apiVersion: 3,
        name: 'demo/hint',
        title: 'Hint',
        category: 'text',
        gutendocs: { version: 1, directive: 'hint', render: {} },
      },
    ],
    [
      'minimal markup-only block (zero $schema, zero asset fields, no gutendocs)',
      {
        apiVersion: 3,
        name: 'demo/badge',
        title: 'Badge',
        category: 'text',
      },
    ],
    [
      'full one-file block with relative schema ref, WP metadata, inline variations, and complete gutendocs mapping',
      {
        $schema: '../../node_modules/@presswow/gutendocs/src/blocks/block.schema.json',
        apiVersion: 3,
        name: 'demo/panel',
        title: 'Panel',
        category: 'design',
        parent: ['core/group'],
        ancestor: ['core/post-content'],
        allowedBlocks: ['core/paragraph', 'core/list'],
        icon: 'info-outline',
        description: 'A full featured custom panel block.',
        keywords: ['panel', 'callout'],
        version: '1.2.3',
        textdomain: 'demo-panel',
        attributes: {
          title: { type: 'string', default: '' },
          tone: { type: 'string', enum: ['info', 'warn'] },
          count: { type: 'integer', default: 0 },
          ratio: { type: 'number' },
          expanded: { type: 'boolean', default: false },
          meta: { type: 'object' },
          items: { type: 'array' },
          nothing: { type: 'null' },
          enumOnly: { enum: ['alpha', 'beta'] },
        },
        providesContext: { 'demo/tone': 'tone' },
        usesContext: ['postId'],
        supports: {
          html: false,
          customClassName: false,
          interactivity: { interactive: true, clientNavigation: true },
        },
        selectors: { root: '.wp-block-demo-panel' },
        styles: [{ name: 'default', label: 'Default', isDefault: true }],
        example: { attributes: { title: 'Example' } },
        blockHooks: { 'core/post-content': 'after' },
        variations: [
          {
            name: 'warn-panel',
            title: 'Warning Panel',
            attributes: { tone: 'warn' },
          },
        ],
        gutendocs: {
          version: 1,
          directive: 'panel',
          aliases: ['info-panel'],
          aliasAttribute: 'tone',
          required: ['title'],
          render: {
            tag: 'aside',
            className: 'demo-panel is-boxed',
            text: { tag: 'strong', attribute: 'title' },
            data: { level: 'tone' },
          },
        },
      },
    ],
    [
      'explicit custom nested scalar asset paths',
      {
        apiVersion: 3,
        name: 'demo/nested',
        title: 'Nested',
        category: 'design',
        editorScript: 'file:./js/edit.js',
        style: 'file:./css/nested.css',
        viewScript: 'file:./js/front.js',
      },
    ],
    [
      'explicit ordered multi-asset arrays',
      {
        apiVersion: 3,
        name: 'demo/multi',
        title: 'Multi',
        category: 'design',
        editorScript: ['file:./js/helpers.js', 'file:./js/edit.js'],
        style: ['file:./css/base.css', 'file:./css/theme.css'],
        viewScript: ['file:./js/lib.js', 'file:./js/view.js'],
      },
    ],
    [
      'explicit [] opt-outs for optional style and viewScript',
      {
        apiVersion: 3,
        name: 'demo/optout',
        title: 'Opt Out',
        category: 'text',
        style: [],
        viewScript: [],
        gutendocs: { version: 1, directive: 'optout', render: {} },
      },
    ],
    [
      'existing two-file block.json with standard WordPress $schema URI',
      {
        $schema: 'https://schemas.wp.org/trunk/block.json',
        apiVersion: 3,
        name: 'demo/legacy',
        title: 'Legacy',
        category: 'text',
        editorScript: 'file:./editor.js',
      },
    ],
    ['GD-42 install-option legacy two-file manifest', GD42_INSTALL_OPTION_LEGACY],
    ['GD-42 install-option migrated one-file manifest', GD42_INSTALL_OPTION_INLINE],
  ];

  for (const [label, manifest] of validCases) {
    const raw = JSON.stringify(manifest, null, 2);
    const diags = collectIdeDiagnostics(validate, raw);
    assert.deepEqual(diags, [], `${label}: expected zero schema diagnostics, got ${JSON.stringify(diags)}`);
  }

  // All 8 bundled src/blocks/*/block.json manifests must pass.
  const bundledDirs = getBundledBlockDirs();
  assert.equal(bundledDirs.length, 8);
  for (const slug of bundledDirs) {
    const raw = readFileSync(path.join(BUNDLED_BLOCKS_DIR, slug, 'block.json'), 'utf8');
    const diags = collectIdeDiagnostics(validate, raw);
    assert.deepEqual(diags, [], `src/blocks/${slug}/block.json failed schema: ${JSON.stringify(diags)}`);
  }
});

test('block.schema.json rejects invalid manifests and emits source-mapped IDE-style diagnostics', (t) => {
  const validate = createValidator();
  const base = {
    apiVersion: 3,
    name: 'demo/bad',
    title: 'Bad',
    category: 'text',
  };

  const invalidCases = [
    ['unknown top-level key foo', { ...base, foo: true }, '/foo'],
    ['typo gutendoc', { ...base, gutendoc: { version: 1, directive: 'bad' } }, '/gutendoc'],
    ['typo editorScripts', { ...base, editorScripts: 'file:./editor.js' }, '/editorScripts'],
    ['flattened root directive', { ...base, directive: 'bad' }, '/directive'],
    ['flattened root aliases', { ...base, aliases: ['alt'] }, '/aliases'],
    ['flattened root aliasAttribute', { ...base, aliasAttribute: 'tone' }, '/aliasAttribute'],
    ['flattened root required', { ...base, required: ['title'] }, '/required'],
    ['overloaded root render PHP string', { ...base, render: 'file:./render.php' }, '/render'],
    ['overloaded root render object', { ...base, render: { tag: 'aside' } }, '/render'],
    ['unsupported script', { ...base, script: 'file:./script.js' }, '/script'],
    ['unsupported editorStyle', { ...base, editorStyle: 'file:./editor.css' }, '/editorStyle'],
    ['unsupported viewStyle', { ...base, viewStyle: 'file:./view.css' }, '/viewStyle'],
    ['unsupported viewScriptModule', { ...base, viewScriptModule: 'file:./view.js' }, '/viewScriptModule'],
    ['non-array variations string', { ...base, variations: 'file:./variations.php' }, '/variations'],
    ['non-array variations null', { ...base, variations: null }, '/variations'],
    ['missing apiVersion', { name: 'demo/bad', title: 'Bad', category: 'text' }, '/'],
    ['wrong apiVersion 2', { ...base, apiVersion: 2 }, '/apiVersion'],
    ['missing name', { apiVersion: 3, title: 'Bad', category: 'text' }, '/'],
    ['invalid name uppercase', { ...base, name: 'Demo/Bad' }, '/name'],
    ['missing title', { apiVersion: 3, name: 'demo/bad', category: 'text' }, '/'],
    ['missing category', { apiVersion: 3, name: 'demo/bad', title: 'Bad' }, '/'],
    ['empty editorScript array', { ...base, editorScript: [] }, '/editorScript'],
    ['bare handle editorScript', { ...base, editorScript: 'my-handle' }, '/editorScript'],
    ['remote URL viewScript', { ...base, viewScript: 'https://example.com/view.js' }, '/viewScript'],
    ['wrong extension .css in editorScript', { ...base, editorScript: 'file:./editor.css' }, '/editorScript'],
    ['wrong extension .js in style', { ...base, style: 'file:./style.js' }, '/style'],
    ['wrong extension .mjs in viewScript', { ...base, viewScript: 'file:./view.mjs' }, '/viewScript'],
    ['wrong extension .php in editorScript', { ...base, editorScript: 'file:./editor.php' }, '/editorScript'],
    ['hidden dot directory segment', { ...base, editorScript: 'file:./.assets/editor.js' }, '/editorScript'],
    ['hidden dot filename segment', { ...base, style: 'file:./.style.css' }, '/style'],
    ['traversal segment parent', { ...base, style: 'file:./../style.css' }, '/style'],
    ['traversal segment nested', { ...base, editorScript: 'file:./js/../editor.js' }, '/editorScript'],
    ['noncanonical dot segment', { ...base, style: 'file:././style.css' }, '/style'],
    ['backslash path separator', { ...base, editorScript: 'file:./js\\editor.js' }, '/editorScript'],
    ['query string in asset path', { ...base, viewScript: 'file:./view.js?v=1' }, '/viewScript'],
    ['fragment in asset path', { ...base, viewScript: 'file:./view.js#top' }, '/viewScript'],
    ['duplicate asset array items', { ...base, style: ['file:./a.css', 'file:./a.css'] }, '/style'],
    ['invalid attribute type rich-text', { ...base, attributes: { body: { type: 'rich-text' } } }, '/attributes/body'],
    ['invalid attribute type array', { ...base, attributes: { body: { type: ['string', 'null'] } } }, '/attributes/body'],
    ['empty attribute schema', { ...base, attributes: { body: {} } }, '/attributes/body'],
    ['empty attribute enum', { ...base, attributes: { kind: { enum: [] } } }, '/attributes/kind'],
    ['gutendocs null', { ...base, gutendocs: null }, '/gutendocs'],
    ['gutendocs array', { ...base, gutendocs: [] }, '/gutendocs'],
    ['gutendocs empty object', { ...base, gutendocs: {} }, '/gutendocs'],
    ['gutendocs version 2', { ...base, gutendocs: { version: 2, directive: 'bad' } }, '/gutendocs/version'],
    ['gutendocs missing directive', { ...base, gutendocs: { version: 1 } }, '/gutendocs'],
    ['gutendocs invalid directive slug', { ...base, gutendocs: { version: 1, directive: 'Bad Slug' } }, '/gutendocs/directive'],
    ['gutendocs invalid alias slug', { ...base, gutendocs: { version: 1, directive: 'bad', aliases: ['UPPER'] } }, '/gutendocs/aliases/0'],
    ['gutendocs unknown key', { ...base, gutendocs: { version: 1, directive: 'bad', wrapper: '<aside>' } }, '/gutendocs/wrapper'],
    ['gutendocs explicit null render', { ...base, gutendocs: { version: 1, directive: 'bad', render: null } }, '/gutendocs/render'],
    ['gutendocs explicit null aliases', { ...base, gutendocs: { version: 1, directive: 'bad', aliases: null } }, '/gutendocs/aliases'],
    ['gutendocs disallowed render.tag', { ...base, gutendocs: { version: 1, directive: 'bad', render: { tag: 'script' } } }, '/gutendocs/render/tag'],
    ['gutendocs unknown render key', { ...base, gutendocs: { version: 1, directive: 'bad', render: { html: '<div/>' } } }, '/gutendocs/render/html'],
    ['gutendocs invalid render.className', { ...base, gutendocs: { version: 1, directive: 'bad', render: { className: '1bad' } } }, '/gutendocs/render/className'],
    ['gutendocs missing render.text.tag', { ...base, gutendocs: { version: 1, directive: 'bad', render: { text: { attribute: 't' } } } }, '/gutendocs/render/text'],
    ['gutendocs missing render.text.attribute', { ...base, gutendocs: { version: 1, directive: 'bad', render: { text: { tag: 'strong' } } } }, '/gutendocs/render/text'],
    ['gutendocs unknown render.text key', { ...base, gutendocs: { version: 1, directive: 'bad', render: { text: { tag: 'strong', attribute: 't', className: 'x' } } } }, '/gutendocs/render/text/className'],
    ['gutendocs disallowed render.text.tag', { ...base, gutendocs: { version: 1, directive: 'bad', render: { text: { tag: 'h1', attribute: 't' } } } }, '/gutendocs/render/text/tag'],
    ['gutendocs invalid render.data suffix', { ...base, gutendocs: { version: 1, directive: 'bad', render: { data: { Upper: 't' } } } }, '/gutendocs/render/data'],
    ['gutendocs reserved render.data suffix gd-foo', { ...base, gutendocs: { version: 1, directive: 'bad', render: { data: { 'gd-foo': 't' } } } }, '/gutendocs/render/data'],
  ];

  const recordedSample = [];
  const sampleLabels = new Set([
    'unknown top-level key foo',
    'flattened root directive',
    'overloaded root render PHP string',
    'empty editorScript array',
    'hidden dot directory segment',
    'gutendocs disallowed render.tag',
  ]);

  for (const [label, manifest, expectedPointerPrefix] of invalidCases) {
    const raw = JSON.stringify(manifest, null, 2);
    const diags = collectIdeDiagnostics(validate, raw);
    assert.ok(diags.length > 0, `${label}: expected schema failure`);
    const matchesPointer =
      expectedPointerPrefix === '/'
        ? (d) => d.pointer === '/'
        : (d) => d.pointer === expectedPointerPrefix || d.pointer.startsWith(`${expectedPointerPrefix}/`);
    assert.ok(
      diags.some(matchesPointer),
      `${label}: expected pointer matching ${expectedPointerPrefix}, got ${JSON.stringify(diags)}`,
    );
    assert.ok(
      diags.every((d) => Number.isInteger(d.line) && d.line >= 1 && Number.isInteger(d.column) && d.column >= 1),
      `${label}: expected valid 1-based line/column in ${JSON.stringify(diags)}`,
    );
    if (sampleLabels.has(label)) {
      const primary = diags[0];
      assert.ok(primary.line > 1, `${label}: expected non-root line number, got ${JSON.stringify(primary)}`);
      recordedSample.push({ label, ...primary });
    }
  }

  // Recorded IDE-style diagnostics summary on representative invalid manifests.
  assert.equal(recordedSample.length, sampleLabels.size);
  t.diagnostic?.(`Recorded IDE-style diagnostics (Ajv 8.18.0): ${JSON.stringify(recordedSample)}`);
});

test('block.schema.json and discoverBlocks() agree on shared attribute-schema and asset-path syntax vectors', (t) => {
  const validate = createValidator();
  const root = mkdtempSync(path.join(os.tmpdir(), 'gd-schema-parity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const writeFiles = (dir) => {
    mkdirSync(path.join(dir, 'js'), { recursive: true });
    mkdirSync(path.join(dir, 'css'), { recursive: true });
    writeFileSync(path.join(dir, 'editor.js'), '// editor\n');
    writeFileSync(path.join(dir, 'style.css'), '/* style */\n');
    writeFileSync(path.join(dir, 'view.js'), '// view\n');
    writeFileSync(path.join(dir, 'js', 'edit.js'), '// nested editor\n');
    writeFileSync(path.join(dir, 'css', 'a.css'), '/* nested css */\n');
  };

  const vectors = [
    { label: 'valid single string attr', patch: { attributes: { title: { type: 'string', default: '' } } }, expectValid: true },
    { label: 'valid enum-only attr', patch: { attributes: { mode: { enum: ['a', 'b'] } } }, expectValid: true },
    { label: 'valid nested script', patch: { editorScript: 'file:./js/edit.js' }, expectValid: true },
    { label: 'valid style opt-out', patch: { style: [] }, expectValid: true },
    {
      label: 'invalid attr type rich-text',
      patch: { attributes: { body: { type: 'rich-text' } } },
      expectValid: false,
      expectedErrorRe: /invalid attribute schema for body/,
    },
    {
      label: 'invalid attr type array',
      patch: { attributes: { body: { type: ['string', 'null'] } } },
      expectValid: false,
      expectedErrorRe: /invalid attribute schema for body/,
    },
    {
      label: 'invalid empty attr schema',
      patch: { attributes: { body: {} } },
      expectValid: false,
      expectedErrorRe: /invalid attribute schema for body/,
    },
    {
      label: 'invalid empty editorScript',
      patch: { editorScript: [] },
      expectValid: false,
      expectedErrorRe: /editorScript.*empty array is not allowed/i,
    },
    {
      label: 'invalid dot dir path',
      patch: { editorScript: 'file:./.assets/editor.js' },
      expectValid: false,
      expectedErrorRe: /editorScript.*hidden dot-prefixed segment "\.assets"/,
    },
    {
      label: 'invalid noncanonical path',
      patch: { style: 'file:././style.css' },
      expectValid: false,
      expectedErrorRe: /style.*disallowed traversal or noncanonical segment "\."/,
    },
    {
      label: 'invalid wrong ext',
      patch: { style: 'file:./editor.js' },
      expectValid: false,
      expectedErrorRe: /style.*must end with "\.css"/,
    },
    {
      label: 'invalid traversal path',
      patch: { viewScript: 'file:./../view.js' },
      expectValid: false,
      expectedErrorRe: /viewScript.*disallowed traversal or noncanonical segment "\.\."/,
    },
    {
      label: 'invalid query path',
      patch: { viewScript: 'file:./view.js?v=1' },
      expectValid: false,
      expectedErrorRe: /viewScript.*must not contain queries, fragments, percent-escapes, or colons/,
    },
    {
      label: 'invalid root render',
      patch: { render: 'file:./render.php' },
      expectValid: false,
      expectedErrorRe: /unsupported resource render/,
    },
    {
      label: 'invalid flattened directive',
      patch: { directive: 'parity' },
      expectValid: false,
      expectedErrorRe: /invalid "directive".*misplaced mapping key at root/,
    },
  ];

  vectors.forEach((vec, idx) => {
    const blocksDir = path.join(root, `case-${idx}`);
    const blockDir = path.join(blocksDir, 'parity');
    writeFiles(blockDir);
    const manifest = {
      apiVersion: 3,
      name: 'demo/parity',
      title: 'Parity',
      category: 'text',
      ...vec.patch,
    };
    writeFileSync(path.join(blockDir, 'block.json'), JSON.stringify(manifest, null, 2));

    const schemaOk = Boolean(validate(manifest));
    let runtimeOk = true;
    let runtimeErr = null;
    try {
      discoverBlocks({ blocks: blocksDir });
    } catch (err) {
      runtimeOk = false;
      runtimeErr = err;
    }

    assert.equal(schemaOk, vec.expectValid, `${vec.label}: schema expected ${vec.expectValid}, got ${schemaOk}`);
    assert.equal(runtimeOk, vec.expectValid, `${vec.label}: runtime expected ${vec.expectValid}, got ${runtimeOk}${runtimeErr ? ` (${runtimeErr.message})` : ''}`);
    if (vec.expectValid) {
      assert.equal(runtimeErr, null, `${vec.label}: unexpected runtime error: ${runtimeErr?.message}`);
    } else {
      assert.ok(runtimeErr instanceof Error, `${vec.label}: expected Error instance`);
      assert.doesNotMatch(
        runtimeErr.message,
        /ENOENT|missing asset/i,
        `${vec.label}: failed due to missing file instead of validation rule: ${runtimeErr.message}`,
      );
      assert.match(
        runtimeErr.message,
        vec.expectedErrorRe,
        `${vec.label}: expected error matching ${vec.expectedErrorRe}, got ${runtimeErr.message}`,
      );
    }
  });
});

test(
  'live upstream WordPress block.json schema validates all staged manifests and rejects un-staged gutendocs key',
  {
    skip:
      process.env.GUTENDOCS_VERIFY_UPSTREAM_WP_SCHEMA !== '1'
        ? 'Set GUTENDOCS_VERIFY_UPSTREAM_WP_SCHEMA=1 to verify against live schemas.wp.org/trunk/block.json'
        : false,
  },
  async (t) => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'gd-wp-upstream-schema-'));
    t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

    const res = await fetch(UPSTREAM_WP_SCHEMA_URL);
    assert.equal(res.ok, true, `Failed to download ${UPSTREAM_WP_SCHEMA_URL}: HTTP ${res.status}`);
    const rawUpstream = await res.text();
    const upstreamSha256 = createHash('sha256').update(rawUpstream).digest('hex');
    const upstreamFile = path.join(tmpDir, 'block.json');
    writeFileSync(upstreamFile, rawUpstream, 'utf8');
    const upstreamSchema = JSON.parse(readFileSync(upstreamFile, 'utf8'));

    // Upstream WP trunk uses union types under innerContent and annotation keys in definitions["//"].
    const ajv = new Ajv({ strict: false, allErrors: true });
    const validateWp = ajv.compile(upstreamSchema);

    const { stageLightweightBlocks } = await import('../../src/blocks/index.js');
    const fixtureRoot = path.join(tmpDir, 'fixture-blocks');
    const stageRoot = path.join(tmpDir, 'staged-blocks');

    const makeBlock = (slug, manifest, files = {}) => {
      const dir = path.join(fixtureRoot, slug);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'block.json'), JSON.stringify(manifest, null, 2));
      for (const [rel, content] of Object.entries(files)) {
        const abs = path.join(dir, rel);
        mkdirSync(path.dirname(abs), { recursive: true });
        writeFileSync(abs, content);
      }
    };

    makeBlock(
      'minimal-one-file',
      {
        apiVersion: 3,
        name: 'demo/minimal',
        title: 'Minimal',
        category: 'text',
        gutendocs: { version: 1, directive: 'minimal', render: {} },
      },
      { 'editor.js': '// ed\n' },
    );
    makeBlock(
      'full-one-file',
      {
        $schema: '../../node_modules/@presswow/gutendocs/src/blocks/block.schema.json',
        apiVersion: 3,
        name: 'demo/full',
        title: 'Full',
        category: 'design',
        attributes: { title: { type: 'string', default: '' } },
        supports: { interactivity: { clientNavigation: true } },
        blockHooks: { 'core/post-content': 'after' },
        gutendocs: { version: 1, directive: 'full', render: { tag: 'aside', text: { tag: 'strong', attribute: 'title' } } },
      },
      { 'editor.js': '// ed\n', 'style.css': '.wp-block-demo-full{}\n', 'view.js': '// view\n' },
    );
    makeBlock(
      'override-optout',
      {
        apiVersion: 3,
        name: 'demo/optout',
        title: 'Optout',
        category: 'design',
        editorScript: ['file:./js/a.js', 'file:./js/b.js'],
        style: [],
        viewScript: [],
      },
      { 'js/a.js': '// a\n', 'js/b.js': '// b\n', 'style.css': '/* ignored */\n', 'view.js': '// ignored\n' },
    );
    makeBlock(
      'install-option',
      GD42_INSTALL_OPTION_INLINE,
      { 'editor.js': '// ed\n', 'style.css': '.gd-install-option{}\n', 'view.js': '// view\n' },
    );

    const registry = discoverBlocks({ blocks: fixtureRoot });
    const stageEntries = Array.from(registry.blocks.values()).map((plugin) => ({
      slug: path.basename(plugin.directory),
      name: plugin.name,
      dirPath: plugin.directory,
      metadata: plugin.metadata,
    }));
    stageLightweightBlocks(stageEntries, stageRoot);

    const stagedSlugs = readdirSync(stageRoot).sort();
    assert.equal(stagedSlugs.length, 12, `expected 12 staged blocks (8 bundled + 4 fixtures), got ${JSON.stringify(stagedSlugs)}`);
    for (const slug of stagedSlugs) {
      const stagedRaw = readFileSync(path.join(stageRoot, slug, 'block.json'), 'utf8');
      const staged = JSON.parse(stagedRaw);
      assert.equal(Object.hasOwn(staged, 'gutendocs'), false, `${slug}: staged block.json must strip gutendocs`);
      assert.equal(Object.hasOwn(staged, '$schema'), false, `${slug}: staged block.json must strip $schema`);
      const ok = validateWp(staged);
      assert.equal(ok, true, `${slug}: staged block.json failed upstream WP schema: ${JSON.stringify(validateWp.errors)}`);
    }

    // Un-staged one-file manifest with gutendocs must FAIL upstream WP schema.
    const unstaged = {
      apiVersion: 3,
      name: 'demo/minimal',
      title: 'Minimal',
      category: 'text',
      gutendocs: { version: 1, directive: 'minimal', render: {} },
    };
    assert.equal(validateWp(unstaged), false);
    assert.ok(validateWp.errors?.some((e) => e.keyword === 'additionalProperties' && e.params?.additionalProperty === 'gutendocs'));

    // editorScript: [] passes upstream WP schema while failing Gutendocs schema and discoverBlocks().
    const emptyEditor = {
      apiVersion: 3,
      name: 'demo/empty-ed',
      title: 'Empty Editor',
      category: 'text',
      editorScript: [],
    };
    assert.equal(validateWp(emptyEditor), true, 'upstream WP schema permits editorScript: []');
    const validateGd = createValidator();
    assert.equal(validateGd(emptyEditor), false, 'Gutendocs schema must reject editorScript: []');
    const emptyEditorRoot = path.join(tmpDir, 'empty-editor-blocks');
    const emptyEditorDir = path.join(emptyEditorRoot, 'empty-ed');
    mkdirSync(emptyEditorDir, { recursive: true });
    writeFileSync(path.join(emptyEditorDir, 'block.json'), JSON.stringify(emptyEditor, null, 2));
    writeFileSync(path.join(emptyEditorDir, 'editor.js'), '// ed\n');
    assert.throws(
      () => discoverBlocks({ blocks: emptyEditorRoot }),
      /editorScript.*empty array is not allowed/i,
      'discoverBlocks() must reject editorScript: []',
    );

    t.diagnostic?.(`Upstream WP schema SHA-256: ${upstreamSha256} (staged count: ${stagedSlugs.length})`);
  },
);
