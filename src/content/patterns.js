import { computeCanonicalRoute } from './ids.js';
import { CONTENT_SLUG_RE, CONTROL_CHAR_RE, hasOwn, parseFrontmatterDateToMysqlGmt, validateSeoText } from './registry.js';

export const DATE_PLACEHOLDERS = Object.freeze([
  '%year%',
  '%month%',
  '%monthnum%',
  '%day%',
  '%hour%',
  '%minute%',
  '%second%',
]);

export const PERMALINK_PLACEHOLDERS = Object.freeze([
  '%path%',
  '%postname%',
  '%slug%',
  '%folder%',
  '%type%',
  ...DATE_PLACEHOLDERS,
]);

export const DEFAULT_TITLE_PATTERN = '%title% | %site-title%';

export const TITLE_PATTERN_PLACEHOLDERS = Object.freeze([
  '%title%',
  '%parent%',
  '%site-title%',
  '%site-tagline%',
  '%date%',
  ...DATE_PLACEHOLDERS,
]);

const PERMALINK_PLACEHOLDER_SET = new Set(PERMALINK_PLACEHOLDERS);
const TITLE_PATTERN_PLACEHOLDER_SET = new Set(TITLE_PATTERN_PLACEHOLDERS);
const DATE_PLACEHOLDER_RE = /%(?:year|month|monthnum|day|hour|minute|second)%/;
const WHITESPACE_OR_CONTROL_RE = new RegExp(`\\s|${CONTROL_CHAR_RE.source}`);
const FORBIDDEN_PERMALINK_CHAR_RE = /[\\?#*]/;
const PLACEHOLDER_TOKEN_RE = /%[a-zA-Z0-9_-]*%/g;
const EXACT_TOKEN_RE = /%[a-z0-9_-]+%/g;
const PAREN_OR_ESCAPE_RE = /\\([()\\])|([()])/g;
const PARENT_GROUP_CACHE_MAX = 64;
const parentGroupCache = new Map();

const EMPTY_DATE_TOKENS = Object.freeze(
  Object.fromEntries(['%date%', ...DATE_PLACEHOLDERS].map((tok) => [tok, ''])),
);

export function extractDateParts(rawDate) {
  const mysqlGmt = parseFrontmatterDateToMysqlGmt(rawDate);
  if (!mysqlGmt) return null;
  const month = mysqlGmt.slice(5, 7);
  return {
    date: mysqlGmt.slice(0, 10),
    year: mysqlGmt.slice(0, 4),
    month,
    monthnum: month,
    day: mysqlGmt.slice(8, 10),
    hour: mysqlGmt.slice(11, 13),
    minute: mysqlGmt.slice(14, 16),
    second: mysqlGmt.slice(17, 19),
  };
}

function buildDateTokens(rawDate, { includeDate = false } = {}) {
  const parts = extractDateParts(rawDate);
  if (!parts) return null;
  return {
    ...(includeDate ? { '%date%': parts.date } : null),
    '%year%': parts.year,
    '%month%': parts.month,
    '%monthnum%': parts.monthnum,
    '%day%': parts.day,
    '%hour%': parts.hour,
    '%minute%': parts.minute,
    '%second%': parts.second,
  };
}

export function permalinkUsesDate(pattern) {
  return typeof pattern === 'string' && DATE_PLACEHOLDER_RE.test(pattern);
}

function unknownPlaceholderError(fieldPath, rawValue, unknown, kind, supported) {
  return {
    ok: false,
    message: `Invalid "${fieldPath}" ("${rawValue}"): unknown placeholder ${unknown.map((u) => `"${u}"`).join(', ')}.`,
    fix: `Use supported ${kind} placeholders: ${supported.join(', ')}.`,
  };
}

export function validatePermalinkPattern(rawValue, fieldPath = 'permalink') {
  const fail = (message, fix = `Use a site-root path such as "/blog/%postname%/" with supported placeholders (${PERMALINK_PLACEHOLDERS.join(', ')}).`) => ({
    ok: false,
    message,
    fix,
  });

  if (typeof rawValue !== 'string' || rawValue.trim().length === 0) {
    return fail(`Invalid "${fieldPath}": expected a nonblank permalink pattern starting with "/".`);
  }
  if (WHITESPACE_OR_CONTROL_RE.test(rawValue)) {
    return fail(`Invalid "${fieldPath}" ("${rawValue}"): whitespace and control characters are not allowed.`);
  }
  if (!rawValue.startsWith('/')) {
    return fail(`Invalid "${fieldPath}" ("${rawValue}"): permalink pattern must start with "/".`);
  }
  if (FORBIDDEN_PERMALINK_CHAR_RE.test(rawValue)) {
    return fail(`Invalid "${fieldPath}" ("${rawValue}"): backslashes, query strings, fragments, and wildcards are not allowed.`);
  }
  if (rawValue.includes('//')) {
    return fail(`Invalid "${fieldPath}" ("${rawValue}"): empty path segments ("//") are not allowed.`);
  }
  if (/%2f|%5c/i.test(rawValue)) {
    return fail(`Invalid "${fieldPath}" ("${rawValue}"): encoded path separators are not allowed.`);
  }

  const unknown = [];
  const replaced = rawValue.replace(PLACEHOLDER_TOKEN_RE, (full) => {
    if (!PERMALINK_PLACEHOLDER_SET.has(full)) {
      unknown.push(full);
      return full;
    }
    return 'a';
  });

  if (unknown.length > 0) {
    return unknownPlaceholderError(fieldPath, rawValue, unknown, 'permalink', PERMALINK_PLACEHOLDERS);
  }
  if (replaced.includes('%')) {
    return fail(
      `Invalid "${fieldPath}" ("${rawValue}"): stray or malformed "%" in permalink pattern.`,
      `Wrap placeholders as %name% using: ${PERMALINK_PLACEHOLDERS.join(', ')}.`,
    );
  }

  const trimmed = replaced === '/' ? '' : replaced.replace(/^\/+|\/+$/g, '');
  if (trimmed.length > 0) {
    for (const seg of trimmed.split('/')) {
      if (seg.startsWith('.')) {
        return fail(`Invalid "${fieldPath}" ("${rawValue}"): dot segments and hidden segments are not allowed.`);
      }
      if (!CONTENT_SLUG_RE.test(seg)) {
        return fail(
          `Invalid "${fieldPath}" ("${rawValue}"): literal segments must use ASCII letters, digits, and interior hyphens.`,
        );
      }
    }
  }

  const normalized = rawValue === '/' ? '/' : `${rawValue.toLowerCase().replace(/\/+$/, '')}/`;
  return { ok: true, value: normalized };
}

export function computePermalinkRoute({ folder, wpType, stem, permalink = null, date = null }) {
  const stemText = String(stem ?? '');
  if (!permalink) {
    return { ok: true, route: computeCanonicalRoute(folder, stemText) };
  }

  let dateTokens = null;
  if (permalinkUsesDate(permalink)) {
    dateTokens = buildDateTokens(date);
    if (!dateTokens) {
      return {
        ok: false,
        code: 'missing-date',
        message: `Permalink "${permalink}" uses date placeholders, but this document has no valid "date" frontmatter.`,
      };
    }
  }

  const segments = stemText.toLowerCase().split('/');
  const effective = segments[segments.length - 1] === 'index' ? segments.slice(0, -1) : segments;
  const leafSlug = effective.length === 0 ? '' : effective[effective.length - 1];
  const values = {
    ...(dateTokens ?? null),
    '%path%': effective.join('/'),
    '%postname%': leafSlug,
    '%slug%': leafSlug,
    '%folder%': String(folder ?? ''),
    '%type%': String(wpType ?? ''),
  };

  const expanded = permalink.replace(EXACT_TOKEN_RE, (tok) => (hasOwn(values, tok) ? values[tok] : tok));
  const cleanSegments = expanded.split('/').filter(Boolean).map((seg) => seg.toLowerCase());
  const route = cleanSegments.length === 0 ? '/' : `/${cleanSegments.join('/')}/`;
  return { ok: true, route };
}

function unescapeParens(text) {
  return text.replace(/\\([()\\])/g, '$1');
}

function scanParentGroupsUncached(pattern) {
  if (!pattern.includes('%parent%')) {
    return { ok: true, tokens: pattern ? [{ kind: 'text', value: unescapeParens(pattern) }] : [] };
  }
  const tokens = [];
  let literalStart = 0;
  let openIdx = -1;
  let hasNestedOpen = false;

  for (const match of pattern.matchAll(PAREN_OR_ESCAPE_RE)) {
    const paren = match[2];
    if (!paren) continue;
    const idx = match.index;
    if (paren === '(') {
      if (openIdx === -1) openIdx = idx;
      else hasNestedOpen = true;
    } else if (openIdx !== -1) {
      const inner = pattern.slice(openIdx + 1, idx);
      if (inner.includes('%parent%')) {
        if (hasNestedOpen) {
          return {
            ok: false,
            message: 'Nested "(" inside a %parent% repeating group is not allowed (escape literal parentheses as "\\(").',
          };
        }
        if (openIdx > literalStart) {
          tokens.push({ kind: 'text', value: unescapeParens(pattern.slice(literalStart, openIdx)) });
        }
        tokens.push({ kind: 'parent-group', value: unescapeParens(inner) });
        literalStart = idx + 1;
      }
      openIdx = -1;
      hasNestedOpen = false;
    }
  }

  if (openIdx !== -1 && pattern.slice(openIdx + 1).includes('%parent%')) {
    return { ok: false, message: 'Unclosed "(" around %parent% repeating group.' };
  }
  if (literalStart < pattern.length) {
    tokens.push({ kind: 'text', value: unescapeParens(pattern.slice(literalStart)) });
  }
  return { ok: true, tokens };
}

function scanParentGroups(pattern) {
  const cached = parentGroupCache.get(pattern);
  if (cached) return cached;
  const result = scanParentGroupsUncached(pattern);
  if (parentGroupCache.size >= PARENT_GROUP_CACHE_MAX) {
    parentGroupCache.delete(parentGroupCache.keys().next().value);
  }
  parentGroupCache.set(pattern, result);
  return result;
}

export function validateTitlePattern(rawValue, fieldPath = 'titlePattern') {
  const base = validateSeoText(rawValue, fieldPath, { disallowHtml: true, allowEmpty: false });
  if (!base.ok) return base;

  const unknown = [];
  for (const match of rawValue.matchAll(PLACEHOLDER_TOKEN_RE)) {
    if (!TITLE_PATTERN_PLACEHOLDER_SET.has(match[0])) unknown.push(match[0]);
  }
  if (unknown.length > 0) {
    return unknownPlaceholderError(fieldPath, rawValue, unknown, 'titlePattern', TITLE_PATTERN_PLACEHOLDERS);
  }

  const scanned = scanParentGroups(rawValue);
  if (!scanned.ok) {
    return {
      ok: false,
      message: `Invalid "${fieldPath}" ("${rawValue}"): ${scanned.message}`,
      fix: 'Wrap repeating parent fragments in balanced parentheses, for example "%title% (| %parent%) | %site-title%".',
    };
  }

  return { ok: true, value: rawValue };
}

export function formatTitlePattern(
  pattern,
  { title = '', parents = [], siteTitle = '', siteTagline = '', date = null } = {},
) {
  const effectivePattern = typeof pattern === 'string' && pattern.trim() ? pattern : DEFAULT_TITLE_PATTERN;
  if (effectivePattern === DEFAULT_TITLE_PATTERN) {
    return `${title ?? ''} | ${siteTitle ?? ''}`.replace(/\s+/g, ' ').trim();
  }
  const scanned = scanParentGroups(effectivePattern);
  if (!scanned.ok) {
    return '';
  }

  const cleanParents = Array.isArray(parents)
    ? parents.map((p) => String(p ?? '').trim()).filter(Boolean)
    : [];
  const usesDate = effectivePattern.includes('%date%') || DATE_PLACEHOLDER_RE.test(effectivePattern);
  const values = {
    ...(usesDate ? (buildDateTokens(date, { includeDate: true }) ?? EMPTY_DATE_TOKENS) : null),
    '%title%': String(title ?? ''),
    '%parent%': '',
    '%site-title%': String(siteTitle ?? ''),
    '%site-tagline%': String(siteTagline ?? ''),
  };

  const replaceTokens = (chunk, parentTitle) => {
    values['%parent%'] = String(parentTitle ?? '');
    return chunk.replace(EXACT_TOKEN_RE, (tok) => (hasOwn(values, tok) ? values[tok] : tok));
  };

  let out = '';
  for (const token of scanned.tokens) {
    if (token.kind === 'parent-group') {
      if (cleanParents.length === 0) continue;
      const sep = /^\s|\s$/.test(token.value) ? '' : ' ';
      out += cleanParents.map((p) => replaceTokens(token.value, p)).join(sep);
    } else {
      out += replaceTokens(token.value, cleanParents[0] ?? '');
    }
  }

  return out.replace(/\s+/g, ' ').trim();
}
