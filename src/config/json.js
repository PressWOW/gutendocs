/**
 * Strict JSON parser that rejects duplicate object keys at any nesting depth.
 * Standard JSON.parse silently overwrites earlier duplicate keys.
 */

export class JsonParseError extends Error {
  constructor(message, { key = null } = {}) {
    super(message);
    this.name = 'JsonParseError';
    this.key = key;
  }
}

/**
 * Parse a JSON string and throw JsonParseError on syntax errors or duplicate object keys.
 *
 * @param {string} text
 * @returns {unknown}
 */
export function parseStrictJson(text) {
  if (typeof text !== 'string') {
    throw new JsonParseError('JSON input must be a string.');
  }
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let pos = 0;
  const len = source.length;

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
      throw new JsonParseError(`Expected string at offset ${pos}.`);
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
        throw new JsonParseError(`Unescaped control character in string at offset ${pos}.`);
      }
      pos += 1;
    }
    throw new JsonParseError('Unterminated JSON string.');
  }

  function parseValue(pathPrefix) {
    skipWs();
    if (pos >= len) {
      throw new JsonParseError('Unexpected end of JSON input.');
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
      throw new JsonParseError(`Unexpected token at offset ${pos}.`);
    }
    if (ch === 0x66) {
      if (source.slice(pos, pos + 5) === 'false') {
        pos += 5;
        return false;
      }
      throw new JsonParseError(`Unexpected token at offset ${pos}.`);
    }
    if (ch === 0x6e) {
      if (source.slice(pos, pos + 4) === 'null') {
        pos += 4;
        return null;
      }
      throw new JsonParseError(`Unexpected token at offset ${pos}.`);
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
        throw new JsonParseError(`Invalid number "${raw}" at offset ${start}.`);
      }
    }
    throw new JsonParseError(`Unexpected character "${source[pos]}" at offset ${pos}.`);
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
      const key = parseString();
      const qualifiedKey = pathPrefix ? `${pathPrefix}.${key}` : key;
      if (seen.has(key)) {
        throw new JsonParseError(`Duplicate key "${qualifiedKey}" in JSON object.`, {
          key: qualifiedKey,
        });
      }
      seen.add(key);
      skipWs();
      if (source.charCodeAt(pos) !== 0x3a) {
        throw new JsonParseError(`Expected ":" after key "${qualifiedKey}" at offset ${pos}.`);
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
      throw new JsonParseError(`Expected "," or "}" in object at offset ${pos}.`);
    }
    throw new JsonParseError('Unterminated JSON object.');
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
      result.push(parseValue(`${pathPrefix}[${idx}]`));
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
      throw new JsonParseError(`Expected "," or "]" in array at offset ${pos}.`);
    }
    throw new JsonParseError('Unterminated JSON array.');
  }

  const parsed = parseValue('');
  skipWs();
  if (pos !== len) {
    throw new JsonParseError(`Unexpected trailing content at offset ${pos}.`);
  }
  return parsed;
}
