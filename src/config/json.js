/**
 * Strict JSON parser that rejects duplicate object keys at any nesting depth
 * and records 1-based { line, column } locations for dotted key paths.
 */

import { isMap, isSeq, LineCounter, parseDocument } from 'yaml';

export class JsonParseError extends Error {
  constructor(message, { key = null, line = 1, column = 1 } = {}) {
    super(message);
    this.name = 'JsonParseError';
    this.key = key;
    this.line = line;
    this.column = column;
  }
}

export function parseStrictJsonWithLocations(text) {
  if (typeof text !== 'string') {
    throw new JsonParseError('JSON input must be a string.');
  }
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  try {
    JSON.parse(source);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const match = /\(line (\d+) column (\d+)\)/.exec(message);
    const line = match ? Number(match[1]) : 1;
    const column = match ? Number(match[2]) : 1;
    throw new JsonParseError(message, { line, column });
  }

  const lineCounter = new LineCounter();
  const doc = parseDocument(source, { uniqueKeys: false, lineCounter });
  if (doc.errors.length > 0) {
    const first = doc.errors[0];
    const pos = lineCounter.linePos(first.pos?.[0] ?? 0);
    throw new JsonParseError(first.message.split('\n')[0], {
      line: pos.line,
      column: pos.col,
    });
  }

  const locations = new Map();

  function walk(node, pathPrefix) {
    if (isMap(node)) {
      const result = {};
      const seen = new Set();
      for (const pair of node.items) {
        const key = String(pair.key?.value ?? '');
        const qualifiedKey = pathPrefix ? `${pathPrefix}.${key}` : key;
        const pos = lineCounter.linePos(pair.key?.range?.[0] ?? 0);
        if (seen.has(key)) {
          throw new JsonParseError(`Duplicate key "${qualifiedKey}" in JSON object.`, {
            key: qualifiedKey,
            line: pos.line,
            column: pos.col,
          });
        }
        seen.add(key);
        locations.set(qualifiedKey, { line: pos.line, column: pos.col });
        Object.defineProperty(result, key, {
          value: walk(pair.value, qualifiedKey),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    }

    if (isSeq(node)) {
      return node.items.map((item, idx) => {
        const itemKey = `${pathPrefix}[${idx}]`;
        const pos = lineCounter.linePos(item?.range?.[0] ?? 0);
        locations.set(itemKey, { line: pos.line, column: pos.col });
        return walk(item, itemKey);
      });
    }

    return node?.value ?? null;
  }

  return { value: walk(doc.contents, ''), locations };
}
