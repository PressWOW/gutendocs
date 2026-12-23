import { compareUtf8Bytes } from './ids.js';

export const DIAGNOSTIC_CODES = Object.freeze({
  // Errors
  INVALID_TARGET: 'invalid-target',
  BROKEN_LINK: 'broken-link',
  DRAFT_LINK: 'draft-link',
  BROKEN_ANCHOR: 'broken-anchor',
  MISSING_ASSET: 'missing-asset',
  UNSAFE_ASSET: 'unsafe-asset',
  ALIAS_INVALID: 'alias-invalid',
  ALIAS_DUPLICATE: 'alias-duplicate',
  ALIAS_COLLISION: 'alias-collision',
  ALIAS_SELF: 'alias-self',
  ALIAS_CYCLE: 'alias-cycle',
  ALIAS_CHAIN: 'alias-chain',
  ALIAS_DEAD_TARGET: 'alias-dead-target',
  ROUTE_CONFLICT: 'route-conflict',
  PARENT_INVALID: 'parent-invalid',
  PARSE_INVALID: 'parse-invalid',
  METADATA_INVALID: 'metadata-invalid',
  DOCUMENT_READ: 'document-read',
  // Warnings
  ALIAS_LINK: 'alias-link',
  UNVERIFIED_DYNAMIC_TARGET: 'unverified-dynamic-target',
});

/**
 * Create a normalized diagnostic object with 1-based line/column and POSIX file path.
 *
 * @param {{
 *   severity?: 'error' | 'warning',
 *   code: string,
 *   file?: string,
 *   line?: number,
 *   column?: number,
 *   target?: string | null,
 *   message: string,
 *   fix?: string | null,
 * }} input
 */
export function createDiagnostic({
  severity = 'error',
  code,
  file = '',
  line = 1,
  column = 1,
  target = null,
  message,
  fix = null,
}) {
  return {
    severity: severity === 'warning' ? 'warning' : 'error',
    code: String(code),
    file: String(file ?? '').replace(/\\/g, '/'),
    line: Number.isInteger(line) && line >= 1 ? line : 1,
    column: Number.isInteger(column) && column >= 1 ? column : 1,
    target: target === undefined ? null : target,
    message: String(message ?? ''),
    fix: fix === undefined ? null : fix,
  };
}

/**
 * Deterministically compare two diagnostics by UTF-8 file, numeric line, numeric column,
 * code, target, message, and severity.
 *
 * @param {ReturnType<typeof createDiagnostic>} a
 * @param {ReturnType<typeof createDiagnostic>} b
 * @returns {number}
 */
export function compareDiagnostics(a, b) {
  const byFile = compareUtf8Bytes(String(a?.file ?? ''), String(b?.file ?? ''));
  if (byFile !== 0) return byFile;

  const lineA = Number.isInteger(a?.line) ? a.line : 1;
  const lineB = Number.isInteger(b?.line) ? b.line : 1;
  if (lineA !== lineB) return lineA - lineB;

  const colA = Number.isInteger(a?.column) ? a.column : 1;
  const colB = Number.isInteger(b?.column) ? b.column : 1;
  if (colA !== colB) return colA - colB;

  const byCode = compareUtf8Bytes(String(a?.code ?? ''), String(b?.code ?? ''));
  if (byCode !== 0) return byCode;

  const byTarget = compareUtf8Bytes(String(a?.target ?? ''), String(b?.target ?? ''));
  if (byTarget !== 0) return byTarget;

  const byMsg = compareUtf8Bytes(String(a?.message ?? ''), String(b?.message ?? ''));
  if (byMsg !== 0) return byMsg;

  return compareUtf8Bytes(String(a?.severity ?? ''), String(b?.severity ?? ''));
}

/**
 * Return a new array of diagnostics sorted in deterministic order.
 *
 * @param {Array<ReturnType<typeof createDiagnostic>>} list
 * @returns {Array<ReturnType<typeof createDiagnostic>>}
 */
export function sortDiagnostics(list) {
  return [...list].sort(compareDiagnostics);
}
