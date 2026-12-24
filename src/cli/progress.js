import os from 'node:os';
import path from 'node:path';
import { performance as nodePerformance } from 'node:perf_hooks';

const REDACTED = '[REDACTED]';
const SPINNER_INTERVAL_MS = 100;
const DEFAULT_COLUMNS = 80;
const MAX_CHROME_CELLS = 100;
const STAGE_INDENT = '    ';
const UNICODE_SPINNER_FRAMES = Object.freeze(['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']);
const ASCII_SPINNER_FRAMES = Object.freeze(['|', '/', '-', '\\']);

const ANSI_RESET = '\x1b[0m';
const ANSI_BOLD_BLUE = '\x1b[1;34m';
const ANSI_GREEN = '\x1b[32m';
const ANSI_RED = '\x1b[31m';
const ANSI_ERASE_LINE = '\r\x1b[2K';

const ENV_SECRET_NAME_RE =
  /(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PRIVATE_KEY|API_KEY|AUTH_KEY|COOKIE|CREDENTIALS)/i;
const PEM_BLOCK_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g;
const PEM_HEADER_TEST_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const URL_CREDENTIALS_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/g;
const URL_SECRET_QUERY_RE =
  /([?&](?:token|access_token|api_key|apikey|secret|password|passwd|passphrase|auth|key|session)=)([^&\s#'"]+)/gi;
const LAUNCH_FRAGMENT_RE = /(#_?[A-Za-z0-9_-]{16,})/g;
const AUTH_HEADER_RE =
  /\b((?:Proxy-)?Authorization\s*:\s*(?:Bearer|Basic|Token|Digest)\s+)([^\s'"\r\n]+)/gi;
const BEARER_RE = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/g;
const COOKIE_HEADER_RE = /\b((?:Set-)?Cookie\s*:\s*)([^\r\n]+)/gi;
const INTERNAL_SECRET_HEADER_RE =
  /\b(x-gutendocs-(?:(?:internal|login|proxy)-secret|health-challenge)\s*:\s*)([^\r\n]+)/gi;
const API_KEY_HEADER_RE = /\b(x-api-key\s*:\s*)([^\s'"\r\n]+)/gi;
const SESSION_COOKIE_RE =
  /\b((?:gutendocs_gateway_session|wordpress_logged_in_[a-f0-9]+|wordpress_sec_[a-f0-9]+|wordpress_[a-f0-9]+|PHPSESSID)=)[^;\s'"]+/gi;
const KNOWN_TOKEN_RE =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/g;
const KV_SECRET_RE =
  /\b([A-Za-z0-9_-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key|auth[_-]?key|credentials))(\s*[:=]\s*)(?:"([^"]*)"|'([^']*)'|([^\s,;'"`]+))/gi;
const PASSPHRASE_PROMPT_RE = /(passphrase\s+for\s+[^:\r\n]+:\s*)([^\r\n]+)/gi;
const CLI_SECRET_FLAG_RE =
  /(^|\s)(--(?:password|passphrase|token|secret|api-key)\s+|sshpass\s+(?:-p|--password)\s+)(?:"[^"]*"|'[^']*'|[^\s]+)/gi;

// Terminal escape and control sequence stripping patterns
const OSC_RE = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g;
const DCS_PM_APC_RE = /(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x07\x9c]*(?:\x1b\\|\x07|\x9c|$)/g;
const CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const ESC_TWO_BYTE_RE = /\x1b(?:[ -/]+[@-~]|[@-Z\\-_])/g;
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069]/g;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const PRINTABLE_ASCII_RE = /^[\x20-\x7E]*$/;

// Suspicious label indicators (raw input that should not appear as a user-facing label)
const URL_SCHEME_RE = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+/;
const JSON_DUMP_RE = /^\s*[\[{][\s\S]*["']\s*:\s*[\s\S]*[\]}]\s*$/;
const STACK_FRAME_RE = /\n\s*at\s+\S+\s*\(/;
const SSH_PATH_GENERIC_RE =
  /(?:~|(?:\/[^\s'",;:()\[\]{}<>]*|[A-Za-z]:\\[^\s'",;:()\[\]{}<>]*))[/\\]\.ssh(?:[/\\][^\s'",;:()\[\]{}<>]*)?/g;
const DEPENDENCY_PATH_RE =
  /(?:(?:~|\/|[A-Za-z]:\\|\.{1,2}[/\\])[^\s'",;:()\[\]{}<>]*?[/\\])?node_modules[/\\][^\s'",;:()\[\]{}<>]+/g;
const GENERIC_HOME_CACHE_RE =
  /(?:~|(?:\/(?:home|Users)\/[^/\s'",;:()\[\]{}<>]+|\/root|[A-Za-z]:\\Users\\[^\\\s'",;:()\[\]{}<>]+))[/\\](?:\.wordpress-playground|\.cache|\.npm|Library[/\\]Caches|\.local[/\\]share|AppData[/\\]Local)(?:[/\\][^\s'",;:()\[\]{}<>]*)?/g;
const GENERIC_TEMP_PATH_RE =
  /(?:\/(?:private\/)?(?:var\/)?tmp|\/var\/folders|[A-Za-z]:\\Users\\[^\\\s'",;:()\[\]{}<>]+\\AppData\\Local\\Temp)(?:[/\\][^\s'",;:()\[\]{}<>]+)+/g;

// Conservative 1-cell grapheme check: ASCII printable, known UI glyphs, or narrow
// Latin/Greek/Cyrillic base with optional non-spacing marks and no emoji/ZWJ/VS16.
const SINGLE_CELL_ASCII_RE = /^[\x20-\x7E]\p{Mn}*$/u;
const SINGLE_CELL_UI_GLYPH_RE = /^[\u2800-\u28FF\u2713\u2717\u2026]$/u;
const SINGLE_CELL_NARROW_LETTER_RE =
  /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]\p{Mn}*$/u;
const ZERO_WIDTH_CLUSTER_RE = /^(?:\p{Mn}|\p{Me}|\p{Cf})+$/u;
const WIDE_HINT_RE = /[\u200D\uFE0F\u20E3]|\p{Extended_Pictographic}|\p{Emoji_Presentation}/u;

/** @type {Intl.Segmenter | null} */
let cachedSegmenter = null;

function getSegmenter() {
  if (!cachedSegmenter) {
    cachedSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
  }
  return cachedSegmenter;
}

function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTerminalEscapes(text) {
  return text
    .replace(OSC_RE, '')
    .replace(DCS_PM_APC_RE, '')
    .replace(CSI_RE, '')
    .replace(ESC_TWO_BYTE_RE, '')
    .replace(BIDI_CONTROL_RE, '');
}

function collectKnownSecrets(env, extraSecrets) {
  /** @type {Set<string>} */
  const secrets = new Set();

  function addSecret(value) {
    secrets.add(value);
    if (value.includes('\n')) {
      for (const line of value.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.length >= 12) {
          secrets.add(trimmed);
        }
      }
    }
  }

  if (env && typeof env === 'object') {
    for (const [key, value] of Object.entries(env)) {
      if (typeof value !== 'string' || value.length < 4) {
        continue;
      }
      if (ENV_SECRET_NAME_RE.test(key) || PEM_HEADER_TEST_RE.test(value)) {
        addSecret(value);
      }
    }
  }

  if (Array.isArray(extraSecrets)) {
    for (const value of extraSecrets) {
      if (typeof value === 'string' && value.length >= 4) {
        addSecret(value);
      }
    }
  }

  return [...secrets].sort((a, b) => b.length - a.length);
}

function normalizeRootPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    return null;
  }
  const resolved = path.resolve(rawPath);
  return resolved.replace(/[\\/]+$/, '');
}

function resolveHomeDir(env) {
  const fromEnv = env?.HOME || env?.USERPROFILE;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return fromEnv.replace(/[\\/]+$/, '');
  }
  try {
    return os.homedir().replace(/[\\/]+$/, '');
  } catch {
    return null;
  }
}

function resolveTempDir(env) {
  const fromEnv = env?.TMPDIR || env?.TMP || env?.TEMP;
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    return fromEnv.replace(/[\\/]+$/, '');
  }
  try {
    return os.tmpdir().replace(/[\\/]+$/, '');
  } catch {
    return null;
  }
}

function replaceWithTrailingDotPreserved(text, regex, replacement) {
  return text.replace(regex, (match) => {
    let suffix = '';
    let core = match;
    while (core.endsWith('.')) {
      core = core.slice(0, -1);
      suffix += '.';
    }
    if (!core) {
      return match;
    }
    return `${replacement}${suffix}`;
  });
}

function buildSanitizer({ env, extraSecrets, projectRoot }) {
  const knownSecrets = collectKnownSecrets(env, extraSecrets);
  const normalizedProjectRoot = normalizeRootPath(projectRoot);
  const homeDir = resolveHomeDir(env);
  const tempDir = resolveTempDir(env);

  const projectRootRe = normalizedProjectRoot
    ? new RegExp(
        `${escapeRegExp(normalizedProjectRoot)}[/\\\\]([^\\s'",;:()\\[\\]{}<>]+)`,
        'g',
      )
    : null;

  const homeSshRe = homeDir
    ? new RegExp(
        `${escapeRegExp(homeDir)}[/\\\\]\\.ssh(?:[/\\\\][^\\s'",;:()\\[\\]{}<>]*)?`,
        'g',
      )
    : null;

  const homeCacheRe = homeDir
    ? new RegExp(
        `${escapeRegExp(homeDir)}[/\\\\](?:\\.wordpress-playground|\\.cache|\\.npm|Library[/\\\\]Caches|\\.local[/\\\\]share|AppData[/\\\\]Local)(?:[/\\\\][^\\s'",;:()\\[\\]{}<>]*)?`,
        'g',
      )
    : null;

  const tempDirRe = tempDir
    ? new RegExp(
        `${escapeRegExp(tempDir)}(?:[/\\\\][^\\s'",;:()\\[\\]{}<>]+)+`,
        'g',
      )
    : null;

  function redactSecretsOnly(text) {
    let out = text;

    for (const secret of knownSecrets) {
      if (out.includes(secret)) {
        out = out.split(secret).join(REDACTED);
      }
    }

    out = out.replace(PEM_BLOCK_RE, REDACTED);
    out = out.replace(PEM_HEADER_RE, REDACTED);
    out = out.replace(URL_CREDENTIALS_RE, `$1${REDACTED}$3`);
    out = out.replace(URL_SECRET_QUERY_RE, `$1${REDACTED}`);
    out = out.replace(LAUNCH_FRAGMENT_RE, `#${REDACTED}`);
    out = out.replace(AUTH_HEADER_RE, `$1${REDACTED}`);
    out = out.replace(BEARER_RE, `$1${REDACTED}`);
    out = out.replace(COOKIE_HEADER_RE, `$1${REDACTED}`);
    out = out.replace(INTERNAL_SECRET_HEADER_RE, `$1${REDACTED}`);
    out = out.replace(API_KEY_HEADER_RE, `$1${REDACTED}`);
    out = out.replace(SESSION_COOKIE_RE, `$1${REDACTED}`);
    out = out.replace(KNOWN_TOKEN_RE, REDACTED);
    out = out.replace(PASSPHRASE_PROMPT_RE, `$1${REDACTED}`);
    out = out.replace(KV_SECRET_RE, (_m, key, sep) => `${key}${sep}${REDACTED}`);
    out = out.replace(CLI_SECRET_FLAG_RE, `$1$2${REDACTED}`);

    return out;
  }

  function sanitizePaths(text) {
    let out = text;

    // 1. Prefer project-relative paths for files inside projectRoot (except dependency/SSH paths)
    if (projectRootRe) {
      out = out.replace(projectRootRe, (match, relPath) => {
        if (
          /(?:^|[/\\])node_modules(?:[/\\]|$)/.test(relPath) ||
          /(?:^|[/\\])\.ssh(?:[/\\]|$)/.test(relPath)
        ) {
          return match;
        }
        return relPath.replace(/\\/g, '/');
      });
    }

    // 2. Replace SSH paths
    if (homeSshRe) {
      out = replaceWithTrailingDotPreserved(out, homeSshRe, '<ssh>');
    }
    out = replaceWithTrailingDotPreserved(out, SSH_PATH_GENERIC_RE, '<ssh>');

    // 3. Replace dependency paths (node_modules/...)
    out = replaceWithTrailingDotPreserved(out, DEPENDENCY_PATH_RE, '<dependency>');

    // 4. Replace home cache paths
    if (homeCacheRe) {
      out = replaceWithTrailingDotPreserved(out, homeCacheRe, '<cache>');
    }
    out = replaceWithTrailingDotPreserved(out, GENERIC_HOME_CACHE_RE, '<cache>');

    // 5. Replace temp paths
    if (tempDirRe) {
      out = replaceWithTrailingDotPreserved(out, tempDirRe, '<temp>');
    }
    out = replaceWithTrailingDotPreserved(out, GENERIC_TEMP_PATH_RE, '<temp>');

    return out;
  }

  function sanitizeDiagnostic(input) {
    if (input === null || input === undefined) {
      return '';
    }
    let out = String(input);
    out = out.replace(/\r\n?/g, '\n');
    out = stripTerminalEscapes(out);
    out = out.replace(/\t/g, '  ');
    out = out.replace(CONTROL_CHAR_RE, '');
    out = redactSecretsOnly(out);
    out = sanitizePaths(out);
    return out;
  }

  function sanitizeLabel(input, fallback = 'Working') {
    if (input === null || input === undefined) {
      return fallback;
    }
    const raw = String(input);
    const stripped = stripTerminalEscapes(raw);

    // Detect suspicious raw fields before flattening newlines
    if (STACK_FRAME_RE.test(stripped) || JSON_DUMP_RE.test(stripped)) {
      return fallback;
    }

    const flattened = stripped
      .replace(/[\r\n\u2028\u2029\t]+/g, ' ')
      .replace(CONTROL_CHAR_RE, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!flattened) {
      return fallback;
    }

    if (URL_SCHEME_RE.test(flattened)) {
      return fallback;
    }

    const redacted = redactSecretsOnly(flattened);
    if (redacted !== flattened || redacted.includes(REDACTED)) {
      return fallback;
    }

    const pathSafe = sanitizePaths(redacted);
    if (pathSafe.includes('<ssh>')) {
      return fallback;
    }

    return pathSafe || fallback;
  }

  return { sanitizeDiagnostic, sanitizeLabel };
}

function isCiActive(env) {
  const raw = env?.CI;
  if (raw === undefined || raw === null) {
    return false;
  }
  const normalized = String(raw).trim().toLowerCase();
  return normalized !== '' && normalized !== '0' && normalized !== 'false';
}

function isDumbTerm(env) {
  const raw = env?.TERM;
  if (raw === undefined || raw === null) {
    return false;
  }
  return String(raw).trim().toLowerCase() === 'dumb';
}

function isNoColor(env) {
  const raw = env?.NO_COLOR;
  return raw !== undefined && raw !== null && String(raw) !== '';
}

function detectUnicode(unicodeOverride, env) {
  if (typeof unicodeOverride === 'boolean') {
    return unicodeOverride;
  }
  const candidates = [env?.LC_ALL, env?.LC_CTYPE, env?.LANG];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') {
      return /utf-?8/i.test(candidate);
    }
  }
  return false;
}

function readUsableWidth(stream) {
  const raw = stream?.columns;
  const cols =
    typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
      ? Math.floor(raw)
      : DEFAULT_COLUMNS;
  return Math.min(Math.max(0, cols - 1), MAX_CHROME_CELLS);
}

function graphemeWidth(cluster) {
  if (!cluster) {
    return 0;
  }
  if (WIDE_HINT_RE.test(cluster)) {
    return 2;
  }
  if (SINGLE_CELL_ASCII_RE.test(cluster) || SINGLE_CELL_UI_GLYPH_RE.test(cluster)) {
    return 1;
  }
  if (ZERO_WIDTH_CLUSTER_RE.test(cluster)) {
    return 0;
  }
  if (SINGLE_CELL_NARROW_LETTER_RE.test(cluster)) {
    return 1;
  }
  // Conservatively budget 2 cells for wide, East Asian, or uncertain clusters.
  return 2;
}

function measureWidth(text) {
  if (!text) {
    return 0;
  }
  if (PRINTABLE_ASCII_RE.test(text)) {
    return text.length;
  }
  let total = 0;
  for (const { segment } of getSegmenter().segment(text)) {
    total += graphemeWidth(segment);
  }
  return total;
}

function clipToWidth(text, maxCells) {
  if (maxCells <= 0 || !text) {
    return '';
  }
  if (PRINTABLE_ASCII_RE.test(text)) {
    return text.length <= maxCells ? text : text.slice(0, maxCells);
  }
  let used = 0;
  let result = '';
  for (const { segment } of getSegmenter().segment(text)) {
    const width = graphemeWidth(segment);
    if (used + width > maxCells) {
      break;
    }
    result += segment;
    used += width;
  }
  return result;
}

function truncateWithEllipsis(text, maxCells, ellipsis) {
  if (maxCells <= 0 || !text) {
    return '';
  }
  if (measureWidth(text) <= maxCells) {
    return text;
  }
  const ellipsisWidth = measureWidth(ellipsis);
  if (maxCells < ellipsisWidth) {
    return clipToWidth(text, maxCells);
  }
  if (maxCells === ellipsisWidth) {
    return ellipsis;
  }
  const budget = maxCells - ellipsisWidth;
  const clipped = clipToWidth(text, budget).replace(/\s+$/, '');
  return `${clipped}${ellipsis}`;
}

function normalizeMetric(metric) {
  if (!metric || typeof metric !== 'object') {
    return null;
  }
  const hasCount = 'current' in metric || 'total' in metric;
  const hasBytes = 'bytes' in metric || 'totalBytes' in metric;
  if (hasCount && hasBytes) {
    return null;
  }
  if (hasCount) {
    const { current, total } = metric;
    if (
      Number.isSafeInteger(current) &&
      Number.isSafeInteger(total) &&
      current >= 0 &&
      total > 0 &&
      current <= total
    ) {
      return { kind: 'count', current, total };
    }
    return null;
  }
  if (hasBytes) {
    const { bytes, totalBytes } = metric;
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      return null;
    }
    if (totalBytes !== undefined && totalBytes !== null) {
      if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || bytes > totalBytes) {
        return null;
      }
      return { kind: 'bytes', bytes, totalBytes };
    }
    return { kind: 'bytes', bytes, totalBytes: null };
  }
  return null;
}

function formatBytes(bytes) {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KiB', 'MiB', 'GiB'];
  let unitIndex = 0;
  let value = bytes / 1024;
  while (unitIndex < units.length - 1 && value >= 1024) {
    value /= 1024;
    unitIndex += 1;
  }
  let rounded = Math.round(value * 10) / 10;
  if (rounded >= 1024 && unitIndex < units.length - 1) {
    unitIndex += 1;
    rounded = Math.round((value / 1024) * 10) / 10;
  }
  const formatted = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, '');
  return `${formatted} ${units[unitIndex]}`;
}

function formatLiveElapsed(elapsedMs) {
  const safeMs = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  const totalSeconds = Math.floor(safeMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

function formatFinalDuration(durationMs) {
  const safeMs = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  if (safeMs < 1000) {
    const roundedMs = Math.round(safeMs);
    if (roundedMs < 1000) {
      return `${roundedMs}ms`;
    }
    return '1s';
  }
  const totalSeconds = Math.round(safeMs / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

function formatLiveMetric(metric, elapsedMs) {
  if (metric) {
    if (metric.kind === 'count') {
      return `${metric.current} / ${metric.total}`;
    }
    if (metric.kind === 'bytes') {
      if (metric.totalBytes !== null) {
        return `${formatBytes(metric.bytes)} / ${formatBytes(metric.totalBytes)}`;
      }
      return formatBytes(metric.bytes);
    }
  }
  return formatLiveElapsed(elapsedMs);
}

function fitStageRow({ marker, label, metric, usableWidth, ellipsis, rightAlign }) {
  if (usableWidth <= 0) {
    return null;
  }

  const indentWidth = STAGE_INDENT.length; // 4 ASCII spaces
  const markerWidth = measureWidth(marker);
  const labelWidth = measureWidth(label);
  const metricText = metric || '';
  const metricWidth = measureWidth(metricText);
  const ellipsisWidth = measureWidth(ellipsis);
  const minShortLabelCells = Math.min(labelWidth, Math.max(4, ellipsisWidth + 2));

  // 1. Full row with 4-space indent + marker + space + full label + gap + metric
  if (metricWidth > 0) {
    const minWithIndent = indentWidth + markerWidth + 1 + labelWidth + 1 + metricWidth;
    if (minWithIndent <= usableWidth) {
      const gapCount = rightAlign
        ? usableWidth - indentWidth - markerWidth - 1 - labelWidth - metricWidth
        : Math.min(2, usableWidth - indentWidth - markerWidth - 1 - labelWidth - metricWidth);
      return {
        indent: STAGE_INDENT,
        marker,
        between: ' ',
        label,
        gap: ' '.repeat(Math.max(1, gapCount)),
        metric: metricText,
      };
    }
  } else if (indentWidth + markerWidth + 1 + labelWidth <= usableWidth) {
    return {
      indent: STAGE_INDENT,
      marker,
      between: ' ',
      label,
      gap: '',
      metric: '',
    };
  }

  // 2. Preserve 4-space indent and truncate label with ellipsis FIRST (keeps alignment at 48 cols)
  if (metricWidth > 0) {
    const labelBudgetWithIndent = usableWidth - indentWidth - markerWidth - 1 - 1 - metricWidth;
    if (labelBudgetWithIndent >= minShortLabelCells && labelBudgetWithIndent > 0) {
      const truncatedLabel = truncateWithEllipsis(label, labelBudgetWithIndent, ellipsis);
      const truncatedWidth = measureWidth(truncatedLabel);
      const gapCount = rightAlign
        ? usableWidth - indentWidth - markerWidth - 1 - truncatedWidth - metricWidth
        : Math.min(2, usableWidth - indentWidth - markerWidth - 1 - truncatedWidth - metricWidth);
      return {
        indent: STAGE_INDENT,
        marker,
        between: ' ',
        label: truncatedLabel,
        gap: ' '.repeat(Math.max(1, gapCount)),
        metric: metricText,
      };
    }
  } else {
    const labelBudgetWithIndent = usableWidth - indentWidth - markerWidth - 1;
    if (labelBudgetWithIndent >= minShortLabelCells && labelBudgetWithIndent > 0) {
      const truncatedLabel = truncateWithEllipsis(label, labelBudgetWithIndent, ellipsis);
      return {
        indent: STAGE_INDENT,
        marker,
        between: ' ',
        label: truncatedLabel,
        gap: '',
        metric: '',
      };
    }
  }

  // 3. Last resort before dropping metric: drop 4-space indent when even a minimal truncated label cannot fit with indent
  if (metricWidth > 0) {
    const minNoIndent = markerWidth + 1 + labelWidth + 1 + metricWidth;
    if (minNoIndent <= usableWidth) {
      const gapCount = rightAlign
        ? usableWidth - markerWidth - 1 - labelWidth - metricWidth
        : Math.min(2, usableWidth - markerWidth - 1 - labelWidth - metricWidth);
      return {
        indent: '',
        marker,
        between: ' ',
        label,
        gap: ' '.repeat(Math.max(1, gapCount)),
        metric: metricText,
      };
    }
    const labelBudgetNoIndent = usableWidth - markerWidth - 1 - 1 - metricWidth;
    if (labelBudgetNoIndent >= minShortLabelCells && labelBudgetNoIndent > 0) {
      const truncatedLabel = truncateWithEllipsis(label, labelBudgetNoIndent, ellipsis);
      const truncatedWidth = measureWidth(truncatedLabel);
      const gapCount = rightAlign
        ? usableWidth - markerWidth - 1 - truncatedWidth - metricWidth
        : Math.min(2, usableWidth - markerWidth - 1 - truncatedWidth - metricWidth);
      return {
        indent: '',
        marker,
        between: ' ',
        label: truncatedLabel,
        gap: ' '.repeat(Math.max(1, gapCount)),
        metric: metricText,
      };
    }
  } else if (markerWidth + 1 + labelWidth <= usableWidth) {
    return {
      indent: '',
      marker,
      between: ' ',
      label,
      gap: '',
      metric: '',
    };
  }

  // 4. Drop metric and fit marker + truncated label (without indent on ultra-narrow widths)
  const labelBudgetNoMetric = usableWidth - markerWidth - 1;
  if (labelBudgetNoMetric > 0 && label) {
    const truncatedLabel = truncateWithEllipsis(label, labelBudgetNoMetric, ellipsis);
    if (truncatedLabel) {
      return {
        indent: '',
        marker,
        between: ' ',
        label: truncatedLabel,
        gap: '',
        metric: '',
      };
    }
  }

  // 5. Clip marker to available cells
  const clippedMarker = clipToWidth(marker, usableWidth);
  if (!clippedMarker) {
    return null;
  }
  return {
    indent: '',
    marker: clippedMarker,
    between: '',
    label: '',
    gap: '',
    metric: '',
  };
}

function styleFittedRow(fitted, { useColor, markerTone }) {
  if (!fitted) {
    return '';
  }
  let styledMarker = fitted.marker;
  if (useColor && styledMarker) {
    if (markerTone === 'success') {
      styledMarker = `${ANSI_GREEN}${styledMarker}${ANSI_RESET}`;
    } else if (markerTone === 'failure') {
      styledMarker = `${ANSI_RED}${styledMarker}${ANSI_RESET}`;
    }
  }
  return `${fitted.indent}${styledMarker}${fitted.between}${fitted.label}${fitted.gap}${fitted.metric}`;
}

function formatHeadingLine(body, { usableWidth, ellipsis, useColor }) {
  if (usableWidth <= 0) {
    return '';
  }
  const arrow = '==>';
  if (usableWidth <= arrow.length) {
    const clippedArrow = clipToWidth(arrow, usableWidth);
    if (!clippedArrow) {
      return '';
    }
    return useColor ? `${ANSI_BOLD_BLUE}${clippedArrow}${ANSI_RESET}` : clippedArrow;
  }

  const bodyBudget = usableWidth - arrow.length - 1;
  const styledArrow = useColor ? `${ANSI_BOLD_BLUE}${arrow}${ANSI_RESET}` : arrow;
  if (bodyBudget <= 0 || !body) {
    return styledArrow;
  }

  const fittedBody = truncateWithEllipsis(body, bodyBudget, ellipsis);
  return fittedBody ? `${styledArrow} ${fittedBody}` : styledArrow;
}

function formatHintLine(text, { usableWidth, ellipsis }) {
  if (usableWidth <= 0) {
    return '';
  }
  const textWidth = measureWidth(text);
  if (STAGE_INDENT.length + textWidth <= usableWidth) {
    return `${STAGE_INDENT}${text}`;
  }
  if (textWidth <= usableWidth) {
    return text;
  }
  return truncateWithEllipsis(text, usableWidth, ellipsis);
}

/**
 * Sanitize and redact a CLI diagnostic or error text without importing heavy runtime graphs.
 *
 * @param {unknown} text
 * @param {{ env?: Record<string, string | undefined>, projectRoot?: string, secrets?: string[] }} [options]
 * @returns {string}
 */
export function sanitizeCliText(text, { env = process.env, projectRoot, secrets = [] } = {}) {
  const { sanitizeDiagnostic } = buildSanitizer({
    env,
    extraSecrets: secrets,
    projectRoot,
  });
  return sanitizeDiagnostic(text);
}

/**
 * Create a single-invocation Homebrew-style CLI progress reporter.
 *
 * @param {{
 *   stream?: { write: (chunk: string) => unknown, isTTY?: boolean, columns?: number },
 *   env?: Record<string, string | undefined>,
 *   quiet?: boolean,
 *   unicode?: boolean,
 *   now?: () => number,
 *   setInterval?: typeof globalThis.setInterval,
 *   clearInterval?: typeof globalThis.clearInterval,
 *   projectRoot?: string,
 *   secrets?: string[],
 * }} [options]
 */
export function createProgress({
  stream = process.stderr,
  env = process.env,
  quiet = false,
  unicode,
  now = () => nodePerformance.now(),
  setInterval: setIntervalFn = globalThis.setInterval,
  clearInterval: clearIntervalFn = globalThis.clearInterval,
  projectRoot,
  secrets = [],
} = {}) {
  const isQuiet = Boolean(quiet);
  const isInteractive = !isQuiet && stream?.isTTY === true && !isCiActive(env) && !isDumbTerm(env);
  const useColor = isInteractive && !isNoColor(env);
  const useUnicode = detectUnicode(unicode, env);

  const spinnerFrames = useUnicode ? UNICODE_SPINNER_FRAMES : ASCII_SPINNER_FRAMES;
  const okMarker = useUnicode ? '✓' : '[ok]';
  const failMarker = useUnicode ? '✗' : '[failed]';
  const ellipsis = useUnicode ? '…' : '...';

  const { sanitizeDiagnostic, sanitizeLabel } = buildSanitizer({
    env,
    extraSecrets: secrets,
    projectRoot,
  });

  const originMs = now();
  const startedStageIds = new Set();
  /** @type {Array<{ record: { id: string, parentId: string | null, startMs: number, endMs: number, durationMs: number, status: 'ok' | 'failed' | 'cancelled' }, completed: boolean }>} */
  const timingEntries = [];

  /** @type {'idle' | 'active' | 'closed'} */
  let state = 'idle';
  let headingWritten = false;
  /** @type {string | null} */
  let headingCommand = null;
  let hasStartedAnyStage = false;
  let liveLineVisible = false;
  let spinnerIndex = 0;
  /** @type {ReturnType<typeof globalThis.setInterval> | null} */
  let timerHandle = null;

  /**
   * @type {{
   *   id: string,
   *   stageLabel: string,
   *   liveLabel: string,
   *   metric: ReturnType<typeof normalizeMetric>,
   *   entry: (typeof timingEntries)[number],
   *   activePhase: { id: string, entry: (typeof timingEntries)[number] } | null,
   * } | null}
   */
  let activeStage = null;

  function sampleNow() {
    return now() - originMs;
  }

  function writeStream(chunk) {
    if (chunk && stream && typeof stream.write === 'function') {
      stream.write(chunk);
    }
  }

  function stopTimer() {
    if (timerHandle !== null) {
      clearIntervalFn(timerHandle);
      timerHandle = null;
    }
  }

  function eraseLiveLine() {
    if (liveLineVisible) {
      writeStream(ANSI_ERASE_LINE);
      liveLineVisible = false;
    }
  }

  function renderLiveLine(currentMs) {
    if (!isInteractive || state !== 'active' || !activeStage) {
      return;
    }
    const usableWidth = readUsableWidth(stream);
    if (usableWidth <= 0) {
      eraseLiveLine();
      return;
    }
    const nowMs = typeof currentMs === 'number' ? currentMs : sampleNow();
    const elapsedMs = nowMs - activeStage.entry.record.startMs;
    const metricText = formatLiveMetric(activeStage.metric, elapsedMs);
    const frameMarker = spinnerFrames[spinnerIndex % spinnerFrames.length];
    const fitted = fitStageRow({
      marker: frameMarker,
      label: activeStage.liveLabel,
      metric: metricText,
      usableWidth,
      ellipsis,
      rightAlign: true,
    });
    if (!fitted) {
      eraseLiveLine();
      return;
    }
    const line = styleFittedRow(fitted, { useColor, markerTone: 'neutral' });
    writeStream(`${ANSI_ERASE_LINE}${line}`);
    liveLineVisible = true;
  }

  function startTimer() {
    if (!isInteractive || timerHandle !== null) {
      return;
    }
    timerHandle = setIntervalFn(() => {
      if (state !== 'active' || !activeStage) {
        stopTimer();
        return;
      }
      spinnerIndex = (spinnerIndex + 1) % spinnerFrames.length;
      renderLiveLine();
    }, SPINNER_INTERVAL_MS);
    if (timerHandle && typeof timerHandle.unref === 'function') {
      timerHandle.unref();
    }
  }

  function createTimingEntry(id, parentId, startMs) {
    const entry = {
      record: {
        id,
        parentId,
        startMs,
        endMs: startMs,
        durationMs: 0,
        status: /** @type {'ok' | 'failed' | 'cancelled'} */ ('ok'),
      },
      completed: false,
    };
    timingEntries.push(entry);
    return entry;
  }

  function completeTimingEntry(entry, endMs, status) {
    entry.record.endMs = endMs;
    entry.record.durationMs = endMs - entry.record.startMs;
    entry.record.status = status;
    entry.completed = true;
  }

  function closeActiveStage(endMs, status) {
    if (!activeStage) {
      return null;
    }
    stopTimer();
    const closing = activeStage;
    if (closing.activePhase) {
      completeTimingEntry(closing.activePhase.entry, endMs, status);
      closing.activePhase = null;
    }
    completeTimingEntry(closing.entry, endMs, status);
    activeStage = null;
    return closing;
  }

  function heading({ command, title, target, dryRun = false, includeDrafts = false } = {}) {
    if (state !== 'idle' || headingWritten || hasStartedAnyStage) {
      return;
    }
    const cmd = typeof command === 'string' ? command.trim().toLowerCase() : '';
    if (cmd !== 'build' && cmd !== 'edit' && cmd !== 'deploy') {
      return;
    }

    headingWritten = true;
    headingCommand = cmd;

    if (isQuiet) {
      return;
    }

    const safeTitle = sanitizeLabel(title, 'project');
    let body;
    if (cmd === 'build') {
      body = `Building ${safeTitle}${includeDrafts ? ' (including drafts)' : ''}`;
    } else if (cmd === 'edit') {
      body = `Starting editor for ${safeTitle}`;
    } else {
      const safeTarget = sanitizeLabel(target, 'target');
      body = dryRun
        ? `Dry-run deploy ${safeTitle} to ${safeTarget}`
        : `Deploying ${safeTitle} to ${safeTarget}`;
    }

    const usableWidth = readUsableWidth(stream);
    const line = formatHeadingLine(body, { usableWidth, ellipsis, useColor });
    if (line) {
      writeStream(`${line}\n`);
    }
  }

  function start(id, label, metric) {
    if (state !== 'idle') {
      return;
    }
    const stageId = typeof id === 'string' ? id.trim() : '';
    if (!stageId || startedStageIds.has(stageId)) {
      return;
    }

    startedStageIds.add(stageId);
    hasStartedAnyStage = true;
    const safeLabel = sanitizeLabel(label, 'Working');
    const normalizedMetric = normalizeMetric(metric);
    const startMs = sampleNow();
    const entry = createTimingEntry(stageId, null, startMs);

    state = 'active';
    spinnerIndex = 0;
    activeStage = {
      id: stageId,
      stageLabel: safeLabel,
      liveLabel: safeLabel,
      metric: normalizedMetric,
      entry,
      activePhase: null,
    };

    if (isQuiet) {
      return;
    }

    if (isInteractive) {
      renderLiveLine(startMs);
      startTimer();
    } else {
      const usableWidth = readUsableWidth(stream);
      const fitted = fitStageRow({
        marker: '-',
        label: safeLabel,
        metric: '',
        usableWidth,
        ellipsis,
        rightAlign: false,
      });
      const line = styleFittedRow(fitted, { useColor: false, markerTone: 'neutral' });
      if (line) {
        writeStream(`${line}\n`);
      }
    }
  }

  function phase(id, label, metric) {
    if (state !== 'active' || !activeStage) {
      return;
    }
    const phaseId = typeof id === 'string' ? id.trim() : '';
    if (!phaseId) {
      return;
    }

    const boundaryMs = sampleNow();
    if (activeStage.activePhase) {
      completeTimingEntry(activeStage.activePhase.entry, boundaryMs, 'ok');
    }
    const entry = createTimingEntry(phaseId, activeStage.id, boundaryMs);
    activeStage.activePhase = { id: phaseId, entry };

    const hasExplicitLabel =
      label !== undefined && label !== null && String(label).trim() !== '';
    activeStage.liveLabel = hasExplicitLabel
      ? sanitizeLabel(label, 'Working')
      : activeStage.stageLabel;
    activeStage.metric = normalizeMetric(metric);
  }

  function update(metric) {
    if (state !== 'active' || !activeStage) {
      return;
    }
    activeStage.metric = normalizeMetric(metric);
  }

  function writeStageResultRow({ marker, label, durationMs, markerTone }) {
    const durationText = formatFinalDuration(durationMs);
    const usableWidth = readUsableWidth(stream);
    const fitted = fitStageRow({
      marker,
      label,
      metric: durationText,
      usableWidth,
      ellipsis,
      rightAlign: isInteractive,
    });
    const line = styleFittedRow(fitted, { useColor: isInteractive && useColor, markerTone });
    if (isInteractive) {
      const prefix = liveLineVisible ? ANSI_ERASE_LINE : '';
      liveLineVisible = false;
      if (line) {
        writeStream(`${prefix}${line}\n`);
      } else if (prefix) {
        writeStream(prefix);
      }
    } else if (line) {
      writeStream(`${line}\n`);
    }
  }

  function done(label) {
    if (state !== 'active' || !activeStage) {
      return;
    }
    const endMs = sampleNow();
    const closing = closeActiveStage(endMs, 'ok');
    state = 'idle';

    if (isQuiet || !closing) {
      return;
    }

    const hasReplacement =
      label !== undefined && label !== null && String(label).trim() !== '';
    const finalLabel = hasReplacement
      ? sanitizeLabel(label, 'Working')
      : closing.stageLabel;

    writeStageResultRow({
      marker: okMarker,
      label: finalLabel,
      durationMs: closing.entry.record.durationMs,
      markerTone: 'success',
    });
  }

  function interrupt(write) {
    if (typeof write !== 'function') {
      return undefined;
    }
    const wasActiveInteractive = isInteractive && state === 'active' && Boolean(activeStage);
    if (liveLineVisible) {
      eraseLiveLine();
    }
    try {
      return write();
    } finally {
      if (wasActiveInteractive && state === 'active' && activeStage) {
        renderLiveLine();
      }
    }
  }

  function warn(text) {
    const sanitized = sanitizeDiagnostic(text).replace(/\n+$/, '');
    if (!sanitized) {
      return;
    }
    interrupt(() => {
      writeStream(`${sanitized}\n`);
    });
  }

  function fail(diagnostic) {
    if (state === 'closed') {
      return;
    }

    if (state === 'active' && activeStage) {
      const endMs = sampleNow();
      const closing = closeActiveStage(endMs, 'failed');

      if (!isQuiet && closing) {
        writeStageResultRow({
          marker: failMarker,
          label: closing.liveLabel,
          durationMs: closing.entry.record.durationMs,
          markerTone: 'failure',
        });
      }
    }

    state = 'closed';

    const sanitized = sanitizeDiagnostic(diagnostic).replace(/\n+$/, '');
    if (sanitized) {
      writeStream(`${sanitized}\n`);
    }
  }

  function cancel() {
    if (state === 'closed') {
      return;
    }
    if (state === 'active' && activeStage) {
      const endMs = sampleNow();
      closeActiveStage(endMs, 'cancelled');
    }
    eraseLiveLine();
    state = 'closed';
  }

  function finish() {
    if (state === 'closed') {
      return;
    }
    if (state === 'active' && activeStage) {
      const endMs = sampleNow();
      closeActiveStage(endMs, 'cancelled');
      eraseLiveLine();
      state = 'closed';
      return;
    }

    state = 'closed';
    if (isInteractive && headingCommand === 'build') {
      const usableWidth = readUsableWidth(stream);
      const hintLine = formatHintLine('Next: gutendocs preview', { usableWidth, ellipsis });
      if (hintLine) {
        writeStream(`${hintLine}\n`);
      }
    }
  }

  function getTimings() {
    return timingEntries
      .filter((entry) => entry.completed)
      .map(({ record }) => ({
        id: record.id,
        parentId: record.parentId,
        startMs: record.startMs,
        endMs: record.endMs,
        durationMs: record.durationMs,
        status: record.status,
      }));
  }

  return {
    heading,
    start,
    phase,
    update,
    done,
    interrupt,
    warn,
    fail,
    cancel,
    finish,
    getTimings,
  };
}
