import { redactSecrets } from './redact.js';

const MAX_CAUSE_DEPTH = 4;

/**
 * Produce a credential-safe copy of an error cause so `console.error` / `util.inspect`
 * never prints raw secrets from underlying errors.
 *
 * @param {unknown} cause
 * @param {string[]} extraSecrets
 * @param {number} [depth=0]
 * @returns {unknown}
 */
function sanitizeCause(cause, extraSecrets, depth = 0) {
  if (cause === undefined || cause === null || depth >= MAX_CAUSE_DEPTH) {
    return undefined;
  }

  if (typeof cause === 'string') {
    return redactSecrets(cause, extraSecrets);
  }

  if (cause instanceof Error) {
    const safeMsg = redactSecrets(cause.message || '', extraSecrets);
    const nested = cause.cause !== undefined ? sanitizeCause(cause.cause, extraSecrets, depth + 1) : undefined;
    const sanitized = new Error(safeMsg, nested !== undefined ? { cause: nested } : undefined);
    sanitized.name = cause.name || 'Error';

    // Copy safe non-secret diagnostic properties
    const record = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (cause));
    const target = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (sanitized));
    for (const prop of ['code', 'errno', 'syscall', 'stage']) {
      if (typeof record[prop] === 'string' || typeof record[prop] === 'number') {
        target[prop] = typeof record[prop] === 'string'
          ? redactSecrets(/** @type {string} */ (record[prop]), extraSecrets)
          : record[prop];
      }
    }

    if (typeof cause.stack === 'string') {
      sanitized.stack = redactSecrets(cause.stack, extraSecrets);
    }
    return sanitized;
  }

  if (typeof cause === 'number' || typeof cause === 'boolean') {
    return cause;
  }

  return undefined;
}

/**
 * Structured error thrown by the Gutendocs deploy pipeline and adapters.
 * All user-facing text and causes are automatically redacted to prevent credential leaks.
 */
export class DeployError extends Error {
  /**
   * @param {string} message - Human-readable error message
   * @param {object} [details]
   * @param {string} [details.code] - Machine-readable error code
   * @param {string} [details.stage] - Failing stage (e.g. 'config', 'resolve', 'validate', 'build', 'manifest', 'plan', 'deploy', 'state')
   * @param {string} [details.target] - Deploy target name
   * @param {string} [details.plugin] - Deploy plugin slug
   * @param {string} [details.path] - Related filesystem or remote path
   * @param {string} [details.hint] - Actionable corrective step
   * @param {string[]} [details.affectedFiles] - Relative POSIX paths modified before failure/abort
   * @param {unknown} [details.cause] - Underlying error cause (automatically redacted)
   * @param {string[]} [details.extraSecrets] - Additional secret literals to scrub
   */
  constructor(message, details = {}) {
    const extraSecrets = details.extraSecrets ?? [];
    const safeMessage = redactSecrets(String(message), extraSecrets);
    const safeCause = details.cause !== undefined ? sanitizeCause(details.cause, extraSecrets) : undefined;
    super(safeMessage, safeCause !== undefined ? { cause: safeCause } : undefined);
    this.name = 'DeployError';
    /** @type {string} */
    this.code = details.code ?? 'DEPLOY_ERROR';
    /** @type {string} */
    this.stage = details.stage ?? 'deploy';
    /** @type {string | undefined} */
    this.target = details.target;
    /** @type {string | undefined} */
    this.plugin = details.plugin;
    /** @type {string | undefined} */
    this.path = details.path ? redactSecrets(String(details.path), extraSecrets) : undefined;
    /** @type {string | undefined} */
    this.hint = details.hint ? redactSecrets(String(details.hint), extraSecrets) : undefined;
    /** @type {string[]} */
    this.affectedFiles = Array.isArray(details.affectedFiles)
      ? Object.freeze([...new Set(details.affectedFiles)].sort())
      : Object.freeze([]);
  }
}

/**
 * Wrap an unknown error as a redacted DeployError while preserving DeployError metadata.
 *
 * @param {unknown} error
 * @param {object} [fallback]
 * @param {string} [fallback.code]
 * @param {string} [fallback.stage]
 * @param {string} [fallback.target]
 * @param {string} [fallback.plugin]
 * @param {string} [fallback.path]
 * @param {string} [fallback.hint]
 * @param {string[]} [fallback.affectedFiles]
 * @param {string[]} [fallback.extraSecrets]
 * @returns {DeployError}
 */
export function toDeployError(error, fallback = {}) {
  const extraSecrets = fallback.extraSecrets ?? [];
  if (error instanceof DeployError) {
    const mergedAffected = fallback.affectedFiles?.length
      ? [...new Set([...error.affectedFiles, ...fallback.affectedFiles])].sort()
      : [...error.affectedFiles];
    return new DeployError(error.message, {
      code: error.code,
      stage: error.stage || fallback.stage,
      target: error.target ?? fallback.target,
      plugin: error.plugin ?? fallback.plugin,
      path: error.path ?? fallback.path,
      hint: error.hint ?? fallback.hint,
      affectedFiles: mergedAffected,
      cause: error.cause,
      extraSecrets,
    });
  }

  const rawMessage = error instanceof Error ? error.message : String(error);
  return new DeployError(rawMessage, {
    code: fallback.code ?? 'DEPLOY_ERROR',
    stage: fallback.stage ?? 'deploy',
    target: fallback.target,
    plugin: fallback.plugin,
    path: fallback.path,
    hint: fallback.hint,
    affectedFiles: fallback.affectedFiles,
    cause: error,
    extraSecrets,
  });
}
