/**
 * Strict JSON parser that rejects duplicate object keys at any nesting depth.
 * Standard JSON.parse silently overwrites earlier duplicate keys.
 */

export class JsonParseError extends Error {
  constructor(message, { key = null, line = 1, column = 1 } = {}) {
    super(message);
    this.name = 'JsonParseError';
    this.key = key;
    this.line = line;
    this.column = column;
  }
}

function offsetToLineColumn(source, offset) {
  const limit = Math.max(0, Math.min(offset, source.length));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < limit; i += 1) {
    if (source.charCodeAt(i) === 0x0a) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: limit - lastNewline };
}

/**
 * Parse a JSON string, rejecting duplicate keys and recording 1-based { line, column }
 * positions for every dotted object key path.
 *
 * @param {string} text
 * @returns {{ value: unknown, locations: Map<string, { line: number, column: number }> }}
 */
export function parseStrictJsonWithLocations(text) {
  if (typeof text !== 'string') {
    throw new JsonParseError('JSON input must be a string.');
  }
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let pos = 0;
  const len = source.length;
  const locations = new Map();

  function errorAt(offset, message, extra = {}) {
    const { line, column } = offsetToLineColumn(source, offset);
    throw new JsonParseError(message, { ...extra, line, column });
  }

  function skipWs() {
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) {
        pos += 1;
      } else {
        break;
      }
    }
  }

  function parseString() {
    if (source.charCodeAt(pos) !== 0x22) {
      errorAt(pos, `Expected string at offset ${pos}.`);
    }
    const start = pos;
    pos += 1;
    while (pos < len) {
      const ch = source.charCodeAt(pos);
      if (ch === 0x5c) {
        // Backslash escape
        pos += 2;
        continue;
      }
      if (ch === 0x22) {
        pos += 1;
        return JSON.parse(source.slice(start, pos));
      }
      if (ch < 0x20) {
        errorAt(pos, `Unescaped control character in string at offset ${pos}.`);
      }
      pos += 1;
    }
    errorAt(start, 'Unterminated JSON string.');
  }

  function parseValue(pathPrefix) {
    skipWs();
    if (pos >= len) {
      errorAt(pos, 'Unexpected end of JSON input.');
    }
    const ch = source.charCodeAt(pos);
    if (ch === 0x7b) {
      return parseObject(pathPrefix);
    }
    if (ch === 0x5b) {
      return parseArray(pathPrefix);
    }
    if (ch === 0x22) {
      return parseString();
    }
    if (ch === 0x74) {
      if (source.slice(pos, pos + 4) === 'true') {
        pos += 4;
        return true;
      }
      errorAt(pos, `Unexpected token at offset ${pos}.`);
    }
    if (ch === 0x66) {
      if (source.slice(pos, pos + 5) === 'false') {
        pos += 5;
        return false;
      }
      errorAt(pos, `Unexpected token at offset ${pos}.`);
    }
    if (ch === 0x6e) {
      if (source.slice(pos, pos + 4) === 'null') {
        pos += 4;
        return null;
      }
      errorAt(pos, `Unexpected token at offset ${pos}.`);
    }
    if (ch === 0x2d || (ch >= 0x30 && ch <= 0x39)) {
      const start = pos;
      while (pos < len) {
        const c = source.charCodeAt(pos);
        if (
          (c >= 0x30 && c <= 0x39) ||
          c === 0x2d ||
          c === 0x2b ||
          c === 0x2e ||
          c === 0x65 ||
          c === 0x45
        ) {
          pos += 1;
        } else {
          break;
        }
      }
      const raw = source.slice(start, pos);
      try {
        return JSON.parse(raw);
      } catch {
        errorAt(start, `Invalid number "${raw}" at offset ${start}.`);
      }
    }
    errorAt(pos, `Unexpected character "${source[pos]}" at offset ${pos}.`);
  }

  function parseObject(pathPrefix) {
    pos += 1; // '{'
    const result = {};
    const seen = new Set();
    skipWs();
    if (pos < len && source.charCodeAt(pos) === 0x7d) {
      pos += 1;
      return result;
    }
    while (pos < len) {
      skipWs();
      const keyOffset = pos;
      const key = parseString();
      const qualifiedKey = pathPrefix ? `${pathPrefix}.${key}` : key;
      if (seen.has(key)) {
        errorAt(keyOffset, `Duplicate key "${qualifiedKey}" in JSON object.`, {
          key: qualifiedKey,
        });
      }
      seen.add(key);
      locations.set(qualifiedKey, offsetToLineColumn(source, keyOffset));
      skipWs();
      if (source.charCodeAt(pos) !== 0x3a) {
        errorAt(pos, `Expected ":" after key "${qualifiedKey}" at offset ${pos}.`);
      }
      pos += 1;
      const value = parseValue(qualifiedKey);
      // Use Object.defineProperty so "__proto__" remains an own enumerable data property
      // (preventing prototype mutation and ensuring unknown-key checks catch it).
      Object.defineProperty(result, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      skipWs();
      const next = source.charCodeAt(pos);
      if (next === 0x2c) {
        pos += 1;
        continue;
      }
      if (next === 0x7d) {
        pos += 1;
        return result;
      }
      errorAt(pos, `Expected "," or "}" in object at offset ${pos}.`);
    }
    errorAt(pos, 'Unterminated JSON object.');
  }

  function parseArray(pathPrefix) {
    pos += 1; // '['
    const result = [];
    skipWs();
    if (pos < len && source.charCodeAt(pos) === 0x5d) {
      pos += 1;
      return result;
    }
    let idx = 0;
    while (pos < len) {
      skipWs();
      const itemKey = `${pathPrefix}[${idx}]`;
      locations.set(itemKey, offsetToLineColumn(source, pos));
      result.push(parseValue(itemKey));
      idx += 1;
      skipWs();
      const next = source.charCodeAt(pos);
      if (next === 0x2c) {
        pos += 1;
        continue;
      }
      if (next === 0x5d) {
        pos += 1;
        return result;
      }
      errorAt(pos, `Expected "," or "]" in array at offset ${pos}.`);
    }
    errorAt(pos, 'Unterminated JSON array.');
  }

  const parsed = parseValue('');
  skipWs();
  if (pos !== len) {
    errorAt(pos, `Unexpected trailing content at offset ${pos}.`);
  }
  return { value: parsed, locations };
}

/**
 * Parse a JSON string and throw JsonParseError on syntax errors or duplicate object keys.
 *
 * @param {string} text
 * @returns {unknown}
 */
export function parseStrictJson(text) {
  return parseStrictJsonWithLocations(text).value;
}
