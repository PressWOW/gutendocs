import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument as parseYamlDocument, stringify as stringifyYaml, visit } from 'yaml';
import { ConfigError, getReservedOutputPaths, resolveMetadataAsset } from '../config/index.js';
import {
  buildRegistryTrie, createDiagnostic, createMetadataRegistry, dedupeDiagnostics,
  DEFAULT_METADATA_REGISTRY, deleteNestedLeaf, exportBootstrapMetadataSchema, fail,
  getNestedLeaf, hasOwn, isPlainObject, normalizeAliasRoute, normalizeSlug,
  normalizeStem, parseFrontmatterDateToMysqlGmt, REMOVED_FRONTMATTER_KEYS, selectOverrides,
  setNestedLeaf, sortDiagnostics, UNSAFE_PROPERTY_NAMES, validateFrontmatterDate,
  validateLocalImagePathSyntax, validateSeoText,
} from './registry.js';

export {
  createMetadataRegistry, DEFAULT_METADATA_REGISTRY, exportBootstrapMetadataSchema,
  fail, normalizeAliasRoute, normalizeSlug, normalizeStem, parseFrontmatterDateToMysqlGmt,
  selectOverrides, validateFrontmatterDate,
};

export const RESERVED_FRONTMATTER_KEYS = Object.freeze(
  new Set([...[...DEFAULT_METADATA_REGISTRY.keys()].map((p) => p.split('.')[0]), ...REMOVED_FRONTMATTER_KEYS]),
);

const cloneLeaf = (v) => (Array.isArray(v) ? [...v] : v);

function normalizeCustomValue(val) {
  if (typeof val === 'bigint') {
    const num = Number(val);
    return Number.isSafeInteger(num) ? num : val.toString();
  }
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (Array.isArray(val)) return val.map((item) => (item === undefined ? null : normalizeCustomValue(item)));
  if (isPlainObject(val)) {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined || UNSAFE_PROPERTY_NAMES.has(k)) continue;
      Object.defineProperty(out, k, {
        value: normalizeCustomValue(v),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return val;
}

export function sanitizeCustomMeta(input, registry = DEFAULT_METADATA_REGISTRY) {
  const trie = buildRegistryTrie(registry);
  const out = {};
  if (!isPlainObject(input)) return out;
  for (const [k, v] of Object.entries(input)) {
    if (
      typeof k !== 'string' ||
      k.length === 0 ||
      v === undefined ||
      RESERVED_FRONTMATTER_KEYS.has(k) ||
      trie.children.has(k) ||
      UNSAFE_PROPERTY_NAMES.has(k)
    ) {
      continue;
    }
    Object.defineProperty(out, k, {
      value: normalizeCustomValue(v),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function lookupLocation(map, key, fallbackLine = 2) {
  if (!map) return { line: fallbackLine, column: 1 };
  const read = (k) => {
    if (!hasOwn(map, k)) return null;
    const v = map[k];
    if (typeof v === 'number') return { line: v, column: 1 };
    if (v && typeof v.line === 'number') return { line: v.line, column: v.column ?? 1 };
    return null;
  };
  let found = read(key);
  if (found) return found;
  if (key.includes('[')) {
    found = read(key.replace(/\[\d+\]$/, ''));
    if (found) return found;
  }
  let cursor = key;
  while (cursor.includes('.')) {
    cursor = cursor.slice(0, cursor.lastIndexOf('.'));
    found = read(cursor);
    if (found) return found;
  }
  return { line: fallbackLine, column: 1 };
}

export function metadataLocation(doc, field) {
  const target = doc?.parsedDocument ?? doc;
  const locations = target?.locations ?? target?.header?.locations;
  if (locations) {
    const loc = lookupLocation(locations, field, 0);
    if (loc.line > 0) return loc;
  }
  const lines = target?.lines ?? target?.header?.lines;
  if (lines) {
    const loc = lookupLocation(lines, field, 0);
    if (loc.line > 0) return loc;
  }
  return { line: 1, column: 1 };
}

function removedFrontmatterDiagnostic(key, filePath, loc) {
  return createDiagnostic({
    code: 'metadata-invalid',
    file: filePath,
    line: loc.line,
    column: loc.column,
    key,
    target: key,
    message: `The "${key}" frontmatter field has been removed; organize files into folders to define page hierarchy.`,
    fix: `Remove "${key}" from frontmatter and place the file inside its parent folder.`,
  });
}

function validateRegisteredFields(input, filePath, locations, registry) {
  const diagnostics = [];
  const validAuthored = {};
  const result = {};
  const trie = buildRegistryTrie(registry);

  const pushErr = (loc, key, message, extra = {}) =>
    diagnostics.push(
      createDiagnostic({
        code: 'metadata-invalid',
        file: filePath,
        line: loc.line,
        column: loc.column,
        key,
        message,
        ...extra,
      }),
    );

  function checkContainers(node, obj, prefix) {
    if (!isPlainObject(obj)) return;
    for (const [seg, child] of node.children) {
      if (child.kind !== 'container' || !hasOwn(obj, seg) || obj[seg] === undefined) continue;
      const fullPath = prefix ? `${prefix}.${seg}` : seg;
      if (!isPlainObject(obj[seg])) {
        pushErr(lookupLocation(locations, fullPath), fullPath, `Expected a YAML mapping for ${fullPath}`, {
          fix: `Define ${fullPath} as a mapping of subfields or omit it.`,
        });
      } else {
        checkContainers(child, obj[seg], fullPath);
      }
    }
  }
  checkContainers(trie, input, '');

  for (const removedKey of REMOVED_FRONTMATTER_KEYS) {
    if (hasOwn(input, removedKey)) {
      diagnostics.push(removedFrontmatterDiagnostic(removedKey, filePath, lookupLocation(locations, removedKey)));
    }
  }

  for (const field of registry.values()) {
    const fieldPath = field.path;
    const { found, value } = getNestedLeaf(input, fieldPath);
    const loc = lookupLocation(locations, fieldPath);

    if (!found || value === undefined) {
      if (field.required) {
        pushErr(loc, fieldPath, fieldPath === 'title' ? 'Provide a nonblank string title' : `Missing required field ${fieldPath}`, {
          fix: `Add a valid "${fieldPath}" value in frontmatter.`,
        });
      } else if (fieldPath === 'order') result.order = 0;
      else if (fieldPath === 'status') result.status = 'publish';
      continue;
    }

    if (fieldPath === 'title') {
      if (typeof value !== 'string' || !value.trim()) {
        pushErr(loc, 'title', 'Provide a nonblank string title', { fix: 'Set "title" to a nonblank string in frontmatter.' });
      } else {
        result.title = value;
        validAuthored.title = value;
      }
      continue;
    }

    if (fieldPath === 'order') {
      if (!Number.isSafeInteger(value)) {
        pushErr(loc, 'order', 'Use a signed safe integer for order', { fix: 'Set "order" to a whole integer such as 0 or 10.' });
        result.order = 0;
      } else {
        result.order = value;
        validAuthored.order = value;
      }
      continue;
    }

    if (fieldPath === 'status') {
      if (!field.enum.includes(value)) {
        pushErr(loc, 'status', `Use one of ${field.enum.join(', ')} for status`, {
          target: typeof value === 'string' ? value : String(value),
          fix: `Set "status" to one of: ${field.enum.join(', ')}.`,
        });
        result.status = 'publish';
      } else {
        result.status = value;
        validAuthored.status = value;
      }
      continue;
    }

    if (fieldPath === 'featuredImage' || fieldPath === 'seo.image') {
      const check = validateLocalImagePathSyntax(value, fieldPath);
      if (!check.ok) {
        pushErr(loc, fieldPath, check.message, {
          code: check.code,
          target: typeof value === 'string' ? value : String(value),
          fix: check.fix,
        });
      } else {
        setNestedLeaf(result, fieldPath, check.value);
        setNestedLeaf(validAuthored, fieldPath, check.value);
      }
      continue;
    }

    if (fieldPath === 'navTitle' || fieldPath === 'seo.title' || fieldPath === 'seo.description') {
      const isDescription = fieldPath === 'seo.description';
      const check = validateSeoText(value, fieldPath, {
        disallowHtml: fieldPath !== 'seo.title',
        allowEmpty: isDescription,
      });
      if (!check.ok) {
        const fix =
          !isDescription && typeof value === 'string' && value.trim().length === 0
            ? `Provide a nonblank string for ${fieldPath}, or omit ${fieldPath} to use ${fieldPath === 'navTitle' ? 'title' : 'titlePattern'}.`
            : check.fix;
        pushErr(loc, fieldPath, check.message, { fix });
      } else {
        setNestedLeaf(result, fieldPath, check.value);
        setNestedLeaf(validAuthored, fieldPath, check.value);
      }
      continue;
    }

    if (fieldPath === 'aliases') {
      if (!Array.isArray(value)) {
        pushErr(loc, 'aliases', 'Invalid aliases: expected a list of site-root-relative routes.', {
          fix: 'Define aliases as a YAML list such as ["/old-path/"].',
        });
        continue;
      }
      const normalizedList = [];
      const seen = new Set();
      let allValid = true;
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i];
        const itemKey = `aliases[${i}]`;
        const itemLoc = lookupLocation(locations, itemKey, loc.line);
        try {
          const norm = normalizeAliasRoute(item);
          if (seen.has(norm)) {
            allValid = false;
            pushErr(itemLoc, itemKey, `Duplicate alias route "${norm}".`, {
              target: typeof item === 'string' ? item : String(item),
              fix: `Remove duplicate alias "${item}".`,
            });
          } else {
            seen.add(norm);
            normalizedList.push(norm);
          }
        } catch (err) {
          allValid = false;
          pushErr(itemLoc, itemKey, err.message, {
            target: typeof item === 'string' ? item : String(item),
            fix: err.fix ?? 'Use a valid site-root-relative route such as "/guides/setup/".',
          });
        }
      }
      if (allValid) {
        result.aliases = normalizedList;
        validAuthored.aliases = [...normalizedList];
      }
      continue;
    }

    // Generic descriptor validation (covers seo.noindex, feed, and custom fields)
    if (value === null && !field.nullable) {
      pushErr(loc, fieldPath, `Invalid ${fieldPath}: null is not allowed.`, { fix: `Provide a valid ${field.type} value for ${fieldPath} or omit it.` });
      continue;
    }
    if (value !== null) {
      if (
        (field.type === 'string' && typeof value !== 'string') ||
        (field.type === 'integer' && !Number.isSafeInteger(value)) ||
        (field.type === 'boolean' && typeof value !== 'boolean') ||
        (field.type === 'string[]' && (!Array.isArray(value) || value.some((v) => typeof v !== 'string')))
      ) {
        pushErr(loc, fieldPath, `Invalid ${fieldPath}: expected a ${field.type === 'boolean' ? 'boolean (true or false)' : field.type}.`, {
          target: typeof value === 'string' ? value : String(value),
          fix: field.type === 'boolean' ? `Set ${fieldPath} to true or false, or omit it to inherit.` : null,
        });
        continue;
      }
      if (field.enum && !field.enum.includes(value)) {
        pushErr(loc, fieldPath, `Invalid ${fieldPath}: expected one of ${field.enum.join(', ')}.`);
        continue;
      }
      if (typeof field.validate === 'function') {
        try {
          const checked = field.validate(value, { path: filePath, line: loc.line, column: loc.column });
          const finalVal = checked === undefined ? value : checked;
          setNestedLeaf(result, fieldPath, cloneLeaf(finalVal));
          setNestedLeaf(validAuthored, fieldPath, cloneLeaf(finalVal));
        } catch (err) {
          pushErr(loc, fieldPath, err.message);
        }
        continue;
      }
    }
    setNestedLeaf(result, fieldPath, cloneLeaf(value));
    setNestedLeaf(validAuthored, fieldPath, cloneLeaf(value));
  }

  return { metadata: result, authored: validAuthored, diagnostics: sortDiagnostics(diagnostics) };
}

export function validateMetadata(input, filePath = '<document>', lines = {}, registry = DEFAULT_METADATA_REGISTRY) {
  if (!isPlainObject(input)) fail(filePath, 2, 'Expected a metadata object');
  const { metadata, diagnostics } = validateRegisteredFields(input, filePath, lines, registry);
  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    fail(first.file, first.line, first.message, {
      column: first.column, code: first.code, key: first.key, target: first.target, fix: first.fix, diagnostics,
    });
  }
  return metadata;
}

function collectYamlCommentTokens(yamlDoc) {
  const counts = new Map();
  const record = (raw) => {
    if (typeof raw !== 'string') return;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
    }
  };
  record(yamlDoc.commentBefore);
  record(yamlDoc.comment);
  visit(yamlDoc, (_, node) => {
    if (!node || typeof node !== 'object') return;
    record(node.commentBefore);
    record(node.comment);
  });
  return counts;
}

function collectOpaqueSnapshot(yamlDoc, trie) {
  const snapshot = {};
  if (!isMap(yamlDoc.contents)) return snapshot;
  function walkMap(mapNode, trieNode, prefix) {
    for (const { key, value } of mapNode.items) {
      if (!isScalar(key) || typeof key.value !== 'string') continue;
      const seg = key.value;
      const fullPath = prefix ? `${prefix}.${seg}` : seg;
      const child = trieNode.children.get(seg);
      if (!child) snapshot[fullPath] = value && typeof value.toJS === 'function' ? value.toJS(yamlDoc) : value?.value;
      else if (child.kind === 'container' && isMap(value)) walkMap(value, child, fullPath);
    }
  }
  walkMap(yamlDoc.contents, trie, '');
  return snapshot;
}

function pushAstComments(raw, out) {
  if (typeof raw !== 'string') return;
  for (const line of raw.split(/\r?\n/)) if (line.trim() !== '') out.push('#' + line);
}

function collectAstCommentsFromNode(node, out, includeBefore = true) {
  if (!node || typeof node !== 'object') return;
  if (includeBefore) pushAstComments(node.commentBefore, out);
  if (isMap(node)) for (const pair of node.items) collectAstCommentsFromPair(pair, out, true);
  else if (isSeq(node)) for (const item of node.items) collectAstCommentsFromNode(item, out, true);
  pushAstComments(node.comment, out);
}

function collectAstCommentsFromPair(pair, out, includeKeyBefore = false) {
  if (!pair || typeof pair !== 'object') return;
  if (includeKeyBefore) pushAstComments(pair.key?.commentBefore, out);
  pushAstComments(pair.key?.comment, out);
  collectAstCommentsFromNode(pair.value, out, true);
}

function captureFlowMapDescriptor(source, start, mapNode, prefix) {
  const mapStart = start + mapNode.range[0];
  const mapEnd = start + mapNode.range[1];
  const items = mapNode.items.map((pair) => {
    const seg = isScalar(pair.key) && typeof pair.key.value === 'string' ? pair.key.value : null;
    const astComments = [];
    collectAstCommentsFromPair(pair, astComments, true);
    return {
      seg,
      fullPath: seg !== null ? (prefix ? `${prefix}.${seg}` : seg) : null,
      start: start + pair.key.range[0],
      keyEnd: start + pair.key.range[1],
      end: start + (pair.value?.range?.[1] ?? pair.key.range[1]),
      astComments,
    };
  });
  const mapComments = [];
  pushAstComments(mapNode.comment, mapComments);
  return {
    start: mapStart,
    end: mapEnd,
    items,
    mapComments,
    padInside: mapEnd - mapStart >= 2 && source[mapStart + 1] === ' ',
  };
}

function findLineStart(source, offset) {
  return source.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
}

function findLineEnd(source, offset) {
  const newlineIndex = source.indexOf('\n', offset);
  return newlineIndex < 0 ? source.length : newlineIndex + 1;
}
function lineIndentAt(source, offset) {
  const s = findLineStart(source, offset);
  let i = s;
  while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i += 1;
  return source.slice(s, i);
}

function fatalHeader(diagnostics, { end = 0, insert = 0, registry, hasFrontmatter = true }) {
  return {
    hasFrontmatter,
    metadata: {},
    authored: {},
    customMeta: {},
    customFields: {},
    lines: {},
    locations: {},
    fields: {},
    containers: {},
    diagnostics,
    start: 0,
    closeStart: 0,
    end,
    insert,
    flow: false,
    rootFlow: null,
    fatal: true,
    registry,
  };
}

export function frontmatter(source, filePath, { registry = DEFAULT_METADATA_REGISTRY, collectDiagnostics = false, isPublic = true } = {}) {
  const opening = /^\uFEFF?---\r?\n/.exec(source);
  if (!opening) {
    return {
      hasFrontmatter: false,
      start: 0,
      closeStart: 0,
      end: 0,
      insert: 0,
      flow: false,
      rootFlow: null,
      fatal: false,
      fields: {},
      containers: {},
      customMeta: {},
      customFields: {},
      lines: {},
      locations: {},
      metadata: { order: 0, status: 'publish' },
      authored: {},
      diagnostics: [],
      registry,
      _comments: new Map(),
      _opaque: {},
    };
  }

  const start = opening[0].length;
  const close = /^---(?:\r?\n|$)/gm;
  close.lastIndex = start;
  const match = close.exec(source);
  if (!match) {
    const diag = createDiagnostic({
      code: 'metadata-invalid', file: filePath, line: 1, column: 1,
      message: 'Close YAML frontmatter with ---',
      fix: 'Add a closing --- line after the YAML frontmatter.',
    });
    if (!collectDiagnostics) fail(filePath, 1, diag.message, { column: 1, diagnostics: [diag] });
    return fatalHeader([diag], { end: 0, insert: 0, registry, hasFrontmatter: true });
  }

  const yamlSource = source.slice(start, match.index);
  const counter = new LineCounter();
  const yamlDoc = parseYamlDocument(yamlSource, { lineCounter: counter, intAsBigInt: true });
  const locOf = (offset) => {
    const pos = counter.linePos(Math.max(0, offset ?? 0));
    return { line: pos.line + 1, column: pos.col };
  };

  const syntaxDiagnostics = [...yamlDoc.errors, ...yamlDoc.warnings].map((err) => {
    const loc = locOf(err.pos?.[0] ?? 0);
    return createDiagnostic({
      code: 'metadata-invalid', file: filePath, line: loc.line, column: loc.column,
      message: err.message.split('\n')[0], fix: 'Fix the YAML syntax error in frontmatter.',
    });
  });

  if (syntaxDiagnostics.length > 0) {
    const sorted = sortDiagnostics(syntaxDiagnostics);
    if (!collectDiagnostics) fail(sorted[0].file, sorted[0].line, sorted[0].message, { column: sorted[0].column, diagnostics: sorted });
    return fatalHeader(sorted, { end: close.lastIndex, insert: match.index, registry });
  }

  const trie = buildRegistryTrie(registry);

  // Empty frontmatter block (e.g. `---\n---` or comments only) is a valid empty mapping
  if (yamlDoc.contents === null) {
    return {
      hasFrontmatter: true,
      metadata: { status: 'publish', order: 0 },
      authored: {},
      customMeta: {},
      customFields: {},
      lines: {},
      locations: {},
      fields: {},
      containers: {},
      diagnostics: [],
      start,
      closeStart: match.index,
      end: close.lastIndex,
      insert: match.index,
      flow: false,
      rootFlow: null,
      fatal: false,
      registry,
      _comments: collectYamlCommentTokens(yamlDoc),
      _opaque: {},
    };
  }

  if (!isMap(yamlDoc.contents)) {
    const diag = createDiagnostic({
      code: 'metadata-invalid', file: filePath, line: 2, column: 1,
      message: 'Expected a YAML mapping',
      fix: 'Provide key-value YAML pairs in frontmatter.',
    });
    if (!collectDiagnostics) fail(diag.file, diag.line, diag.message, { column: diag.column, diagnostics: [diag] });
    return fatalHeader([diag], { end: close.lastIndex, insert: match.index, registry });
  }

  visit(yamlDoc, (_, node) => {
    if (isAlias(node) || node?.tag || node?.anchor) {
      const loc = locOf(node.range?.[0] ?? 0);
      syntaxDiagnostics.push(createDiagnostic({
        code: 'metadata-invalid', file: filePath, line: loc.line, column: loc.column,
        message: 'Remove YAML tags, anchors and aliases',
        fix: 'Use plain YAML scalars, mappings, and lists without tags, anchors, or *aliases.',
      }));
    }
  });

  const lines = {};
  const locations = {};
  const fields = {};
  const containers = {};
  const customMeta = {};
  const customFields = {};
  const rawInput = {};
  const structuralDiagnostics = [...syntaxDiagnostics];

  const extractScalar = (node, fieldDef) =>
    fieldDef.type === 'integer' && typeof node.value === 'bigint' ? Number(node.value) : node.value;

  function walkMap(mapNode, trieNode, prefix, parentContainerPath) {
    let opaqueCount = 0;
    for (const pair of mapNode.items) {
      const { key, value } = pair;
      if (!isScalar(key) || typeof key.value !== 'string') {
        const loc = locOf(key?.range?.[0] ?? 0);
        structuralDiagnostics.push(createDiagnostic({
          code: 'metadata-invalid', file: filePath, line: loc.line, column: loc.column,
          message: 'Use string metadata keys', fix: 'Use plain string keys in YAML frontmatter.',
        }));
        continue;
      }
      const seg = key.value;
      const fullPath = prefix ? `${prefix}.${seg}` : seg;
      const child = trieNode.children.get(seg);
      if (!child) {
        if (prefix === '' && REMOVED_FRONTMATTER_KEYS.has(seg)) {
          const keyLoc = locOf(key.range[0]);
          lines[fullPath] = keyLoc.line;
          locations[fullPath] = keyLoc;
          structuralDiagnostics.push(removedFrontmatterDiagnostic(seg, filePath, keyLoc));
          continue;
        }
        opaqueCount += 1;
        if (prefix === '' && !RESERVED_FRONTMATTER_KEYS.has(seg) && !UNSAFE_PROPERTY_NAMES.has(seg)) {
          const valRange = value?.range ?? [key.range[1], key.range[1], key.range[1]];
          const pairComments = [];
          collectAstCommentsFromPair(pair, pairComments, false);
          const rawVal = value && typeof value.toJS === 'function' ? value.toJS(yamlDoc) : value?.value ?? null;
          Object.defineProperty(customMeta, seg, {
            value: normalizeCustomValue(rawVal),
            enumerable: true,
            writable: true,
            configurable: true,
          });
          Object.defineProperty(customFields, seg, {
            value: {
              kind: isMap(value) ? 'map' : isSeq(value) ? 'seq' : 'scalar',
              key: start + key.range[0],
              keyEnd: start + key.range[1],
              start: start + valRange[0],
              end: start + valRange[1],
              type: isScalar(value) ? value.type : undefined,
              astComments: pairComments,
              flow: Boolean(value?.flow),
            },
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        continue;
      }

      const keyLoc = locOf(key.range[0]);
      lines[fullPath] = keyLoc.line;
      locations[fullPath] = keyLoc;
      const valRange = value?.range ?? [key.range[1], key.range[1], key.range[1]];
      const pairComments = [];
      collectAstCommentsFromPair(pair, pairComments, false);

      if (child.kind === 'container') {
        const isFlow = Boolean(value?.flow);
        const info = {
          kind: 'map', path: fullPath, parentPath: parentContainerPath,
          key: start + key.range[0], keyEnd: start + key.range[1],
          start: start + valRange[0], end: start + valRange[1], nodeEnd: start + (valRange[2] ?? valRange[1]),
          flow: isFlow,
          flowMap: isFlow && isMap(value) ? captureFlowMapDescriptor(source, start, value, fullPath) : null,
          insert: isFlow ? start + valRange[1] - 1 : findLineEnd(source, start + valRange[1]),
          indent: lineIndentAt(source, start + key.range[0]),
          childIndent: null, opaqueCount: 0, itemCount: isMap(value) ? value.items.length : 0,
          isEmptyMap: isMap(value) && value.items.length === 0, astComments: pairComments,
        };
        fields[fullPath] = info;
        containers[fullPath] = info;
        if (!isMap(value)) {
          setNestedLeaf(rawInput, fullPath, value && typeof value.toJS === 'function' ? value.toJS(yamlDoc) : value?.value ?? null);
          continue;
        }
        if (!isFlow && value.items.length > 0 && value.items[0].key?.range) {
          info.childIndent = lineIndentAt(source, start + value.items[0].key.range[0]);
          const lastItem = value.items[value.items.length - 1];
          info.insert = findLineEnd(source, start + (lastItem.value?.range?.[1] ?? lastItem.key.range[1]));
        }
        info.opaqueCount = walkMap(value, child, fullPath, fullPath);
        continue;
      }

      const fieldDef = child.field;
      if (fieldDef.type === 'string[]') {
        if (!isSeq(value)) {
          fields[fullPath] = {
            kind: 'seq',
            parentPath: parentContainerPath,
            key: start + key.range[0],
            keyEnd: start + key.range[1],
            start: start + valRange[0],
            end: start + valRange[1],
            flow: false,
            items: [],
            astComments: pairComments,
          };
          setNestedLeaf(rawInput, fullPath, value && typeof value.toJS === 'function' ? value.toJS(yamlDoc) : value?.value);
          continue;
        }
        const seqStartOffset = start + valRange[0];
        const seqItems = [];
        const rawArr = [];
        for (let i = 0; i < value.items.length; i += 1) {
          const item = value.items[i];
          const itemKey = `${fullPath}[${i}]`;
          const itemRange = item?.range ?? [valRange[0], valRange[0], valRange[0]];
          const itemLoc = locOf(itemRange[0]);
          lines[itemKey] = itemLoc.line;
          locations[itemKey] = itemLoc;
          const scalarItem = isScalar(item);
          const rawItemVal = scalarItem ? item.value : item && typeof item.toJS === 'function' ? item.toJS(yamlDoc) : undefined;
          rawArr.push(rawItemVal);
          let normVal = rawItemVal;
          if (fieldDef.items?.type === 'route' && typeof rawItemVal === 'string') {
            try {
              normVal = normalizeAliasRoute(rawItemVal);
            } catch {
              normVal = rawItemVal;
            }
          }
          const itemStartAbs = start + itemRange[0];
          const itemEndAbs = start + itemRange[1];
          const itemLineStart = findLineStart(source, itemStartAbs);
          let itemEntryStart = itemLineStart;
          if (!value.flow && !/-\s*$/.test(source.slice(itemLineStart, itemStartAbs))) {
            let cursor = itemLineStart;
            while (cursor > seqStartOffset) {
              const prevStart = findLineStart(source, cursor - 1);
              const prevLine = source.slice(prevStart, cursor);
              if (/^[ \t]*-[ \t]*(?:#[^\r\n]*)?\r?\n?$/.test(prevLine)) {
                itemEntryStart = prevStart;
                break;
              }
              if (/^[ \t]*(?:#[^\r\n]*)?\r?\n?$/.test(prevLine)) {
                cursor = prevStart;
                continue;
              }
              break;
            }
          }
          const itemAstComments = itemEntryStart < itemLineStart ? extractCommentsFromSlice(source.slice(itemEntryStart, itemLineStart)) : [];
          collectAstCommentsFromNode(item, itemAstComments, false);
          seqItems.push({
            start: itemStartAbs, end: itemEndAbs, entryStart: itemEntryStart, lineStart: itemLineStart,
            lineEnd: findLineEnd(source, itemEndAbs), type: item?.type, rawValue: rawItemVal,
            normalizedValue: normVal, isScalar: scalarItem, astComments: itemAstComments,
          });
        }
        const keyComments = [];
        pushAstComments(pair.key?.comment, keyComments);
        pushAstComments(value.commentBefore, keyComments);
        fields[fullPath] = {
          kind: 'seq', parentPath: parentContainerPath, key: start + key.range[0], keyEnd: start + key.range[1],
          start: seqStartOffset, end: start + valRange[1], flow: Boolean(value.flow),
          items: seqItems, astComments: pairComments, keyComments,
        };
        setNestedLeaf(rawInput, fullPath, rawArr);
        continue;
      }

      fields[fullPath] = {
        kind: 'scalar', parentPath: parentContainerPath, key: start + key.range[0], keyEnd: start + key.range[1],
        start: start + valRange[0], end: start + valRange[1], type: value?.type, astComments: pairComments,
      };
      if (!isScalar(value)) {
        structuralDiagnostics.push(createDiagnostic({
          code: 'metadata-invalid', file: filePath, line: keyLoc.line, column: keyLoc.column,
          key: fullPath, message: `Expected a scalar for ${fullPath}`, fix: `Provide a single ${fieldDef.type} value for ${fullPath}.`,
        }));
        setNestedLeaf(rawInput, fullPath, value && typeof value.toJS === 'function' ? value.toJS(yamlDoc) : value?.value);
      } else {
        setNestedLeaf(rawInput, fullPath, extractScalar(value, fieldDef));
      }
    }
    return opaqueCount;
  }

  walkMap(yamlDoc.contents, trie, '', null);

  const structuralKeys = new Set(structuralDiagnostics.map((d) => d.key).filter(Boolean));
  const validationInput = structuredClone(rawInput);
  for (const k of structuralKeys) if (registry.has(k)) deleteNestedLeaf(validationInput, k);
  const { metadata, authored: validAuthored, diagnostics: fieldDiagnostics } = validateRegisteredFields(validationInput, filePath, locations, registry);
  let allDiagnostics = dedupeDiagnostics([
    ...structuralDiagnostics,
    ...fieldDiagnostics.filter((d) => !(d.key && structuralKeys.has(d.key))),
  ]);
  if (!isPublic && (hasOwn(rawInput, 'navTitle') || hasOwn(fields, 'navTitle'))) {
    const loc = lookupLocation(locations, 'navTitle');
    allDiagnostics = [
      ...allDiagnostics.filter((d) => d.key !== 'navTitle'),
      createDiagnostic({
        code: 'metadata-invalid', file: filePath, line: loc.line, column: loc.column,
        key: 'navTitle', target: 'navTitle',
        message: 'Non-public documents do not support "navTitle".',
        fix: 'Remove "navTitle" from frontmatter; navigation titles apply only to public documents.',
      }),
    ];
    delete metadata.navTitle;
    delete validAuthored.navTitle;
  }

  if (!collectDiagnostics && allDiagnostics.length > 0) {
    const first = allDiagnostics[0];
    fail(first.file, first.line, first.message, {
      column: first.column,
      code: first.code,
      key: first.key,
      target: first.target,
      fix: first.fix,
      diagnostics: allDiagnostics,
    });
  }

  const authored = collectDiagnostics
    ? (() => {
        const merged = structuredClone(rawInput);
        for (const field of registry.values()) {
          const valid = getNestedLeaf(validAuthored, field.path);
          if (valid.found) setNestedLeaf(merged, field.path, cloneLeaf(valid.value));
        }
        return merged;
      })()
    : validAuthored;

  return {
    hasFrontmatter: true, metadata, authored, customMeta, customFields, lines, locations, fields, containers,
    diagnostics: allDiagnostics, start, closeStart: match.index, end: close.lastIndex,
    insert: yamlDoc.contents.flow ? start + yamlDoc.contents.range[1] - 1 : match.index,
    flow: Boolean(yamlDoc.contents.flow),
    rootFlow: yamlDoc.contents.flow ? captureFlowMapDescriptor(source, start, yamlDoc.contents, '') : null,
    fatal: false, registry,
    _comments: collectYamlCommentTokens(yamlDoc),
    _opaque: collectOpaqueSnapshot(yamlDoc, trie),
  };
}

export function extractMetadataAssets(doc) {
  const target = doc?.parsedDocument ?? doc;
  const authored = target?.authored ?? target?.header?.authored ?? target?.metadata ?? {};
  const assets = [];
  for (const field of ['featuredImage', 'seo.image']) {
    const { found, value } = getNestedLeaf(authored, field);
    if (found && typeof value === 'string') {
      assets.push({ field, rawPath: value, ...metadataLocation(target, field) });
    }
  }
  return assets;
}

function resolveDocsRelativeEntryPath(doc, config) {
  if (typeof doc?.relPath === 'string' && doc.relPath.length > 0) return doc.relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const filePath = doc?.absPath ?? doc?.parsedDocument?.path ?? doc?.path ?? null;
  if (!filePath || typeof filePath !== 'string') return null;
  if (config?.paths?.docs) {
    const rel = path.relative(path.resolve(config.paths.docs), path.resolve(filePath));
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/');
  }
  if (config?.relativePaths?.docs) {
    const prefix = `${config.relativePaths.docs.replace(/\/+$/, '')}/`;
    const posixPath = filePath.replace(/\\/g, '/');
    if (posixPath.startsWith(prefix)) return posixPath.slice(prefix.length);
  }
  return null;
}

export function validateMetadataDiagnostics(doc, config) {
  const parsed = doc?.parsedDocument ?? doc;
  const file = doc?.absPath ?? parsed?.path ?? doc?.path ?? '<document>';
  const diagnostics = (parsed?.diagnostics ?? parsed?.header?.diagnostics ?? []).map((d) => createDiagnostic(d));

  const reserved = getReservedOutputPaths(config);
  const authored = parsed?.authored ?? parsed?.header?.authored ?? parsed?.metadata ?? {};
  const aliasesEntry = getNestedLeaf(authored, 'aliases');
  if (aliasesEntry.found && Array.isArray(aliasesEntry.value)) {
    for (let i = 0; i < aliasesEntry.value.length; i += 1) {
      const alias = aliasesEntry.value[i];
      if (typeof alias !== 'string') continue;
      try {
        normalizeAliasRoute(alias, reserved);
      } catch (err) {
        const key = `aliases[${i}]`;
        const loc = metadataLocation(parsed, key);
        diagnostics.push(createDiagnostic({
          code: 'metadata-invalid', file, line: loc.line, column: loc.column, key, target: alias,
          message: err.message, fix: err.fix ?? 'Choose a non-reserved site-root-relative alias route.',
        }));
      }
    }
  }

  const entryPath = resolveDocsRelativeEntryPath(doc, config);
  for (const asset of extractMetadataAssets(parsed)) {
    try {
      resolveMetadataAsset(config, asset.rawPath, {
        entryPath,
        field: asset.field,
        file,
        line: asset.line,
        column: asset.column,
      });
    } catch (err) {
      if (err instanceof ConfigError && Array.isArray(err.diagnostics)) {
        diagnostics.push(...err.diagnostics);
      } else {
        diagnostics.push(
          createDiagnostic({
            code: 'unsafe-asset',
            file,
            line: asset.line,
            column: asset.column,
            key: asset.field,
            target: asset.rawPath,
            message: err.message,
          }),
        );
      }
    }
  }
  return dedupeDiagnostics(diagnostics);
}

// --- Byte-preserving YAML patching ---

function scalar(value, type, inFlow = false) {
  if (typeof value !== 'string') return String(value);
  if (type === 'QUOTE_SINGLE' && !/[\r\n]/.test(value)) return "'" + value.replaceAll("'", "''") + "'";
  const plainSafe =
    type !== 'QUOTE_DOUBLE' && value.length > 0 && value.trim() === value &&
    !/[\r\n\t\0]/.test(value) && !/^(?:null|true|false|~)$/i.test(value) &&
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && !/^0[xXoObB]/.test(value) &&
    !value.includes(': ') && !value.includes(' #') && !value.endsWith(':') &&
    (!inFlow || !/[,[\]{}]/.test(value)) &&
    (/^(?:[./]{1,2}\/)?[\p{L}\p{N}_][\p{L}\p{N}_ /.-]*$/u.test(value) || /^\/[\p{L}\p{N}_/.-]*$/u.test(value));
  return plainSafe ? value : JSON.stringify(value);
}

const deepEqualValues = (a, b) =>
  a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]));

function extractCommentsFromSlice(slice) {
  const comments = [];
  for (const rawLine of slice.split(/\r?\n/)) {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i];
      if (inSingle) {
        if (ch === "'") {
          if (rawLine[i + 1] === "'") {
            i += 1;
          } else {
            inSingle = false;
          }
        }
      } else if (inDouble) {
        if (ch === '\\') {
          i += 1;
        } else if (ch === '"') {
          inDouble = false;
        }
      } else if (ch === "'") {
        inSingle = true;
      } else if (ch === '"') {
        inDouble = true;
      } else if (ch === '#' && (i === 0 || /\s/.test(rawLine[i - 1]))) {
        comments.push(rawLine.slice(i));
        break;
      }
    }
  }
  return comments;
}

function buildBlockRemovalPatch(source, keyOffset, endOffset, eol, astComments = null) {
  const start = findLineStart(source, keyOffset);
  const stop = source[endOffset - 1] === '\n' ? endOffset : findLineEnd(source, endOffset);
  const indent = source.slice(start, keyOffset);
  const comments = Array.isArray(astComments) ? astComments : extractCommentsFromSlice(source.slice(start, stop));
  return { start, end: stop, text: comments.map((c) => indent + c + eol).join('') };
}

function buildScalarUpdatePatch(source, field, value, eol, inFlow) {
  const text = scalar(value, field.type, inFlow);
  const old = source.slice(field.start, field.end);
  const prefix = old === '' && source[field.start - 1] === ':' ? ' ' : '';
  const comment = old.match(/^[|>][+0-9-]*([ \t]+#[^\r\n]*)/)?.[1] ?? '';
  const space = !old && source[field.end] === '#' ? ' ' : '';
  return { start: field.start, end: field.end, text: prefix + text + space + comment + (old.endsWith('\n') ? eol : '') };
}

function buildSequenceUpdatePatch(source, field, nextArr, eol, inFlowParent) {
  if (field.flow || inFlowParent) {
    const oldPool = new Map();
    for (const item of field.items) {
      if (!oldPool.has(item.normalizedValue)) oldPool.set(item.normalizedValue, []);
      oldPool.get(item.normalizedValue).push(source.slice(item.start, item.end));
    }
    const rendered = nextArr.map((val) => oldPool.get(val)?.shift() ?? scalar(val, null, true));
    const innerComments = extractCommentsFromSlice(source.slice(field.start, field.end));
    if (innerComments.length > 0) {
      const indent = lineIndentAt(source, field.key);
      const commentLines = innerComments.map((c) => `${indent}  ${c}${eol}`).join('');
      const itemsText = rendered.map((r) => `${indent}  ${r},`).join(eol);
      return { start: field.start, end: field.end, text: rendered.length === 0 ? `[${eol}${commentLines}${indent}]` : `[${eol}${commentLines}${itemsText}${eol}${indent}]` };
    }
    return { start: field.start, end: field.end, text: `[${rendered.join(', ')}]` };
  }

  const keyIndent = lineIndentAt(source, field.key);
  const firstItem = field.items[0];
  const firstRawPrefix = firstItem ? source.slice(firstItem.lineStart, firstItem.start) : '';
  const hasInlineDash = /-\s*$/.test(firstRawPrefix);
  const itemIndent = hasInlineDash
    ? firstRawPrefix.replace(/-\s*$/, '')
    : firstItem && firstItem.entryStart < firstItem.lineStart ? lineIndentAt(source, firstItem.entryStart) : `${keyIndent}  `;
  const dashPrefix = hasInlineDash ? firstRawPrefix.slice(itemIndent.length) : '- ';

  if (nextArr.length === 0) {
    const keyLineEnd = findLineEnd(source, field.keyEnd);
    const keyComments = Array.isArray(field.keyComments) ? field.keyComments : [];
    const itemsEnd = field.items.length > 0 ? field.items[field.items.length - 1].lineEnd : keyLineEnd;
    const itemComments = [];
    for (let i = 0; i < field.items.length; i += 1) {
      if (i > 0) itemComments.push(...extractCommentsFromSlice(source.slice(field.items[i - 1].lineEnd, field.items[i].entryStart)));
      itemComments.push(...(field.items[i].astComments ?? []));
    }
    const trailingComment = keyComments.length > 0 ? ` ${keyComments[0]}` : '';
    const extraComments = [...keyComments.slice(1), ...itemComments].map((c) => `${keyIndent}${c}${eol}`).join('');
    return { start: field.keyEnd, end: Math.max(keyLineEnd, itemsEnd), text: `: []${trailingComment}${eol}${extraComments}` };
  }

  const oldVals = field.items.map((it) => it.normalizedValue);
  if (field.items.length > 0 && nextArr.length > oldVals.length && oldVals.every((v, idx) => v === nextArr[idx])) {
    const insertAt = field.items[field.items.length - 1].lineEnd;
    const prefixEol = insertAt > 0 && source[insertAt - 1] !== '\n' ? eol : '';
    const added = nextArr.slice(oldVals.length).map((val) => `${itemIndent}${dashPrefix}${scalar(val, null, false)}${eol}`).join('');
    return { start: insertAt, end: insertAt, text: prefixEol + added };
  }

  if (field.items.length > 0 && nextArr.length < oldVals.length) {
    let ni = 0;
    const keep = new Set();
    for (let oi = 0; oi < oldVals.length && ni < nextArr.length; oi += 1) {
      if (oldVals[oi] === nextArr[ni]) {
        keep.add(oi);
        ni += 1;
      }
    }
    if (ni === nextArr.length) {
      return field.items.flatMap((item, oi) => {
        if (keep.has(oi)) return [];
        const comments = Array.isArray(item.astComments) ? item.astComments : extractCommentsFromSlice(source.slice(item.entryStart, item.lineEnd));
        return [{ start: item.entryStart, end: item.lineEnd, text: comments.map((c) => `${itemIndent}${c}${eol}`).join('') }];
      });
    }
  }

  if (field.items.length === 0) {
    const keyLineEnd = findLineEnd(source, field.keyEnd);
    return { start: keyLineEnd, end: keyLineEnd, text: nextArr.map((val) => `${itemIndent}${dashPrefix}${scalar(val, null, false)}${eol}`).join('') };
  }

  const blockStart = field.items[0].entryStart;
  const blockEnd = field.items[field.items.length - 1].lineEnd;
  const standaloneComments = [];
  for (let i = 0; i < field.items.length - 1; i += 1) {
    for (const c of extractCommentsFromSlice(source.slice(field.items[i].lineEnd, field.items[i + 1].entryStart))) {
      standaloneComments.push(`${itemIndent}${c}${eol}`);
    }
  }
  const pool = new Map();
  for (const item of field.items) {
    if (!pool.has(item.normalizedValue)) pool.set(item.normalizedValue, []);
    pool.get(item.normalizedValue).push(item);
  }
  const used = new Set();
  const outLines = nextArr.map((val) => {
    const matched = pool.get(val)?.shift();
    if (matched) {
      used.add(matched);
      const line = source.slice(matched.entryStart, matched.lineEnd);
      return line.endsWith('\n') ? line : line + eol;
    }
    return `${itemIndent}${dashPrefix}${scalar(val, null, false)}${eol}`;
  });
  const removedComments = [];
  for (const item of field.items) {
    if (used.has(item)) continue;
    const comments = Array.isArray(item.astComments) ? item.astComments : extractCommentsFromSlice(source.slice(item.entryStart, item.lineEnd));
    for (const c of comments) removedComments.push(`${itemIndent}${c}${eol}`);
  }
  return { start: blockStart, end: blockEnd, text: outLines.join('') + standaloneComments.join('') + removedComments.join('') };
}

function buildAdditionTree(additions) {
  const root = new Map();
  for (const { relPath, value, isSeq: seq } of additions) {
    const segments = relPath.split('.');
    let node = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      if (!node.has(segments[i])) node.set(segments[i], { kind: 'container', children: new Map() });
      node = node.get(segments[i]).children;
    }
    node.set(segments[segments.length - 1], { kind: 'leaf', value, isSeq: seq });
  }
  return root;
}

function formatBlockAdditionTree(tree, baseIndent, eol) {
  const lines = [];
  for (const [key, entry] of tree.entries()) {
    if (entry.kind === 'container') {
      lines.push(`${baseIndent}${key}:${eol}`, formatBlockAdditionTree(entry.children, `${baseIndent}  `, eol));
    } else if (entry.isSeq) {
      if (entry.value.length === 0) lines.push(`${baseIndent}${key}: []${eol}`);
      else {
        lines.push(`${baseIndent}${key}:${eol}`);
        for (const v of entry.value) lines.push(`${baseIndent}  - ${scalar(v, null, false)}${eol}`);
      }
    } else {
      lines.push(`${baseIndent}${key}: ${scalar(entry.value, null, false)}${eol}`);
    }
  }
  return lines.join('');
}

function formatFlowAdditionEntries(tree) {
  return [...tree.entries()].map(([key, entry]) => {
    if (entry.kind === 'container') return `${key}: {${formatFlowAdditionEntries(entry.children).join(', ')}}`;
    if (entry.isSeq) return `${key}: [${entry.value.map((v) => scalar(v, null, true)).join(', ')}]`;
    return `${key}: ${scalar(entry.value, null, true)}`;
  });
}

const isInsideAny = (target, set, strict = false) => {
  if (!target) return false;
  for (const c of set) if ((!strict && target === c) || target.startsWith(`${c}.`)) return true;
  return false;
};

function shouldWriteField(field, next, existingField, prev) {
  if (!next.found || next.value === undefined) return false;
  if ((field.path === 'order' || field.path === 'status') && !existingField && !prev.found && next.value === field.defaultValue) {
    return false;
  }
  return true;
}

const isCustomScalar = (v) => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function formatCustomBlockEntry(keyRaw, value, baseIndent, eol) {
  if (isCustomScalar(value)) {
    const valText = typeof value === 'number' && !Number.isFinite(value) ? 'null' : scalar(value, null, false);
    return `${baseIndent}${keyRaw}: ${valText}${eol}`;
  }
  const raw = stringifyYaml(value, { lineWidth: 0, aliasDuplicateObjects: false }).replace(/\r?\n$/, '');
  if (raw === '[]' || raw === '{}') return `${baseIndent}${keyRaw}: ${raw}${eol}`;
  const indented = raw
    .split('\n')
    .map((line) => (line.length > 0 ? `${baseIndent}  ${line}` : ''))
    .join(eol);
  return `${baseIndent}${keyRaw}:${eol}${indented}${eol}`;
}

function formatCustomFlowValue(value, scalarType = null) {
  if (isCustomScalar(value)) {
    return typeof value === 'number' && !Number.isFinite(value) ? 'null' : scalar(value, scalarType, true);
  }
  return JSON.stringify(value);
}

function buildCustomBlockUpdatePatch(source, field, value, eol) {
  const start = findLineStart(source, field.key);
  const stop = source[field.end - 1] === '\n' ? field.end : findLineEnd(source, field.end);
  const indent = source.slice(start, field.key);
  const keyRaw = source.slice(field.key, field.keyEnd);
  const comments = Array.isArray(field.astComments) ? field.astComments : [];
  const preservedComments = comments.map((c) => `${indent}${c}${eol}`).join('');
  return { start, end: stop, text: formatCustomBlockEntry(keyRaw, value, indent, eol) + preservedComments };
}

function verifyFrontmatterIntegrity(doc, patchedHeaderSource, nextAuthored, registry, nextCustomMeta) {
  const reparsed = frontmatter(patchedHeaderSource + '\n', doc.path ?? '<document>', { registry });
  const prevAuthored = doc.authored ?? {};
  for (const field of registry.values()) {
    const expected = getNestedLeaf(nextAuthored, field.path);
    const actual = getNestedLeaf(reparsed.authored, field.path);
    const expectPresent = shouldWriteField(field, expected, doc.header.fields?.[field.path], getNestedLeaf(prevAuthored, field.path));
    if (expectPresent !== actual.found) {
      fail(doc.path ?? '<document>', 1, `Frontmatter patch verification failed for "${field.path}"`);
    }
    if (expectPresent && !deepEqualValues(expected.value, actual.value)) {
      fail(doc.path ?? '<document>', 1, `Frontmatter patch verification mismatch for "${field.path}"`);
    }
  }
  const ser = (v) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? `bigint:${x}` : x));
  if (isPlainObject(nextCustomMeta)) {
    const expectedCustom = sanitizeCustomMeta(nextCustomMeta, registry);
    if (!isDeepStrictEqual(reparsed.customMeta ?? {}, expectedCustom)) {
      fail(doc.path ?? '<document>', 1, 'Frontmatter patch verification mismatch for custom frontmatter');
    }
    if (doc.header._opaque) {
      for (const [k, v] of Object.entries(doc.header._opaque)) {
        if (!k.includes('.')) continue;
        if (ser(reparsed._opaque?.[k]) !== ser(v)) {
          fail(doc.path ?? '<document>', 1, 'Frontmatter patch aborted: unknown YAML keys would be modified or lost');
        }
      }
    }
  } else if (doc.header._opaque) {
    if (ser(reparsed._opaque) !== ser(doc.header._opaque)) {
      fail(doc.path ?? '<document>', 1, 'Frontmatter patch aborted: unknown YAML keys would be modified or lost');
    }
  }
  if (doc.header._comments) {
    for (const [text, count] of doc.header._comments.entries()) {
      if ((reparsed._comments.get(text) ?? 0) < count) {
        fail(doc.path ?? '<document>', 1, 'Frontmatter patch aborted: YAML comments would be lost');
      }
    }
  }
}

export function patchMetadata(doc, nextAuthored, nextCustomMeta = undefined) {
  const { source, header, eol } = doc;
  const registry = header.registry ?? DEFAULT_METADATA_REGISTRY;
  const currentAuthored = doc.authored ?? header.authored ?? {};
  const hasCustomPatch = isPlainObject(nextCustomMeta);
  const expectedCustom = hasCustomPatch ? sanitizeCustomMeta(nextCustomMeta, registry) : null;

  // Absent frontmatter: synthesize a minimal YAML block ONLY when at least one key needs to be written
  if (header.hasFrontmatter === false) {
    const additions = [];
    for (const field of registry.values()) {
      const next = getNestedLeaf(nextAuthored, field.path);
      if (!shouldWriteField(field, next, null, { found: false })) continue;
      additions.push({ relPath: field.path, value: next.value, isSeq: field.type === 'string[]' });
    }
    const customAdditions = expectedCustom ? Object.entries(expectedCustom) : [];
    if (additions.length === 0 && customAdditions.length === 0) return '';
    const yamlBody =
      formatBlockAdditionTree(buildAdditionTree(additions), '', eol) +
      customAdditions.map(([k, v]) => formatCustomBlockEntry(scalar(k, null, false), v, '', eol)).join('');
    const afterText = source.slice(header.end).replace(/^\uFEFF/, '');
    const sep = afterText.length > 0 && !/^\r?\n/.test(afterText) ? eol : '';
    const synthesized = `---${eol}${yamlBody}---${eol}${sep}`;
    verifyFrontmatterIntegrity(doc, synthesized, nextAuthored, registry, nextCustomMeta);
    return synthesized;
  }

  const containers = header.containers ?? {};
  const containersToPrune = new Set();
  for (const [cPath, cInfo] of Object.entries(containers).sort(([a], [b]) => a.split('.').length - b.split('.').length)) {
    if (isInsideAny(cPath, containersToPrune, true)) continue;
    let prevCount = 0;
    let nextCount = 0;
    for (const field of registry.values()) {
      if (!field.path.startsWith(`${cPath}.`)) continue;
      if (getNestedLeaf(currentAuthored, field.path).value !== undefined) prevCount += 1;
      if (getNestedLeaf(nextAuthored, field.path).value !== undefined) nextCount += 1;
    }
    if (nextCount === 0 && prevCount > 0 && cInfo.itemCount > 0 && cInfo.opaqueCount === 0) containersToPrune.add(cPath);
  }

  const removedLeaves = new Set();
  const updatedLeaves = new Map();
  const addedLeaves = [];

  for (const field of registry.values()) {
    const fp = field.path;
    if (isInsideAny(fp, containersToPrune, true)) continue;
    const existingField = header.fields[fp];
    const prev = getNestedLeaf(currentAuthored, fp);
    const next = getNestedLeaf(nextAuthored, fp);
    if (!shouldWriteField(field, next, existingField, prev)) {
      if (existingField) removedLeaves.add(fp);
      continue;
    }
    if (existingField && prev.found && deepEqualValues(prev.value, next.value)) continue;
    if (existingField) updatedLeaves.set(fp, { field: existingField, value: next.value, isSeq: field.type === 'string[]' });
    else addedLeaves.push({ fieldPath: fp, value: next.value, isSeq: field.type === 'string[]' });
  }

  const removedCustomKeys = new Set();
  const updatedCustomKeys = new Map();
  const addedCustomKeys = [];
  if (hasCustomPatch) {
    const currentCustom = header.customMeta ?? {};
    const customFields = header.customFields ?? {};
    for (const k of Object.keys(customFields)) {
      if (!hasOwn(expectedCustom, k)) removedCustomKeys.add(k);
    }
    for (const [k, val] of Object.entries(expectedCustom)) {
      const existing = customFields[k];
      if (existing) {
        if (!hasOwn(currentCustom, k) || !isDeepStrictEqual(currentCustom[k], val)) {
          updatedCustomKeys.set(k, { field: existing, value: val });
        }
      } else {
        addedCustomKeys.push([k, val]);
      }
    }
  }

  if (
    containersToPrune.size === 0 &&
    removedLeaves.size === 0 &&
    updatedLeaves.size === 0 &&
    addedLeaves.length === 0 &&
    removedCustomKeys.size === 0 &&
    updatedCustomKeys.size === 0 &&
    addedCustomKeys.length === 0
  ) {
    return source.slice(0, header.end);
  }

  const additionsByAnchor = new Map();
  for (const item of addedLeaves) {
    const parts = item.fieldPath.split('.');
    let anchor = null;
    for (let len = parts.length - 1; len >= 1; len -= 1) {
      const candidate = parts.slice(0, len).join('.');
      if (containers[candidate] && !isInsideAny(candidate, containersToPrune)) {
        anchor = candidate;
        break;
      }
    }
    const relPath = anchor ? item.fieldPath.slice(anchor.length + 1) : item.fieldPath;
    if (!additionsByAnchor.has(anchor)) additionsByAnchor.set(anchor, []);
    additionsByAnchor.get(anchor).push({ relPath, value: item.value, isSeq: item.isSeq });
  }

  const modifiedFlow = new Set();
  const markFlowAncestors = (targetPath) => {
    if (!targetPath) return;
    const parts = targetPath.split('.');
    for (let len = parts.length; len >= 1; len -= 1) {
      const c = parts.slice(0, len).join('.');
      if (containers[c]?.flow && containers[c].flowMap && !isInsideAny(c, containersToPrune)) modifiedFlow.add(c);
    }
  };
  for (const p of [...containersToPrune, ...removedLeaves, ...updatedLeaves.keys()]) {
    const dot = p.lastIndexOf('.');
    if (dot >= 0) markFlowAncestors(p.slice(0, dot));
  }
  for (const anchor of additionsByAnchor.keys()) if (anchor) markFlowAncestors(anchor);

  function renderFlowMap(flowMap, containerPath) {
    const entries = [];
    const preservedComments = [...flowMap.mapComments];
    for (const item of flowMap.items) {
      const fp = item.fullPath;
      if (fp && (containersToPrune.has(fp) || removedLeaves.has(fp) || (containerPath === null && removedCustomKeys.has(fp)))) {
        preservedComments.push(...item.astComments);
        continue;
      }
      if (fp && modifiedFlow.has(fp)) {
        entries.push(`${source.slice(item.start, item.keyEnd)}: ${renderFlowMap(containers[fp].flowMap, fp)}`);
        continue;
      }
      if (fp && updatedLeaves.has(fp)) {
        const upd = updatedLeaves.get(fp);
        const keyRaw = source.slice(item.start, item.keyEnd);
        entries.push(`${keyRaw}: ${upd.isSeq ? buildSequenceUpdatePatch(source, upd.field, upd.value, eol, true).text : scalar(upd.value, upd.field.type, true)}`);
        continue;
      }
      if (fp && containerPath === null && updatedCustomKeys.has(fp)) {
        const upd = updatedCustomKeys.get(fp);
        const keyRaw = source.slice(item.start, item.keyEnd);
        entries.push(`${keyRaw}: ${formatCustomFlowValue(upd.value, upd.field.type)}`);
        continue;
      }
      entries.push(source.slice(item.start, item.end));
    }
    const anchoredAdditions = additionsByAnchor.get(containerPath);
    if (anchoredAdditions?.length) entries.push(...formatFlowAdditionEntries(buildAdditionTree(anchoredAdditions)));
    if (containerPath === null && addedCustomKeys.length > 0) {
      for (const [k, v] of addedCustomKeys) {
        entries.push(`${scalar(k, null, true)}: ${formatCustomFlowValue(v, null)}`);
      }
    }
    if (preservedComments.length > 0) {
      const indent = lineIndentAt(source, flowMap.start);
      return `{${eol}${preservedComments.map((c) => `${indent}  ${c}${eol}`).join('')}${entries.map((e) => `${indent}  ${e},${eol}`).join('')}${indent}}`;
    }
    if (entries.length === 0) return '{}';
    return flowMap.padInside ? `{ ${entries.join(', ')} }` : `{${entries.join(', ')}}`;
  }

  const patches = [];
  if (header.flow && header.rootFlow) {
    patches.push({ start: header.rootFlow.start, end: header.rootFlow.end, text: renderFlowMap(header.rootFlow, null) });
  } else {
    const topModifiedFlow = new Set();
    for (const fp of modifiedFlow) {
      if (!isInsideAny(fp, modifiedFlow, true)) {
        topModifiedFlow.add(fp);
        patches.push({ start: containers[fp].flowMap.start, end: containers[fp].flowMap.end, text: renderFlowMap(containers[fp].flowMap, fp) });
      }
    }
    for (const cPath of containersToPrune) {
      if (!isInsideAny(cPath, topModifiedFlow, true)) {
        const info = containers[cPath];
        patches.push(buildBlockRemovalPatch(source, info.key, info.end, eol, info.astComments));
      }
    }
    for (const fp of removedLeaves) {
      if (!isInsideAny(fp, topModifiedFlow, true)) {
        const ef = header.fields[fp];
        patches.push(buildBlockRemovalPatch(source, ef.key, ef.end, eol, ef.astComments));
      }
    }
    for (const k of removedCustomKeys) {
      const cf = header.customFields[k];
      patches.push(buildBlockRemovalPatch(source, cf.key, cf.end, eol, cf.astComments));
    }
    for (const [fp, upd] of updatedLeaves.entries()) {
      if (isInsideAny(fp, topModifiedFlow, true)) continue;
      if (upd.isSeq) {
        const sp = buildSequenceUpdatePatch(source, upd.field, upd.value, eol, false);
        if (Array.isArray(sp)) patches.push(...sp);
        else patches.push(sp);
      } else {
        patches.push(buildScalarUpdatePatch(source, upd.field, upd.value, eol, false));
      }
    }
    for (const [, upd] of updatedCustomKeys.entries()) {
      if (upd.field.kind === 'scalar' && isCustomScalar(upd.value)) {
        patches.push(buildScalarUpdatePatch(source, upd.field, upd.value, eol, false));
      } else if (
        upd.field.flow &&
        !isCustomScalar(upd.value) &&
        extractCommentsFromSlice(source.slice(upd.field.start, upd.field.end)).length === 0
      ) {
        patches.push({ start: upd.field.start, end: upd.field.end, text: formatCustomFlowValue(upd.value, null) });
      } else {
        patches.push(buildCustomBlockUpdatePatch(source, upd.field, upd.value, eol));
      }
    }
    const orderedAnchors = [...additionsByAnchor.entries()].sort(([a], [b]) =>
      a === b ? 0 : a === null ? 1 : b === null ? -1 : b.split('.').length - a.split('.').length,
    );
    for (const [anchor, additions] of orderedAnchors) {
      if (anchor && isInsideAny(anchor, topModifiedFlow)) continue;
      const tree = buildAdditionTree(additions);
      if (anchor) {
        const info = containers[anchor];
        patches.push({ start: info.insert, end: info.insert, text: formatBlockAdditionTree(tree, info.childIndent ?? `${info.indent}  `, eol) });
      } else {
        patches.push({ start: header.insert, end: header.insert, text: formatBlockAdditionTree(tree, '', eol) });
      }
    }
    if (addedCustomKeys.length > 0) {
      const text = addedCustomKeys
        .map(([k, v]) => formatCustomBlockEntry(scalar(k, null, false), v, '', eol))
        .join('');
      patches.push({ start: header.insert, end: header.insert, text });
    }
  }

  if (patches.length === 0) return source.slice(0, header.end);
  const indexed = patches.map((p, idx) => ({ ...p, idx })).sort((a, b) => b.start - a.start || b.idx - a.idx);
  let result = source.slice(0, header.end);
  for (const { start, end, text } of indexed) result = result.slice(0, start) + text + result.slice(end);
  verifyFrontmatterIntegrity(doc, result, nextAuthored, registry, nextCustomMeta);
  return result;
}
