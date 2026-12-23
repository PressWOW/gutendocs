const REDACTED = '[REDACTED]';

/** Keys disallowed in committed/config deploy options to prevent plaintext secrets. */
const FORBIDDEN_OPTION_KEYS = new Set([
  'password',
  'passwd',
  'passphrase',
  'privatekey',
  'private_key',
  'secret',
  'secretkey',
  'secret_key',
  'token',
  'accesstoken',
  'access_token',
  'apikey',
  'api_key',
  'authorization',
  'credentials',
]);

const ENV_SECRET_NAME_RE = /(?:SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PRIVATE_KEY|API_KEY|AUTH_KEY)/i;

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_HEADER_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const URL_CREDENTIALS_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/g;
const AUTH_HEADER_RE = /\b(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s'"]+)/gi;
const BEARER_RE = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/g;
const KV_SECRET_RE = /\b(password|passwd|passphrase|secret|token|api[_-]?key|private[_-]?key|access[_-]?token)(\s*[:=]\s*)(?:"([^"]*)"|'([^']*)'|([^\s,;'"`]+))/gi;
const KNOWN_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/g;

/**
 * Collect sensitive environment variable values that should be actively scrubbed from logs/errors.
 *
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {string[]}
 */
export function collectEnvSecrets(env = process.env) {
  /** @type {Set<string>} */
  const secrets = new Set();
  if (!env || typeof env !== 'object') {
    return [];
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value.length < 4) {
      continue;
    }
    if (ENV_SECRET_NAME_RE.test(key) || PEM_HEADER_RE.test(value)) {
      secrets.add(value);
      // Also scrub individual non-trivial lines of multi-line secrets (e.g. PEM body lines)
      if (value.includes('\n')) {
        for (const line of value.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.length >= 12) {
            secrets.add(trimmed);
          }
        }
      }
    }
  }
  // Longest first so shorter substrings do not partially break longer replacements
  return [...secrets].sort((a, b) => b.length - a.length);
}

/**
 * Redact credentials, private keys, tokens, URL passwords, and known env secret values from text.
 *
 * @param {string} input
 * @param {string[]} [extraSecrets=[]]
 * @returns {string}
 */
export function redactSecrets(input, extraSecrets = []) {
  if (typeof input !== 'string' || input.length === 0) {
    return '';
  }

  let output = input;

  // 1. Exact literal redaction for known secret values (longest first)
  if (Array.isArray(extraSecrets) && extraSecrets.length > 0) {
    const sorted = [...new Set(extraSecrets)]
      .filter((s) => typeof s === 'string' && s.length >= 4)
      .sort((a, b) => b.length - a.length);
    for (const secret of sorted) {
      if (output.includes(secret)) {
        output = output.split(secret).join(REDACTED);
      }
    }
  }

  // 2. Pattern-based redaction
  output = output.replace(PEM_BLOCK_RE, REDACTED);
  output = output.replace(URL_CREDENTIALS_RE, `$1${REDACTED}$3`);
  output = output.replace(AUTH_HEADER_RE, `$1${REDACTED}`);
  output = output.replace(BEARER_RE, `$1${REDACTED}`);
  output = output.replace(KNOWN_TOKEN_RE, REDACTED);
  output = output.replace(KV_SECRET_RE, (_match, key, sep) => `${key}${sep}${REDACTED}`);

  return output;
}

/**
 * Wrap a log function so every emitted line is redacted before reaching stdout/stderr.
 *
 * @param {((message: string) => void) | undefined} log
 * @param {string[]} [extraSecrets=[]]
 * @returns {(message: string) => void}
 */
export function createRedactedLogger(log, extraSecrets = []) {
  const sink = typeof log === 'function' ? log : () => {};
  return (message) => {
    sink(redactSecrets(String(message), extraSecrets));
  };
}

/**
 * Recursively inspect a target options object and throw if plaintext secrets are embedded.
 *
 * @param {unknown} value
 * @param {string} [prefix='options']
 * @returns {string | null} Offending key path if found, otherwise null
 */
export function findPlaintextSecretInOptions(value, prefix = 'options') {
  if (typeof value === 'string') {
    if (PEM_HEADER_RE.test(value) || URL_CREDENTIALS_RE.test(value)) {
      // Reset lastIndex because URL_CREDENTIALS_RE has /g
      URL_CREDENTIALS_RE.lastIndex = 0;
      return prefix;
    }
    URL_CREDENTIALS_RE.lastIndex = 0;
    return null;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findPlaintextSecretInOptions(value[i], `${prefix}[${i}]`);
      if (hit) {
        return hit;
      }
    }
    return null;
  }

  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      const normalized = key.toLowerCase();
      if (FORBIDDEN_OPTION_KEYS.has(normalized)) {
        return `${prefix}.${key}`;
      }
      const hit = findPlaintextSecretInOptions(entry, `${prefix}.${key}`);
      if (hit) {
        return hit;
      }
    }
  }

  return null;
}
