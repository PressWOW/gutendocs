import os from 'node:os';
import path from 'node:path';

const REDACTED = '[REDACTED]';
const ENV_SECRET_NAME_RE = /(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PRIVATE_KEY|API_KEY|AUTH_KEY|COOKIE|CREDENTIALS)/i;
const PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

const SECRET_REPLACEMENTS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[^\r\n]*)/g, REDACTED],
  [/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/g, `$1${REDACTED}$3`],
  [/([?&](?:token|access_token|api_key|apikey|secret|password|passwd|passphrase|auth|key|session)=)([^&\s#'"]+)/gi, `$1${REDACTED}`],
  [/(#_?[A-Za-z0-9_-]{16,})/g, `#${REDACTED}`],
  [/\b((?:Proxy-)?Authorization\s*:\s*(?:Bearer|Basic|Token|Digest)\s+|x-api-key\s*:\s*)([^\s'"\r\n]+)/gi, `$1${REDACTED}`],
  [/\b(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/g, `$1${REDACTED}`],
  [/\b((?:Set-)?Cookie\s*:\s*|x-gutendocs-(?:(?:internal|login|proxy)-secret|health-challenge)\s*:\s*)([^\r\n]+)/gi, `$1${REDACTED}`],
  [/\b((?:gutendocs_gateway_session|wordpress_logged_in_[a-f0-9]+|wordpress_sec_[a-f0-9]+|wordpress_[a-f0-9]+|PHPSESSID)=)[^;\s'"]+/gi, `$1${REDACTED}`],
  [/\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/g, REDACTED],
  [/(passphrase\s+for\s+[^:\r\n]+:\s*)([^\r\n]+)/gi, `$1${REDACTED}`],
  [
    /\b([A-Za-z0-9_-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key|auth[_-]?key|credentials))(\s*[:=]\s*)(?:"([^"]*)"|'([^']*)'|([^\s,;'"`]+))/gi,
    (_m, key, sep) => `${key}${sep}${REDACTED}`,
  ],
  [/(^|\s)(--(?:password|passphrase|token|secret|api-key)\s+|sshpass\s+(?:-p|--password)\s+)(?:"[^"]*"|'[^']*'|[^\s]+)/gi, `$1$2${REDACTED}`],
];

const TERMINAL_ESCAPE_RE = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x07\x9c]*(?:\x1b\\|\x07|\x9c|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b(?:[ -/]+[@-~]|[@-Z\\-_])|[\u202A-\u202E\u2066-\u2069]/g;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;
const SUSPICIOUS_LABEL_RE = /\n\s*at\s+\S+\s*\(|^\s*[\[{][\s\S]*["']\s*:\s*[\s\S]*[\]}]\s*$/;
const URL_SCHEME_RE = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+/;
const PATH_SEG = '[^\\s\'",;:()\\[\\]{}<>]*';
const CACHE_SUB = `(?:\\.wordpress-playground|\\.cache|\\.npm|Library[/\\\\]Caches|\\.local[/\\\\]share|AppData[/\\\\]Local)(?:[/\\\\]${PATH_SEG})?`;

const GENERIC_PATH_RULES = [
  [new RegExp(`(?:~|(?:\\/${PATH_SEG}|[A-Za-z]:\\\\${PATH_SEG}))[/\\\\]\\.ssh(?:[/\\\\]${PATH_SEG})?`, 'g'), '<ssh>'],
  [new RegExp(`(?:(?:~|\\/|[A-Za-z]:\\\\|\\.{1,2}[/\\\\])${PATH_SEG}?[/\\\\])?node_modules[/\\\\][^\\s'",;:()\\[\\]{}<>]+`, 'g'), '<dependency>'],
  [new RegExp(`(?:~|(?:\\/(?:home|Users)\\/[^/\\s'",;:()\\[\\]{}<>]+|\\/root|[A-Za-z]:\\\\Users\\\\[^\\\\\\s'",;:()\\[\\]{}<>]+))[/\\\\]${CACHE_SUB}`, 'g'), '<cache>'],
  [/(?:\/(?:private\/)?(?:var\/)?tmp|\/var\/folders|[A-Za-z]:\\Users\\[^\\\s'",;:()\[\]{}<>]+\\AppData\\Local\\Temp)(?:[/\\][^\s'",;:()\[\]{}<>]+)+/g, '<temp>'],
];

const HEADING_COMMANDS = new Set(['build', 'edit', 'deploy', 'preview', 'update-wordpress']);

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveDir(value, fallbackFn) {
  try {
    const raw = typeof value === 'string' && value.trim() ? value : fallbackFn();
    return raw.replace(/[\\/]+$/, '');
  } catch {
    return null;
  }
}

function collectKnownSecrets(env, extraSecrets) {
  const secrets = new Set();
  const addSecret = (value) => {
    if (typeof value !== 'string' || value.length < 4) return;
    secrets.add(value);
    if (!value.includes('\n')) return;
    for (const line of value.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length >= 12) secrets.add(trimmed);
    }
  };

  if (env && typeof env === 'object') {
    for (const [key, value] of Object.entries(env)) {
      if (typeof value === 'string' && (ENV_SECRET_NAME_RE.test(key) || PEM_HEADER_RE.test(value))) {
        addSecret(value);
      }
    }
  }
  if (Array.isArray(extraSecrets)) {
    for (const value of extraSecrets) addSecret(value);
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

function buildSanitizer({ env, extraSecrets, projectRoot }) {
  const knownSecrets = collectKnownSecrets(env, extraSecrets);
  const root = typeof projectRoot === 'string' && projectRoot.trim()
    ? path.resolve(projectRoot).replace(/[\\/]+$/, '')
    : null;
  const home = resolveDir(env?.HOME || env?.USERPROFILE, os.homedir);
  const tmp = resolveDir(env?.TMPDIR || env?.TMP || env?.TEMP, os.tmpdir);
  const rootRe = root ? new RegExp(`${escapeRegExp(root)}[/\\\\]([^\\s'",;:()\\[\\]{}<>]+)`, 'g') : null;

  const pathRules = [];
  if (home) pathRules.push([new RegExp(`${escapeRegExp(home)}[/\\\\]\\.ssh(?:[/\\\\]${PATH_SEG})?`, 'g'), '<ssh>']);
  pathRules.push(GENERIC_PATH_RULES[0], GENERIC_PATH_RULES[1]);
  if (home) pathRules.push([new RegExp(`${escapeRegExp(home)}[/\\\\]${CACHE_SUB}`, 'g'), '<cache>']);
  pathRules.push(GENERIC_PATH_RULES[2]);
  if (tmp) pathRules.push([new RegExp(`${escapeRegExp(tmp)}(?:[/\\\\][^\\s'",;:()\\[\\]{}<>]+)+`, 'g'), '<temp>']);
  pathRules.push(GENERIC_PATH_RULES[3]);

  function redactSecrets(text) {
    let out = text;
    for (const secret of knownSecrets) {
      if (out.includes(secret)) out = out.split(secret).join(REDACTED);
    }
    for (const [pattern, replacement] of SECRET_REPLACEMENTS) {
      out = out.replace(pattern, replacement);
    }
    return out;
  }

  function sanitizePaths(text) {
    let out = text;
    if (rootRe) {
      out = out.replace(rootRe, (match, rel) => {
        if (/(?:^|[/\\])(?:node_modules|\.ssh)(?:[/\\]|$)/.test(rel)) return match;
        return rel.replace(/\\/g, '/');
      });
    }
    for (const [pattern, replacement] of pathRules) {
      out = out.replace(pattern, (match) => {
        const trailingDots = match.match(/\.+$/)?.[0] ?? '';
        return trailingDots.length === match.length ? match : `${replacement}${trailingDots}`;
      });
    }
    return out;
  }

  function sanitizeDiagnostic(input) {
    if (input == null) return '';
    const cleaned = String(input)
      .replace(/\r\n?/g, '\n')
      .replace(TERMINAL_ESCAPE_RE, '')
      .replace(/\t/g, '  ')
      .replace(CONTROL_CHAR_RE, '');
    return sanitizePaths(redactSecrets(cleaned));
  }

  function sanitizeLabel(input, fallback = 'Working') {
    if (input == null) return fallback;
    const stripped = String(input).replace(TERMINAL_ESCAPE_RE, '');
    if (SUSPICIOUS_LABEL_RE.test(stripped)) return fallback;
    const flat = stripped
      .replace(/[\r\n\u2028\u2029\t]+/g, ' ')
      .replace(CONTROL_CHAR_RE, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!flat || URL_SCHEME_RE.test(flat)) return fallback;
    const redacted = redactSecrets(flat);
    if (redacted !== flat || redacted.includes(REDACTED)) return fallback;
    const safe = sanitizePaths(redacted);
    return !safe || safe.includes('<ssh>') ? fallback : safe;
  }

  return { sanitizeDiagnostic, sanitizeLabel };
}

function formatBytes(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let unitIndex = 0;
  let value = bytes;
  while (unitIndex < units.length - 1 && value >= 1024) {
    value /= 1024;
    unitIndex += 1;
  }
  if (unitIndex === 0) return `${value} B`;
  let rounded = Math.round(value * 10) / 10;
  if (rounded >= 1024 && unitIndex < units.length - 1) {
    unitIndex += 1;
    rounded = Math.round((value / 1024) * 10) / 10;
  }
  const formatted = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, '');
  return `${formatted} ${units[unitIndex]}`;
}

function isSafeIntAtLeast(value, min) {
  return Number.isSafeInteger(value) && value >= min;
}

function formatMetric(metric) {
  if (!metric || typeof metric !== 'object') return null;
  const hasCount = 'current' in metric || 'total' in metric;
  const hasBytes = 'bytes' in metric || 'totalBytes' in metric;
  if (hasCount === hasBytes) return null;
  if (hasCount) {
    const validCount = isSafeIntAtLeast(metric.current, 0)
      && isSafeIntAtLeast(metric.total, 1)
      && metric.current <= metric.total;
    return validCount ? `${metric.current} / ${metric.total}` : null;
  }
  if (!isSafeIntAtLeast(metric.bytes, 0)) return null;
  if (metric.totalBytes == null) return formatBytes(metric.bytes);
  if (isSafeIntAtLeast(metric.totalBytes, 1) && metric.bytes <= metric.totalBytes) {
    return `${formatBytes(metric.bytes)} / ${formatBytes(metric.totalBytes)}`;
  }
  return null;
}

function formatHeadingBody({ cmd, title, target, dryRun, includeDrafts }) {
  const draftsSuffix = includeDrafts ? ' (including drafts)' : '';
  if (cmd === 'build') return `Building ${title}${draftsSuffix}`;
  if (cmd === 'edit') return `Starting editor for ${title}`;
  if (cmd === 'preview') return `Previewing ${title}${draftsSuffix}`;
  if (cmd === 'update-wordpress') return `Updating WordPress for ${title}`;
  return `${dryRun ? 'Dry-run deploy' : 'Deploying'} ${title} to ${target}`;
}

export function sanitizeCliText(text, { env = process.env, projectRoot, secrets = [] } = {}) {
  return buildSanitizer({ env, extraSecrets: secrets, projectRoot }).sanitizeDiagnostic(text);
}

export function createProgress({
  stream = process.stderr,
  env = process.env,
  quiet = false,
  projectRoot,
  secrets = [],
} = {}) {
  const isQuiet = Boolean(quiet);
  const ci = String(env?.CI ?? '').trim().toLowerCase();
  const term = String(env?.TERM ?? '').trim().toLowerCase();
  const isInteractive = !isQuiet && stream?.isTTY === true
    && (!ci || ci === '0' || ci === 'false')
    && term !== 'dumb';

  const locale = [env?.LC_ALL, env?.LC_CTYPE, env?.LANG].find((v) => typeof v === 'string' && v.trim());
  const supportsUtf8 = Boolean(locale && /utf-?8/i.test(locale));
  const okMark = supportsUtf8 ? '✓' : '[ok]';
  const failMark = supportsUtf8 ? '✗' : '[failed]';

  const { sanitizeDiagnostic, sanitizeLabel } = buildSanitizer({ env, extraSecrets: secrets, projectRoot });
  const startedIds = new Set();
  let closed = false;
  let headingCommand = null;
  let active = null;

  function write(line) {
    if (line && typeof stream?.write === 'function') stream.write(line);
  }

  function emitStage(label, metric) {
    if (!isQuiet) write(`    - ${label}${metric ? `  ${metric}` : ''}\n`);
  }

  function pickLabel(label, fallback) {
    return label != null && String(label).trim() ? sanitizeLabel(label, 'Working') : fallback;
  }

  function emitDiagnostic(text) {
    const cleaned = sanitizeDiagnostic(text).replace(/\n+$/, '');
    if (cleaned) write(`${cleaned}\n`);
  }

  function close() {
    const previous = active;
    active = null;
    closed = true;
    return previous;
  }

  return {
    heading({ command, title, target, dryRun = false, includeDrafts = false } = {}) {
      const cmd = typeof command === 'string' ? command.trim().toLowerCase() : '';
      if (closed || active || headingCommand || startedIds.size > 0 || !HEADING_COMMANDS.has(cmd)) return;
      headingCommand = cmd;
      if (isQuiet) return;
      const body = formatHeadingBody({
        cmd,
        title: sanitizeLabel(title, 'project'),
        target: sanitizeLabel(target, 'target'),
        dryRun,
        includeDrafts,
      });
      write(`==> ${body}\n`);
    },

    start(id, label, metric) {
      const stageId = typeof id === 'string' ? id.trim() : '';
      if (closed || active || !stageId || startedIds.has(stageId)) return;
      startedIds.add(stageId);
      const safeLabel = sanitizeLabel(label, 'Working');
      active = { stageLabel: safeLabel, liveLabel: safeLabel, lastMetric: formatMetric(metric) };
      emitStage(active.liveLabel, active.lastMetric);
    },

    phase(id, label, metric) {
      if (closed || !active || typeof id !== 'string' || !id.trim()) return;
      const nextLabel = pickLabel(label, active.stageLabel);
      const nextMetric = formatMetric(metric);
      if (nextLabel === active.liveLabel && nextMetric === active.lastMetric) return;
      active.liveLabel = nextLabel;
      active.lastMetric = nextMetric;
      emitStage(active.liveLabel, active.lastMetric);
    },

    update(metric) {
      if (closed || !active) return;
      const formatted = formatMetric(metric);
      if (formatted && formatted !== active.lastMetric) {
        active.lastMetric = formatted;
        emitStage(active.liveLabel, formatted);
      }
    },

    done(label) {
      if (closed || !active) return;
      const finalLabel = pickLabel(label, active.stageLabel);
      active = null;
      if (!isQuiet) write(`    ${okMark} ${finalLabel}\n`);
    },

    warn: emitDiagnostic,

    fail(text) {
      if (closed) return;
      const previous = close();
      if (previous && !isQuiet) write(`    ${failMark} ${previous.liveLabel}\n`);
      emitDiagnostic(text);
    },

    cancel() {
      if (closed) return;
      const previous = close();
      if (!isQuiet && (previous || headingCommand || startedIds.size > 0)) {
        write(`    Cancelled${previous ? `: ${previous.liveLabel}` : ''}\n`);
      }
    },

    finish() {
      if (closed) return;
      const previous = close();
      if (!previous && isInteractive && headingCommand === 'build') {
        write('    Next: gutendocs preview\n');
      }
    },
  };
}
