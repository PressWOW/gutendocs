import path from 'node:path';
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument as parseYamlDocument, visit } from 'yaml';
import { ConfigError, getReservedOutputPaths, resolveMetadataAsset } from '../config/index.js';
import {
  buildRegistryTrie,
  createDiagnostic,
  createMetadataRegistry,
  dedupeDiagnostics,
  DEFAULT_METADATA_REGISTRY,
  deleteNestedLeaf,
  exportBootstrapMetadataSchema,
  fail,
  getNestedLeaf,
  hasOwn,
  isPlainObject,
  normalizeAliasRoute,
  normalizeSlug,
  normalizeStem,
  selectOverrides,
  setNestedLeaf,
  sortDiagnostics,
  validateLocalImagePathSyntax,
  validateSeoText,
} from './registry.js';

export {
  createMetadataRegistry,
  DEFAULT_METADATA_REGISTRY,
  exportBootstrapMetadataSchema,
  fail,
  normalizeAliasRoute,
  normalizeSlug,
  normalizeStem,
  selectOverrides,
};

function locationFromMap(locations, key, fallbackLine = 2) {
  if (!locations) return { line: fallbackLine, column: 1 };
  const exact = locations[key];
  if (typeof exact === 'number') return { line: exact, column: 1 };
  if (exact && typeof exact.line === 'number') {
    return { line: exact.line, column: exact.column ?? 1 };
  }
  if (key.includes('[')) {
    const base = key.replace(/\[\d+\]$/, '');
    const parent = locations[base];
    if (typeof parent === 'number') return { line: parent, column: 1 };
    if (parent && typeof parent.line === 'number') {
      return { line: parent.line, column: parent.column ?? 1 };
    }
  }
  let cursor = key;
  while (cursor.includes('.')) {
    cursor = cursor.slice(0, cursor.lastIndexOf('.'));
    const parent = locations[cursor];
    if (typeof parent === 'number') return { line: parent, column: 1 };
    if (parent && typeof parent.line === 'number') {
      return { line: parent.line, column: parent.column ?? 1 };
    }
  }
  return { line: fallbackLine, column: 1 };
}

/**
 * Look up the 1-based { line, column } for a metadata field or sequence item
 * (falling back to nearest parent key, then { line: 1, column: 1 }).
 */
export function metadataLocation(doc, field) {
  const target = doc?.parsedDocument ?? doc;
  const locations = target?.locations ?? target?.header?.locations;
  const lines = target?.lines ?? target?.header?.lines;
  if (locations) {
    if (hasOwn(locations, field)) {
      return { line: locations[field].line, column: locations[field].column ?? 1 };
    }
    if (field.includes('[')) {
      const base = field.replace(/\[\d+\]$/, '');
      if (hasOwn(locations, base)) {
        return { line: locations[base].line, column: locations[base].column ?? 1 };
      }
    }
    let cursor = field;
    while (cursor.includes('.')) {
      cursor = cursor.slice(0, cursor.lastIndexOf('.'));
      if (hasOwn(locations, cursor)) {
        return { line: locations[cursor].line, column: locations[cursor].column ?? 1 };
      }
    }
  }
  if (lines) {
    if (hasOwn(lines, field)) return { line: lines[field], column: 1 };
    if (field.includes('[')) {
      const base = field.replace(/\[\d+\]$/, '');
      if (hasOwn(lines, base)) return { line: lines[base], column: 1 };
    }
    let cursor = field;
    while (cursor.includes('.')) {
      cursor = cursor.slice(0, cursor.lastIndexOf('.'));
      if (hasOwn(lines, cursor)) return { line: lines[cursor], column: 1 };
    }
  }
  return { line: 1, column: 1 };
}

function validateRegisteredFields(input, filePath, locations, registry) {
  const diagnostics = [];
  const validAuthored = {};
  const result = {};

  const trie = buildRegistryTrie(registry);

  // Validate container nodes if a non-plain-object was supplied (e.g. seo: null or seo: "bad")
  function checkContainers(node, obj, prefix) {
    if (!isPlainObject(obj)) return;
    for (const [seg, child] of node.children) {
      if (child.kind !== 'container') continue;
      if (!hasOwn(obj, seg) || obj[seg] === undefined) continue;
      const fullPath = prefix ? `${prefix}.${seg}` : seg;
      if (!isPlainObject(obj[seg])) {
        const loc = locationFromMap(locations, fullPath);
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: fullPath,
            message: `Expected a YAML mapping for ${fullPath}`,
            fix: `Define ${fullPath} as a mapping of subfields or omit it.`,
          }),
        );
      } else {
        checkContainers(child, obj[seg], fullPath);
      }
    }
  }
  checkContainers(trie, input, '');

  for (const field of registry.values()) {
    const fieldPath = field.path;
    const { found, value } = getNestedLeaf(input, fieldPath);
    const loc = locationFromMap(locations, fieldPath);

    if (!found || value === undefined) {
      if (field.required) {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: fieldPath,
            message: fieldPath === 'title' ? 'Provide a nonblank string title' : `Missing required field ${fieldPath}`,
            fix: `Add a valid "${fieldPath}" value in frontmatter.`,
          }),
        );
      } else if (fieldPath === 'order') {
        result.order = 0;
      } else if (fieldPath === 'status') {
        result.status = 'publish';
      }
      continue;
    }

    // Built-in & typed field validation
    if (fieldPath === 'title') {
      if (typeof value !== 'string' || !value.trim()) {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: 'title',
            message: 'Provide a nonblank string title',
            fix: 'Set "title" to a nonblank string in frontmatter.',
          }),
        );
      } else {
        result.title = value;
        validAuthored.title = value;
      }
      continue;
    }

    if (fieldPath === 'order') {
      if (!Number.isSafeInteger(value)) {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: 'order',
            message: 'Use a signed safe integer for order',
            fix: 'Set "order" to a whole integer such as 0 or 10.',
          }),
        );
        result.order = 0;
      } else {
        result.order = value;
        validAuthored.order = value;
      }
      continue;
    }

    if (fieldPath === 'status') {
      if (!['publish', 'draft'].includes(value)) {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: 'status',
            target: typeof value === 'string' ? value : String(value),
            message: 'Use publish or draft for status',
            fix: 'Set "status" to "publish" or "draft".',
          }),
        );
        result.status = 'publish';
      } else {
        result.status = value;
        validAuthored.status = value;
      }
      continue;
    }

    if (fieldPath === 'parent') {
      if (value === null) {
        result.parent = null;
        validAuthored.parent = null;
      } else {
        try {
          const stem = normalizeStem(value, filePath, loc.line, loc.column);
          result.parent = stem;
          validAuthored.parent = stem;
        } catch (err) {
          diagnostics.push(
            ...(err.diagnostics ?? [
              createDiagnostic({
                code: 'metadata-invalid',
                file: filePath,
                line: loc.line,
                column: loc.column,
                key: 'parent',
                target: typeof value === 'string' ? value : String(value),
                message: err.message,
              }),
            ]).map((d) => ({ ...d, key: 'parent' })),
          );
        }
      }
      continue;
    }

    if (fieldPath === 'featuredImage' || fieldPath === 'seo.image') {
      const check = validateLocalImagePathSyntax(value, fieldPath);
      if (!check.ok) {
        diagnostics.push(
          createDiagnostic({
            code: check.code,
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: fieldPath,
            target: typeof value === 'string' ? value : String(value),
            message: check.message,
            fix: check.fix,
          }),
        );
      } else {
        setNestedLeaf(result, fieldPath, check.value);
        setNestedLeaf(validAuthored, fieldPath, check.value);
      }
      continue;
    }

    if (fieldPath === 'seo.title') {
      const check = validateSeoText(value, 'seo.title');
      if (!check.ok) {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: 'seo.title',
            message: check.message,
            fix: check.fix,
          }),
        );
      } else {
        setNestedLeaf(result, 'seo.title', check.value);
        setNestedLeaf(validAuthored, 'seo.title', check.value);
      }
      continue;
    }

    if (fieldPath === 'seo.description') {
      const check = validateSeoText(value, 'seo.description', { disallowHtml: true });
      if (!check.ok) {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: 'seo.description',
            message: check.message,
            fix: check.fix,
          }),
        );
      } else {
        setNestedLeaf(result, 'seo.description', check.value);
        setNestedLeaf(validAuthored, 'seo.description', check.value);
      }
      continue;
    }

    if (fieldPath === 'seo.noindex' || fieldPath === 'feed') {
      if (typeof value !== 'boolean') {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: fieldPath,
            target: typeof value === 'string' ? value : String(value),
            message: `Invalid ${fieldPath}: expected a boolean (true or false).`,
            fix: `Set ${fieldPath} to true or false, or omit it to inherit.`,
          }),
        );
      } else {
        setNestedLeaf(result, fieldPath, value);
        setNestedLeaf(validAuthored, fieldPath, value);
      }
      continue;
    }

    if (fieldPath === 'aliases') {
      if (!Array.isArray(value)) {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: 'aliases',
            message: 'Invalid aliases: expected a list of site-root-relative routes.',
            fix: 'Define aliases as a YAML list such as ["/old-path/"].',
          }),
        );
      } else {
        const normalizedList = [];
        const seen = new Set();
        let allValid = true;
        for (let i = 0; i < value.length; i += 1) {
          const item = value[i];
          const itemKey = `aliases[${i}]`;
          const itemLoc = locationFromMap(locations, itemKey, loc.line);
          try {
            const norm = normalizeAliasRoute(item);
            if (seen.has(norm)) {
              allValid = false;
              diagnostics.push(
                createDiagnostic({
                  code: 'metadata-invalid',
                  file: filePath,
                  line: itemLoc.line,
                  column: itemLoc.column,
                  key: itemKey,
                  target: typeof item === 'string' ? item : String(item),
                  message: `Duplicate alias route "${norm}".`,
                  fix: `Remove duplicate alias "${item}".`,
                }),
              );
            } else {
              seen.add(norm);
              normalizedList.push(norm);
            }
          } catch (err) {
            allValid = false;
            diagnostics.push(
              createDiagnostic({
                code: 'metadata-invalid',
                file: filePath,
                line: itemLoc.line,
                column: itemLoc.column,
                key: itemKey,
                target: typeof item === 'string' ? item : String(item),
                message: err.message,
                fix: err.fix ?? 'Use a valid site-root-relative route such as "/guides/setup/".',
              }),
            );
          }
        }
        if (allValid) {
          result.aliases = normalizedList;
          validAuthored.aliases = [...normalizedList];
        }
      }
      continue;
    }

    // Generic custom registered field validation
    if (value === null && !field.nullable) {
      diagnostics.push(
        createDiagnostic({
          code: 'metadata-invalid',
          file: filePath,
          line: loc.line,
          column: loc.column,
          key: fieldPath,
          message: `Invalid ${fieldPath}: null is not allowed.`,
          fix: `Provide a valid ${field.type} value for ${fieldPath} or omit it.`,
        }),
      );
      continue;
    }

    if (value !== null) {
      if (field.type === 'string' && typeof value !== 'string') {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: fieldPath,
            message: `Invalid ${fieldPath}: expected a string.`,
          }),
        );
        continue;
      }
      if (field.type === 'integer' && !Number.isSafeInteger(value)) {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: fieldPath,
            message: `Invalid ${fieldPath}: expected a safe integer.`,
          }),
        );
        continue;
      }
      if (field.type === 'boolean' && typeof value !== 'boolean') {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: fieldPath,
            message: `Invalid ${fieldPath}: expected a boolean.`,
          }),
        );
        continue;
      }
      if (field.type === 'string[]') {
        if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
          diagnostics.push(
            createDiagnostic({
              code: 'metadata-invalid',
              file: filePath,
              line: loc.line,
              column: loc.column,
              key: fieldPath,
              message: `Invalid ${fieldPath}: expected an array of strings.`,
            }),
          );
          continue;
        }
      }
      if (field.enum && !field.enum.includes(value)) {
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            key: fieldPath,
            message: `Invalid ${fieldPath}: expected one of ${field.enum.join(', ')}.`,
          }),
        );
        continue;
      }
      if (typeof field.validate === 'function') {
        try {
          const checked = field.validate(value, { path: filePath, line: loc.line, column: loc.column });
          const finalVal = checked === undefined ? value : checked;
          setNestedLeaf(result, fieldPath, Array.isArray(finalVal) ? [...finalVal] : finalVal);
          setNestedLeaf(validAuthored, fieldPath, Array.isArray(finalVal) ? [...finalVal] : finalVal);
          continue;
        } catch (err) {
          diagnostics.push(
            createDiagnostic({
              code: 'metadata-invalid',
              file: filePath,
              line: loc.line,
              column: loc.column,
              key: fieldPath,
              message: err.message,
            }),
          );
          continue;
        }
      }
    }

    setNestedLeaf(result, fieldPath, Array.isArray(value) ? [...value] : value);
    setNestedLeaf(validAuthored, fieldPath, Array.isArray(value) ? [...value] : value);
  }

  return { metadata: result, authored: validAuthored, diagnostics: sortDiagnostics(diagnostics) };
}

/**
 * Validate all independent registered metadata fields.
 * Throws SyntaxError with .path, .line, .column, and .diagnostics on any invalid field.
 */
export function validateMetadata(
  input,
  filePath = '<document>',
  lines = {},
  registry = DEFAULT_METADATA_REGISTRY,
) {
  if (!isPlainObject(input)) {
    fail(filePath, 2, 'Expected a metadata object');
  }
  const { metadata, diagnostics } = validateRegisteredFields(input, filePath, lines, registry);
  if (diagnostics.length > 0) {
    const first = diagnostics[0];
    fail(first.file, first.line, first.message, {
      column: first.column,
      code: first.code,
      key: first.key,
      target: first.target,
      fix: first.fix,
      diagnostics,
    });
  }
  return metadata;
}

function collectYamlCommentTokens(yamlDoc) {
  const counts = new Map();
  function record(raw) {
    if (typeof raw !== 'string') return;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
    }
  }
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
      if (!child) {
        snapshot[fullPath] = value && typeof value.toJS === 'function' ? value.toJS(yamlDoc) : value?.value;
      } else if (child.kind === 'container' && isMap(value)) {
        walkMap(value, child, fullPath);
      }
    }
  }

  walkMap(yamlDoc.contents, trie, '');
  return snapshot;
}

function pushAstComments(raw, out) {
  if (typeof raw !== 'string') return;
  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    out.push('#' + line);
  }
}

function collectAstCommentsFromNode(node, out, includeCommentBefore = true) {
  if (!node || typeof node !== 'object') return;
  if (includeCommentBefore) pushAstComments(node.commentBefore, out);
  if (isMap(node)) {
    for (const pair of node.items) {
      collectAstCommentsFromPair(pair, out, true);
    }
  } else if (isSeq(node)) {
    for (const item of node.items) {
      collectAstCommentsFromNode(item, out, true);
    }
  }
  pushAstComments(node.comment, out);
}

function collectAstCommentsFromPair(pair, out, includeOwnKeyCommentBefore = false) {
  if (!pair || typeof pair !== 'object') return;
  if (includeOwnKeyCommentBefore) pushAstComments(pair.key?.commentBefore, out);
  pushAstComments(pair.key?.comment, out);
  collectAstCommentsFromNode(pair.value, out, true);
}

function captureFlowMapDescriptor(source, start, mapNode, prefix) {
  const mapStart = start + mapNode.range[0];
  const mapEnd = start + mapNode.range[1];
  const items = [];
  for (const pair of mapNode.items) {
    const seg = isScalar(pair.key) && typeof pair.key.value === 'string' ? pair.key.value : null;
    const fullPath = seg !== null ? (prefix ? `${prefix}.${seg}` : seg) : null;
    const itemStart = start + pair.key.range[0];
    const itemKeyEnd = start + pair.key.range[1];
    const itemEnd = start + (pair.value?.range?.[1] ?? pair.key.range[1]);
    const astComments = [];
    collectAstCommentsFromPair(pair, astComments, true);
    items.push({
      seg,
      fullPath,
      start: itemStart,
      keyEnd: itemKeyEnd,
      end: itemEnd,
      astComments,
    });
  }
  const mapComments = [];
  pushAstComments(mapNode.comment, mapComments);
  const padInside = mapEnd - mapStart >= 2 && source[mapStart + 1] === ' ';
  return { start: mapStart, end: mapEnd, items, mapComments, padInside };
}

function findLineStart(source, offset) {
  const prev = source.lastIndexOf('\n', Math.max(0, offset - 1));
  return prev + 1;
}

function findLineEnd(source, offset) {
  const next = source.indexOf('\n', offset);
  return next < 0 ? source.length : next + 1;
}

function lineIndentAt(source, offset) {
  const start = findLineStart(source, offset);
  let i = start;
  while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i += 1;
  return source.slice(start, i);
}

/**
 * Read a YAML frontmatter mapping and keep source ranges for mappings, scalars, and sequences.
 */
export function frontmatter(
  source,
  filePath,
  { registry = DEFAULT_METADATA_REGISTRY, collectDiagnostics = false } = {},
) {
  const opening = /^\uFEFF?---\r?\n/.exec(source);
  if (!opening) {
    const diag = createDiagnostic({
      code: 'metadata-invalid',
      file: filePath,
      line: 1,
      column: 1,
      message: 'Start YAML frontmatter with ---',
      fix: 'Add YAML frontmatter delimited by --- at the top of the document.',
    });
    if (!collectDiagnostics) {
      fail(filePath, 1, diag.message, { column: 1, diagnostics: [diag] });
    }
    return {
      metadata: {},
      authored: {},
      lines: {},
      locations: {},
      fields: {},
      diagnostics: [diag],
      end: 0,
      insert: 0,
      flow: false,
      fatal: true,
      registry,
    };
  }

  const start = opening[0].length;
  const close = /^---(?:\r?\n|$)/gm;
  close.lastIndex = start;
  const match = close.exec(source);
  if (!match) {
    const diag = createDiagnostic({
      code: 'metadata-invalid',
      file: filePath,
      line: 1,
      column: 1,
      message: 'Close YAML frontmatter with ---',
      fix: 'Add a closing --- line after the YAML frontmatter.',
    });
    if (!collectDiagnostics) {
      fail(filePath, 1, diag.message, { column: 1, diagnostics: [diag] });
    }
    return {
      metadata: {},
      authored: {},
      lines: {},
      locations: {},
      fields: {},
      diagnostics: [diag],
      end: 0,
      insert: 0,
      flow: false,
      fatal: true,
      registry,
    };
  }

  const yamlSource = source.slice(start, match.index);
  const counter = new LineCounter();
  const yamlDoc = parseYamlDocument(yamlSource, { lineCounter: counter, intAsBigInt: true });
  const locOf = (offset) => {
    const pos = counter.linePos(Math.max(0, offset ?? 0));
    return { line: pos.line + 1, column: pos.col };
  };

  const syntaxDiagnostics = [];
  for (const err of [...yamlDoc.errors, ...yamlDoc.warnings]) {
    const loc = locOf(err.pos?.[0] ?? 0);
    syntaxDiagnostics.push(
      createDiagnostic({
        code: 'metadata-invalid',
        file: filePath,
        line: loc.line,
        column: loc.column,
        message: err.message.split('\n')[0],
        fix: 'Fix the YAML syntax error in frontmatter.',
      }),
    );
  }

  if (syntaxDiagnostics.length > 0) {
    const sorted = sortDiagnostics(syntaxDiagnostics);
    if (!collectDiagnostics) {
      const first = sorted[0];
      fail(first.file, first.line, first.message, { column: first.column, diagnostics: sorted });
    }
    return {
      metadata: {},
      authored: {},
      lines: {},
      locations: {},
      fields: {},
      diagnostics: sorted,
      end: close.lastIndex,
      insert: match.index,
      flow: false,
      fatal: true,
      registry,
    };
  }

  if (!isMap(yamlDoc.contents)) {
    const diag = createDiagnostic({
      code: 'metadata-invalid',
      file: filePath,
      line: 2,
      column: 1,
      message: 'Expected a YAML mapping with a title',
      fix: 'Provide key-value YAML pairs in frontmatter (at minimum "title").',
    });
    const sorted = sortDiagnostics([...syntaxDiagnostics, diag]);
    if (!collectDiagnostics) {
      const first = sorted[0];
      fail(first.file, first.line, first.message, { column: first.column, diagnostics: sorted });
    }
    return {
      metadata: {},
      authored: {},
      lines: {},
      locations: {},
      fields: {},
      diagnostics: sorted,
      end: close.lastIndex,
      insert: match.index,
      flow: false,
      fatal: true,
      registry,
    };
  }

  // Reject YAML aliases (*alias), anchors (&anchor), and tags (!!str) while allowing the "aliases" key.
  visit(yamlDoc, (_, node) => {
    if (isAlias(node) || node?.tag || node?.anchor) {
      const loc = locOf(node.range?.[0] ?? 0);
      syntaxDiagnostics.push(
        createDiagnostic({
          code: 'metadata-invalid',
          file: filePath,
          line: loc.line,
          column: loc.column,
          message: 'Remove YAML tags, anchors and aliases',
          fix: 'Use plain YAML scalars, mappings, and lists without tags, anchors, or *aliases.',
        }),
      );
    }
  });

  const trie = buildRegistryTrie(registry);
  const lines = {};
  const locations = {};
  const fields = {};
  const containers = {};
  const rawInput = {};
  const structuralDiagnostics = [...syntaxDiagnostics];

  function extractScalarValue(node, fieldDef) {
    if (fieldDef.type === 'integer' && typeof node.value === 'bigint') {
      if (
        node.value < BigInt(Number.MIN_SAFE_INTEGER) ||
        node.value > BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        return Number(node.value); // unsafe integer -> fails Number.isSafeInteger
      }
      return Number(node.value);
    }
    return node.value;
  }

  function walkMap(mapNode, trieNode, prefix, parentContainerPath) {
    let opaqueCount = 0;
    const childKeys = [];
    for (const pair of mapNode.items) {
      const { key, value } = pair;
      if (!isScalar(key) || typeof key.value !== 'string') {
        const loc = locOf(key?.range?.[0] ?? 0);
        structuralDiagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: loc.line,
            column: loc.column,
            message: 'Use string metadata keys',
            fix: 'Use plain string keys in YAML frontmatter.',
          }),
        );
        continue;
      }

      const seg = key.value;
      const fullPath = prefix ? `${prefix}.${seg}` : seg;
      const child = trieNode.children.get(seg);
      childKeys.push({ seg, fullPath, key, value, registered: Boolean(child) });

      if (!child) {
        opaqueCount += 1;
        continue;
      }

      const keyLoc = locOf(key.range[0]);
      lines[fullPath] = keyLoc.line;
      locations[fullPath] = keyLoc;

      if (child.kind === 'container') {
        const valRange = value?.range ?? [key.range[1], key.range[1], key.range[1]];
        const isFlow = Boolean(value?.flow);
        const pairComments = [];
        collectAstCommentsFromPair(pair, pairComments, false);
        const containerInfo = {
          kind: 'map',
          path: fullPath,
          parentPath: parentContainerPath,
          key: start + key.range[0],
          keyEnd: start + key.range[1],
          start: start + valRange[0],
          end: start + valRange[1],
          nodeEnd: start + (valRange[2] ?? valRange[1]),
          flow: isFlow,
          flowMap: isFlow && isMap(value) ? captureFlowMapDescriptor(source, start, value, fullPath) : null,
          insert: isFlow ? start + valRange[1] - 1 : findLineEnd(source, start + valRange[1]),
          indent: lineIndentAt(source, start + key.range[0]),
          childIndent: null,
          opaqueCount: 0,
          itemCount: isMap(value) ? value.items.length : 0,
          isEmptyMap: isMap(value) && value.items.length === 0,
          astComments: pairComments,
        };
        fields[fullPath] = containerInfo;
        containers[fullPath] = containerInfo;

        if (!isMap(value)) {
          setNestedLeaf(
            rawInput,
            fullPath,
            value && typeof value.toJS === 'function' ? value.toJS(yamlDoc) : value?.value ?? null,
          );
          continue;
        }

        if (!isFlow && value.items.length > 0 && value.items[0].key?.range) {
          containerInfo.childIndent = lineIndentAt(source, start + value.items[0].key.range[0]);
          const lastItem = value.items[value.items.length - 1];
          const lastValEnd = lastItem.value?.range?.[1] ?? lastItem.key.range[1];
          containerInfo.insert = findLineEnd(source, start + lastValEnd);
        }

        containerInfo.opaqueCount = walkMap(value, child, fullPath, fullPath);
        continue;
      }

      // Registered leaf field
      const fieldDef = child.field;
      const valRange = value?.range ?? [key.range[1], key.range[1], key.range[1]];
      const leafComments = [];
      collectAstCommentsFromPair(pair, leafComments, false);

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
            astComments: leafComments,
          };
          const rawVal = value && typeof value.toJS === 'function' ? value.toJS(yamlDoc) : value?.value;
          setNestedLeaf(rawInput, fullPath, rawVal);
          continue;
        }

        const seqItems = [];
        const rawArr = [];
        const seqStartOffset = start + valRange[0];
        for (let i = 0; i < value.items.length; i += 1) {
          const item = value.items[i];
          const itemKey = `${fullPath}[${i}]`;
          const itemRange = item?.range ?? [valRange[0], valRange[0], valRange[0]];
          const itemLoc = locOf(itemRange[0]);
          lines[itemKey] = itemLoc.line;
          locations[itemKey] = itemLoc;

          const scalarItem = isScalar(item);
          const rawItemVal = scalarItem
            ? item.value
            : item && typeof item.toJS === 'function'
              ? item.toJS(yamlDoc)
              : undefined;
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
          const itemAstComments = [];
          if (itemEntryStart < itemLineStart) {
            for (const c of extractCommentsFromSlice(source.slice(itemEntryStart, itemLineStart))) {
              itemAstComments.push(c);
            }
          }
          collectAstCommentsFromNode(item, itemAstComments, false);

          seqItems.push({
            start: itemStartAbs,
            end: itemEndAbs,
            entryStart: itemEntryStart,
            lineStart: itemLineStart,
            lineEnd: findLineEnd(source, itemEndAbs),
            type: item?.type,
            rawValue: rawItemVal,
            normalizedValue: normVal,
            isScalar: scalarItem,
            astComments: itemAstComments,
          });
        }

        const keyComments = [];
        pushAstComments(pair.key?.comment, keyComments);
        pushAstComments(value.commentBefore, keyComments);

        fields[fullPath] = {
          kind: 'seq',
          parentPath: parentContainerPath,
          key: start + key.range[0],
          keyEnd: start + key.range[1],
          start: seqStartOffset,
          end: start + valRange[1],
          flow: Boolean(value.flow),
          items: seqItems,
          astComments: leafComments,
          keyComments,
        };
        setNestedLeaf(rawInput, fullPath, rawArr);
        continue;
      }

      // Scalar registered leaf
      fields[fullPath] = {
        kind: 'scalar',
        parentPath: parentContainerPath,
        key: start + key.range[0],
        keyEnd: start + key.range[1],
        start: start + valRange[0],
        end: start + valRange[1],
        type: value?.type,
        astComments: leafComments,
      };

      if (!isScalar(value)) {
        structuralDiagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            file: filePath,
            line: keyLoc.line,
            column: keyLoc.column,
            key: fullPath,
            message: `Expected a scalar for ${fullPath}`,
            fix: `Provide a single ${fieldDef.type} value for ${fullPath}.`,
          }),
        );
        const rawVal = value && typeof value.toJS === 'function' ? value.toJS(yamlDoc) : value?.value;
        setNestedLeaf(rawInput, fullPath, rawVal);
      } else {
        setNestedLeaf(rawInput, fullPath, extractScalarValue(value, fieldDef));
      }
    }
    return opaqueCount;
  }

  walkMap(yamlDoc.contents, trie, '', null);

  // Validate fields (only skip leaf validation for keys that already failed non-scalar structural check
  // so we don't duplicate an error for the exact same key)
  const structuralKeys = new Set(structuralDiagnostics.map((d) => d.key).filter(Boolean));
  const validationInput = structuredClone(rawInput);
  for (const k of structuralKeys) {
    if (registry.has(k)) {
      deleteNestedLeaf(validationInput, k);
    }
  }
  const { metadata, authored: validAuthored, diagnostics: fieldDiagnostics } = validateRegisteredFields(
    validationInput,
    filePath,
    locations,
    registry,
  );
  // Don't report "missing required title" if title already had a structural non-scalar error
  const filteredFieldDiagnostics = fieldDiagnostics.filter(
    (d) => !(d.key && structuralKeys.has(d.key)),
  );

  const allDiagnostics = dedupeDiagnostics([...structuralDiagnostics, ...filteredFieldDiagnostics]);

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
        // Overlay normalized valid values onto rawInput while retaining invalid raw registered values
        for (const field of registry.values()) {
          const valid = getNestedLeaf(validAuthored, field.path);
          if (valid.found) {
            setNestedLeaf(merged, field.path, Array.isArray(valid.value) ? [...valid.value] : valid.value);
          }
        }
        return merged;
      })()
    : validAuthored;

  return {
    metadata,
    authored,
    lines,
    locations,
    fields,
    containers,
    diagnostics: allDiagnostics,
    start,
    closeStart: match.index,
    end: close.lastIndex,
    insert: yamlDoc.contents.flow ? start + yamlDoc.contents.range[1] - 1 : match.index,
    flow: Boolean(yamlDoc.contents.flow),
    rootFlow: yamlDoc.contents.flow ? captureFlowMapDescriptor(source, start, yamlDoc.contents, '') : null,
    registry,
    _comments: collectYamlCommentTokens(yamlDoc),
    _opaque: collectOpaqueSnapshot(yamlDoc, trie),
  };
}

/**
 * Extract authored local image asset references (featuredImage and seo.image) with 1-based locations.
 *
 * @param {object} doc Parsed document or scan record
 * @returns {Array<{ field: 'featuredImage' | 'seo.image', rawPath: string, line: number, column: number }>}
 */
export function extractMetadataAssets(doc) {
  const target = doc?.parsedDocument ?? doc;
  const authored = target?.authored ?? target?.header?.authored ?? target?.metadata ?? {};
  const assets = [];

  for (const field of ['featuredImage', 'seo.image']) {
    const { found, value } = getNestedLeaf(authored, field);
    if (!found || value === undefined || value === null) continue;
    if (typeof value !== 'string') continue;
    const loc = metadataLocation(target, field);
    assets.push({
      field,
      rawPath: value,
      line: loc.line,
      column: loc.column,
    });
  }

  return assets;
}

function resolveDocsRelativeEntryPath(doc, config) {
  if (typeof doc?.relPath === 'string' && doc.relPath.length > 0) {
    return doc.relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  }
  const filePath = doc?.absPath ?? doc?.parsedDocument?.path ?? doc?.path ?? null;
  if (!filePath || typeof filePath !== 'string') return null;

  if (config?.paths?.docs) {
    const absFile = path.resolve(filePath);
    const absDocs = path.resolve(config.paths.docs);
    const rel = path.relative(absDocs, absFile);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join('/');
    }
  }
  if (config?.relativePaths?.docs) {
    const prefix = `${config.relativePaths.docs.replace(/\/+$/, '')}/`;
    const posixPath = filePath.replace(/\\/g, '/');
    if (posixPath.startsWith(prefix)) {
      return posixPath.slice(prefix.length);
    }
  }
  return null;
}

/**
 * Non-throwing metadata validator covering parse/field diagnostics, reserved output paths for aliases,
 * and on-disk local asset resolution for authored featuredImage and seo.image.
 *
 * @param {object} doc Parsed document or scan record
 * @param {object} config Validated Gutendocs config
 * @returns {Array<object>} Deduplicated, deterministically sorted Diagnostic[]
 */
export function validateMetadataDiagnostics(doc, config) {
  const parsed = doc?.parsedDocument ?? doc;
  const file = doc?.absPath ?? parsed?.path ?? doc?.path ?? '<document>';
  const diagnostics = [];

  // 1. Existing parse / field diagnostics
  const existing = parsed?.diagnostics ?? parsed?.header?.diagnostics ?? [];
  for (const diag of existing) {
    diagnostics.push(createDiagnostic(diag));
  }

  // 2. Reserved-output-path validation for aliases using getReservedOutputPaths(config)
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
        diagnostics.push(
          createDiagnostic({
            code: 'metadata-invalid',
            severity: 'error',
            file,
            line: loc.line,
            column: loc.column,
            key,
            target: alias,
            message: err.message,
            fix: err.fix ?? 'Choose a non-reserved site-root-relative alias route.',
          }),
        );
      }
    }
  }

  // 3. Local file asset checks for authored featuredImage and seo.image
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
            severity: 'error',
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
  if (type === 'QUOTE_SINGLE' && !/[\r\n]/.test(value)) {
    return "'" + value.replaceAll("'", "''") + "'";
  }
  const plainSafe =
    type !== 'QUOTE_DOUBLE' &&
    value.length > 0 &&
    value.trim() === value &&
    !/[\r\n\t\0]/.test(value) &&
    !/^(?:null|true|false|~)$/i.test(value) &&
    !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) &&
    !/^0[xXoObB]/.test(value) &&
    !value.includes(': ') &&
    !value.includes(' #') &&
    !value.endsWith(':') &&
    (!inFlow || !/[,[\]{}]/.test(value)) &&
    (/^(?:[./]{1,2}\/)?[\p{L}\p{N}_][\p{L}\p{N}_ /.-]*$/u.test(value) ||
      /^\/[\p{L}\p{N}_/.-]*$/u.test(value));

  if (plainSafe) return value;
  return JSON.stringify(value);
}

function deepEqualValues(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => item === b[i]);
  }
  return false;
}

/**
 * Extract comment fragments (including leading '#') from removed YAML lines without matching '#' inside quotes.
 */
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
  const text = comments.map((c) => indent + c + eol).join('');
  return { start, end: stop, text };
}

function buildScalarUpdatePatch(source, field, value, eol, inFlow) {
  const text = scalar(value, field.type, inFlow);
  const old = source.slice(field.start, field.end);
  const prefix = old === '' && source[field.start - 1] === ':' ? ' ' : '';
  const comment = old.match(/^[|>][+0-9-]*([ \t]+#[^\r\n]*)/)?.[1] ?? '';
  const space = !old && source[field.end] === '#' ? ' ' : '';
  return {
    start: field.start,
    end: field.end,
    text: prefix + text + space + comment + (old.endsWith('\n') ? eol : ''),
  };
}

function buildSequenceUpdatePatch(source, field, nextArr, eol, inFlowParent) {
  // Flow sequence (e.g. aliases: [/a/, /b/] or aliases: [])
  if (field.flow || inFlowParent) {
    const oldPool = new Map();
    for (const item of field.items) {
      if (!oldPool.has(item.normalizedValue)) oldPool.set(item.normalizedValue, []);
      oldPool.get(item.normalizedValue).push(source.slice(item.start, item.end));
    }
    const rendered = nextArr.map((val) => {
      const bucket = oldPool.get(val);
      if (bucket && bucket.length > 0) return bucket.shift();
      return scalar(val, null, true);
    });
    const innerComments = extractCommentsFromSlice(source.slice(field.start, field.end));
    if (innerComments.length > 0) {
      // Preserve comments inside multiline flow sequence
      const indent = lineIndentAt(source, field.key);
      const commentLines = innerComments.map((c) => `${indent}  ${c}${eol}`).join('');
      const itemsText = rendered.map((r) => `${indent}  ${r},`).join(eol);
      return {
        start: field.start,
        end: field.end,
        text: rendered.length === 0 ? `[${eol}${commentLines}${indent}]` : `[${eol}${commentLines}${itemsText}${eol}${indent}]`,
      };
    }
    return {
      start: field.start,
      end: field.end,
      text: `[${rendered.join(', ')}]`,
    };
  }

  // Block sequence (e.g. aliases:\n  - /a/\n  - /b/\n or aliases:\n  -\n    /a/\n)
  const keyIndent = lineIndentAt(source, field.key);
  const firstItem = field.items[0];
  const firstRawPrefix = firstItem ? source.slice(firstItem.lineStart, firstItem.start) : '';
  const hasInlineDash = /-\s*$/.test(firstRawPrefix);
  const itemIndent = hasInlineDash
    ? firstRawPrefix.replace(/-\s*$/, '')
    : firstItem && firstItem.entryStart < firstItem.lineStart
      ? lineIndentAt(source, firstItem.entryStart)
      : `${keyIndent}  `;
  const dashPrefix = hasInlineDash ? firstRawPrefix.slice(itemIndent.length) : '- ';

  if (nextArr.length === 0) {
    // Replace block items with explicit empty flow array `[]` while preserving comments
    const keyLineEnd = findLineEnd(source, field.keyEnd);
    const keyComments = Array.isArray(field.keyComments) ? field.keyComments : [];
    const itemsStart = firstItem ? firstItem.entryStart : keyLineEnd;
    const itemsEnd = field.items.length > 0 ? field.items[field.items.length - 1].lineEnd : keyLineEnd;
    const itemComments = [];
    for (let i = 0; i < field.items.length; i += 1) {
      if (i > 0) {
        const gap = source.slice(field.items[i - 1].lineEnd, field.items[i].entryStart);
        for (const c of extractCommentsFromSlice(gap)) itemComments.push(c);
      }
      for (const c of field.items[i].astComments ?? []) itemComments.push(c);
    }
    const trailingComment = keyComments.length > 0 ? ` ${keyComments[0]}` : '';
    const extraKeyComments = keyComments.slice(1).map((c) => `${keyIndent}${c}${eol}`).join('');
    const extraComments = itemComments.map((c) => `${keyIndent}${c}${eol}`).join('');
    return {
      start: field.keyEnd,
      end: Math.max(keyLineEnd, itemsEnd),
      text: `: []${trailingComment}${eol}${extraKeyComments}${extraComments}`,
    };
  }

  const oldVals = field.items.map((it) => it.normalizedValue);

  // Fast path 1: pure append (existing items untouched verbatim!)
  if (
    field.items.length > 0 &&
    nextArr.length > oldVals.length &&
    oldVals.every((v, idx) => v === nextArr[idx])
  ) {
    const insertAt = field.items[field.items.length - 1].lineEnd;
    const prefixEol = insertAt > 0 && source[insertAt - 1] !== '\n' ? eol : '';
    const added = nextArr
      .slice(oldVals.length)
      .map((val) => `${itemIndent}${dashPrefix}${scalar(val, null, false)}${eol}`)
      .join('');
    return { start: insertAt, end: insertAt, text: prefixEol + added };
  }

  // Fast path 2: pure subsequence deletion (untouched items & standalone comments between them untouched!)
  if (field.items.length > 0 && nextArr.length < oldVals.length) {
    let ni = 0;
    const keepIndices = new Set();
    for (let oi = 0; oi < oldVals.length && ni < nextArr.length; oi += 1) {
      if (oldVals[oi] === nextArr[ni]) {
        keepIndices.add(oi);
        ni += 1;
      }
    }
    if (ni === nextArr.length) {
      const removalPatches = [];
      for (let oi = 0; oi < field.items.length; oi += 1) {
        if (keepIndices.has(oi)) continue;
        const item = field.items[oi];
        const lineComments = Array.isArray(item.astComments)
          ? item.astComments
          : extractCommentsFromSlice(source.slice(item.entryStart, item.lineEnd));
        const kept = lineComments.map((c) => `${itemIndent}${c}${eol}`).join('');
        removalPatches.push({ start: item.entryStart, end: item.lineEnd, text: kept });
      }
      return removalPatches;
    }
  }

  // General case: value-based matching preserving untouched item lines & standalone comments
  if (field.items.length === 0) {
    const keyLineEnd = findLineEnd(source, field.keyEnd);
    const added = nextArr.map((val) => `${itemIndent}${dashPrefix}${scalar(val, null, false)}${eol}`).join('');
    return { start: keyLineEnd, end: keyLineEnd, text: added };
  }

  const blockStart = field.items[0].entryStart;
  const blockEnd = field.items[field.items.length - 1].lineEnd;

  // Collect standalone comment lines sitting strictly between existing item lines
  const standaloneComments = [];
  for (let i = 0; i < field.items.length - 1; i += 1) {
    const gap = source.slice(field.items[i].lineEnd, field.items[i + 1].entryStart);
    for (const c of extractCommentsFromSlice(gap)) {
      standaloneComments.push(`${itemIndent}${c}${eol}`);
    }
  }

  const pool = new Map();
  for (const item of field.items) {
    if (!pool.has(item.normalizedValue)) pool.set(item.normalizedValue, []);
    pool.get(item.normalizedValue).push(item);
  }

  const usedItems = new Set();
  const outLines = [];
  for (const val of nextArr) {
    const bucket = pool.get(val);
    if (bucket && bucket.length > 0) {
      const matched = bucket.shift();
      usedItems.add(matched);
      let line = source.slice(matched.entryStart, matched.lineEnd);
      if (!line.endsWith('\n')) line += eol;
      outLines.push(line);
    } else {
      outLines.push(`${itemIndent}${dashPrefix}${scalar(val, null, false)}${eol}`);
    }
  }

  // Preserve inline comments from any removed items
  const removedComments = [];
  for (const item of field.items) {
    if (usedItems.has(item)) continue;
    const itemComments = Array.isArray(item.astComments)
      ? item.astComments
      : extractCommentsFromSlice(source.slice(item.entryStart, item.lineEnd));
    for (const c of itemComments) {
      removedComments.push(`${itemIndent}${c}${eol}`);
    }
  }

  return {
    start: blockStart,
    end: blockEnd,
    text: outLines.join('') + standaloneComments.join('') + removedComments.join(''),
  };
}

function buildAdditionTree(additions) {
  const root = new Map();
  for (const { relPath, value, isSeq: seq } of additions) {
    const segments = relPath.split('.');
    let node = root;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      if (!node.has(seg)) {
        node.set(seg, { kind: 'container', children: new Map() });
      }
      node = node.get(seg).children;
    }
    node.set(segments[segments.length - 1], { kind: 'leaf', value, isSeq: seq });
  }
  return root;
}

function formatBlockAdditionTree(tree, baseIndent, eol) {
  const lines = [];
  for (const [key, entry] of tree.entries()) {
    if (entry.kind === 'container') {
      lines.push(`${baseIndent}${key}:${eol}`);
      lines.push(formatBlockAdditionTree(entry.children, `${baseIndent}  `, eol));
    } else if (entry.isSeq) {
      if (entry.value.length === 0) {
        lines.push(`${baseIndent}${key}: []${eol}`);
      } else {
        lines.push(`${baseIndent}${key}:${eol}`);
        for (const v of entry.value) {
          lines.push(`${baseIndent}  - ${scalar(v, null, false)}${eol}`);
        }
      }
    } else {
      lines.push(`${baseIndent}${key}: ${scalar(entry.value, null, false)}${eol}`);
    }
  }
  return lines.join('');
}

function formatFlowAdditionEntries(tree) {
  const entries = [];
  for (const [key, entry] of tree.entries()) {
    if (entry.kind === 'container') {
      const inner = formatFlowAdditionEntries(entry.children);
      entries.push(`${key}: {${inner.join(', ')}}`);
    } else if (entry.isSeq) {
      entries.push(`${key}: [${entry.value.map((v) => scalar(v, null, true)).join(', ')}]`);
    } else {
      entries.push(`${key}: ${scalar(entry.value, null, true)}`);
    }
  }
  return entries;
}

function isInsideAnyContainer(targetPath, containerSet) {
  if (!targetPath) return false;
  for (const container of containerSet) {
    if (targetPath === container || targetPath.startsWith(`${container}.`)) {
      return true;
    }
  }
  return false;
}

function isStrictDescendantOfAny(targetPath, containerSet) {
  if (!targetPath) return false;
  for (const container of containerSet) {
    if (targetPath.startsWith(`${container}.`)) {
      return true;
    }
  }
  return false;
}

function verifyFrontmatterIntegrity(doc, patchedHeaderSource, nextAuthored, registry) {
  const fakeDoc = patchedHeaderSource + '\n';
  const reparsed = frontmatter(fakeDoc, doc.path ?? '<document>', { registry });

  // 1. Verify authored registered leaves match nextAuthored (ignoring non-authored omitted defaults)
  for (const field of registry.values()) {
    const expected = getNestedLeaf(nextAuthored, field.path);
    const actual = getNestedLeaf(reparsed.authored, field.path);
    const expectPresent =
      expected.found &&
      expected.value !== undefined &&
      !(
        (field.path === 'order' || field.path === 'status') &&
        !doc.header.fields[field.path] &&
        !getNestedLeaf(doc.authored ?? {}, field.path).found &&
        expected.value === field.defaultValue
      );

    if (expectPresent !== actual.found) {
      fail(
        doc.path ?? '<document>',
        1,
        `Frontmatter patch verification failed for "${field.path}"`,
      );
    }
    if (expectPresent && !deepEqualValues(expected.value, actual.value)) {
      fail(
        doc.path ?? '<document>',
        1,
        `Frontmatter patch verification mismatch for "${field.path}"`,
      );
    }
  }

  // 2. Verify opaque unknown keys survived untouched (top-level AND nested)
  if (doc.header._opaque) {
    const stringifyOpaque = (val) =>
      JSON.stringify(val, (_, v) => (typeof v === 'bigint' ? `bigint:${v.toString()}` : v));
    if (stringifyOpaque(reparsed._opaque) !== stringifyOpaque(doc.header._opaque)) {
      fail(
        doc.path ?? '<document>',
        1,
        'Frontmatter patch aborted: unknown YAML keys would be modified or lost',
      );
    }
  }

  // 3. Verify no comments were lost
  if (doc.header._comments) {
    for (const [commentText, beforeCount] of doc.header._comments.entries()) {
      const afterCount = reparsed._comments.get(commentText) ?? 0;
      if (afterCount < beforeCount) {
        fail(
          doc.path ?? '<document>',
          1,
          'Frontmatter patch aborted: YAML comments would be lost',
        );
      }
    }
  }
}

/**
 * Surgically patch YAML frontmatter bytes to match `nextAuthored` (the complete next explicit
 * registered authored tree), preserving untouched sibling bytes, unknown keys, comments, quoting,
 * BOM, and CRLF/LF. Fails closed if comments or opaque unknown keys would be lost.
 */
export function patchMetadata(doc, nextAuthored) {
  const { source, header, eol } = doc;
  const registry = header.registry ?? DEFAULT_METADATA_REGISTRY;
  const currentAuthored = doc.authored ?? header.authored ?? {};
  const containers = header.containers ?? {};

  // 1. Determine which existing containers should be pruned (outermost first).
  //    Only prune an empty container if a registered leaf inside it was actually present before
  //    (so an untouched empty `seo: {}` stays byte-identical on no-op).
  const containersToPrune = new Set();
  const sortedContainerEntries = Object.entries(containers).sort(
    ([a], [b]) => a.split('.').length - b.split('.').length,
  );
  for (const [containerPath, containerInfo] of sortedContainerEntries) {
    if (isStrictDescendantOfAny(containerPath, containersToPrune)) {
      continue;
    }
    let previousLeaves = 0;
    let remainingLeaves = 0;
    for (const field of registry.values()) {
      if (!field.path.startsWith(`${containerPath}.`)) continue;
      const prev = getNestedLeaf(currentAuthored, field.path);
      if (prev.found && prev.value !== undefined) previousLeaves += 1;
      const next = getNestedLeaf(nextAuthored, field.path);
      if (next.found && next.value !== undefined) remainingLeaves += 1;
    }
    if (
      remainingLeaves === 0 &&
      previousLeaves > 0 &&
      containerInfo.itemCount > 0 &&
      containerInfo.opaqueCount === 0
    ) {
      containersToPrune.add(containerPath);
    }
  }

  // 2. Classify every registered leaf field as removed, updated, or added.
  const removedLeaves = new Set();
  const updatedLeaves = new Map(); // fieldPath -> { field, value, isSeq }
  const addedLeaves = []; // { fieldPath, value, isSeq }

  for (const field of registry.values()) {
    const fieldPath = field.path;
    const isSeqField = field.type === 'string[]';

    if (isStrictDescendantOfAny(fieldPath, containersToPrune)) {
      continue;
    }

    const existingField = header.fields[fieldPath];
    const prev = getNestedLeaf(currentAuthored, fieldPath);
    const next = getNestedLeaf(nextAuthored, fieldPath);

    // Never materialize omitted v1 defaults (order: 0, status: publish) when unchanged
    const shouldExist =
      next.found &&
      next.value !== undefined &&
      !(
        (fieldPath === 'order' || fieldPath === 'status') &&
        !existingField &&
        !prev.found &&
        next.value === field.defaultValue
      );

    if (!shouldExist) {
      if (existingField) {
        removedLeaves.add(fieldPath);
      }
      continue;
    }

    if (existingField && prev.found && deepEqualValues(prev.value, next.value)) {
      continue;
    }

    if (existingField) {
      updatedLeaves.set(fieldPath, { field: existingField, value: next.value, isSeq: isSeqField });
    } else {
      addedLeaves.push({ fieldPath, value: next.value, isSeq: isSeqField });
    }
  }

  const hasAnyChange =
    containersToPrune.size > 0 ||
    removedLeaves.size > 0 ||
    updatedLeaves.size > 0 ||
    addedLeaves.length > 0;

  if (!hasAnyChange) {
    return source.slice(0, header.end);
  }

  // 3. Group newly added leaves under their deepest existing non-pruned ancestor container (or null for root).
  const additionsByAnchor = new Map(); // containerPath | null -> [{ relPath, value, isSeq }]
  for (const item of addedLeaves) {
    const parts = item.fieldPath.split('.');
    let anchor = null;
    for (let len = parts.length - 1; len >= 1; len -= 1) {
      const candidate = parts.slice(0, len).join('.');
      if (containers[candidate] && !isInsideAnyContainer(candidate, containersToPrune)) {
        anchor = candidate;
        break;
      }
    }
    const relPath = anchor ? item.fieldPath.slice(anchor.length + 1) : item.fieldPath;
    if (!additionsByAnchor.has(anchor)) {
      additionsByAnchor.set(anchor, []);
    }
    additionsByAnchor.get(anchor).push({ relPath, value: item.value, isSeq: item.isSeq });
  }

  // Track which existing flow containers have any modification inside them.
  const modifiedFlowContainers = new Set();
  function markFlowAncestors(targetPath) {
    if (!targetPath) return;
    const parts = targetPath.split('.');
    for (let len = parts.length; len >= 1; len -= 1) {
      const candidate = parts.slice(0, len).join('.');
      const info = containers[candidate];
      if (info && info.flow && info.flowMap && !isInsideAnyContainer(candidate, containersToPrune)) {
        modifiedFlowContainers.add(candidate);
      }
    }
  }
  for (const pruned of containersToPrune) {
    const dot = pruned.lastIndexOf('.');
    if (dot >= 0) markFlowAncestors(pruned.slice(0, dot));
  }
  for (const removed of removedLeaves) {
    const dot = removed.lastIndexOf('.');
    if (dot >= 0) markFlowAncestors(removed.slice(0, dot));
  }
  for (const updated of updatedLeaves.keys()) {
    const dot = updated.lastIndexOf('.');
    if (dot >= 0) markFlowAncestors(updated.slice(0, dot));
  }
  for (const anchor of additionsByAnchor.keys()) {
    if (anchor) markFlowAncestors(anchor);
  }

  // Helper to rebuild any modified flow map once from surviving raw slices + updated/added entries.
  function renderFlowMap(flowMap, containerPath) {
    const entries = [];
    const preservedComments = [...flowMap.mapComments];

    for (const item of flowMap.items) {
      const fullPath = item.fullPath;
      if (fullPath && containersToPrune.has(fullPath)) {
        preservedComments.push(...item.astComments);
        continue;
      }
      if (fullPath && removedLeaves.has(fullPath)) {
        preservedComments.push(...item.astComments);
        continue;
      }
      if (fullPath && modifiedFlowContainers.has(fullPath)) {
        const childInfo = containers[fullPath];
        const keyRaw = source.slice(item.start, item.keyEnd);
        entries.push(`${keyRaw}: ${renderFlowMap(childInfo.flowMap, fullPath)}`);
        continue;
      }
      if (fullPath && updatedLeaves.has(fullPath)) {
        const upd = updatedLeaves.get(fullPath);
        const keyRaw = source.slice(item.start, item.keyEnd);
        if (upd.isSeq) {
          const seqPatch = buildSequenceUpdatePatch(source, upd.field, upd.value, eol, true);
          entries.push(`${keyRaw}: ${seqPatch.text}`);
        } else {
          entries.push(`${keyRaw}: ${scalar(upd.value, upd.field.type, true)}`);
        }
        continue;
      }
      entries.push(source.slice(item.start, item.end));
    }

    const anchoredAdditions = additionsByAnchor.get(containerPath);
    if (anchoredAdditions && anchoredAdditions.length > 0) {
      const tree = buildAdditionTree(anchoredAdditions);
      entries.push(...formatFlowAdditionEntries(tree));
    }

    if (preservedComments.length > 0) {
      const indent = lineIndentAt(source, flowMap.start);
      const commentBlock = preservedComments.map((c) => `${indent}  ${c}${eol}`).join('');
      const bodyBlock = entries.map((entry) => `${indent}  ${entry},${eol}`).join('');
      return `{${eol}${commentBlock}${bodyBlock}${indent}}`;
    }

    if (entries.length === 0) {
      return '{}';
    }
    return flowMap.padInside ? `{ ${entries.join(', ')} }` : `{${entries.join(', ')}}`;
  }

  const patches = [];

  if (header.flow && header.rootFlow) {
    // Rebuild the entire flow root map once -> zero overlapping comma/brace patches.
    patches.push({
      start: header.rootFlow.start,
      end: header.rootFlow.end,
      text: renderFlowMap(header.rootFlow, null),
    });
  } else {
    // Outermost modified flow containers (not nested inside another modified flow container)
    const topModifiedFlowContainers = new Set();
    for (const flowPath of modifiedFlowContainers) {
      if (!isStrictDescendantOfAny(flowPath, modifiedFlowContainers)) {
        topModifiedFlowContainers.add(flowPath);
        const info = containers[flowPath];
        patches.push({
          start: info.flowMap.start,
          end: info.flowMap.end,
          text: renderFlowMap(info.flowMap, flowPath),
        });
      }
    }

    // Pruned block containers not inside a rebuilt flow container
    for (const containerPath of containersToPrune) {
      if (isStrictDescendantOfAny(containerPath, topModifiedFlowContainers)) continue;
      const containerInfo = containers[containerPath];
      patches.push(
        buildBlockRemovalPatch(
          source,
          containerInfo.key,
          containerInfo.end,
          eol,
          containerInfo.astComments,
        ),
      );
    }

    // Removed block leaves not inside a rebuilt flow container
    for (const fieldPath of removedLeaves) {
      if (isStrictDescendantOfAny(fieldPath, topModifiedFlowContainers)) continue;
      const existingField = header.fields[fieldPath];
      patches.push(
        buildBlockRemovalPatch(
          source,
          existingField.key,
          existingField.end,
          eol,
          existingField.astComments,
        ),
      );
    }

    // Updated block leaves not inside a rebuilt flow container
    for (const [fieldPath, upd] of updatedLeaves.entries()) {
      if (isStrictDescendantOfAny(fieldPath, topModifiedFlowContainers)) continue;
      if (upd.isSeq) {
        const seqPatch = buildSequenceUpdatePatch(source, upd.field, upd.value, eol, false);
        if (Array.isArray(seqPatch)) {
          patches.push(...seqPatch);
        } else {
          patches.push(seqPatch);
        }
      } else {
        patches.push(buildScalarUpdatePatch(source, upd.field, upd.value, eol, false));
      }
    }

    // Additions anchored at block containers or root (skip those already rendered inside a rebuilt flow container).
    // Order deepest nested containers first and root (null) last so that when a container's insert offset equals
    // header.insert (container is the last key before `---`), nested keys are placed inside the container BEFORE
    // any newly appended top-level keys.
    const orderedAnchors = [...additionsByAnchor.entries()].sort(([a], [b]) => {
      if (a === b) return 0;
      if (a === null) return 1;
      if (b === null) return -1;
      return b.split('.').length - a.split('.').length;
    });
    for (const [anchor, additions] of orderedAnchors) {
      if (anchor && isInsideAnyContainer(anchor, topModifiedFlowContainers)) continue;
      const tree = buildAdditionTree(additions);
      if (anchor) {
        const containerInfo = containers[anchor];
        const indent = containerInfo.childIndent ?? `${containerInfo.indent}  `;
        patches.push({
          start: containerInfo.insert,
          end: containerInfo.insert,
          text: formatBlockAdditionTree(tree, indent, eol),
        });
      } else {
        patches.push({
          start: header.insert,
          end: header.insert,
          text: formatBlockAdditionTree(tree, '', eol),
        });
      }
    }
  }

  if (patches.length === 0) {
    return source.slice(0, header.end);
  }

  // Apply patches from highest offset to lowest; preserve order for identical insertion offsets
  const indexed = patches.map((p, idx) => ({ ...p, idx }));
  indexed.sort((a, b) => b.start - a.start || b.idx - a.idx);

  let result = source.slice(0, header.end);
  for (const { start, end, text } of indexed) {
    result = result.slice(0, start) + text + result.slice(end);
  }

  verifyFrontmatterIntegrity(doc, result, nextAuthored, registry);
  return result;
}
