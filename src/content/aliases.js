import { getReservedOutputPaths } from '../config/index.js';
import { createDiagnostic, DIAGNOSTIC_CODES, sortDiagnostics } from './diagnostics.js';
import { compareUtf8Bytes } from './ids.js';
import { metadataLocation } from './metadata.js';
import { normalizeAliasRoute as normalizeRegistryAliasRoute } from './registry.js';

const DEFAULT_RESERVED_PATHS = Object.freeze([
  'assets',
  'pagefind',
  'sitemap.xml',
  'robots.txt',
  'feed.xml',
  'pages/feed.xml',
  'posts/feed.xml',
]);

export class AliasError extends SyntaxError {
  constructor(message, { code = DIAGNOSTIC_CODES.ALIAS_INVALID, target = null, fix = null } = {}) {
    super(message);
    this.name = 'AliasError';
    this.code = code;
    this.target = target;
    this.fix = fix;
  }
}

function buildReservedSet(reservedPaths = []) {
  const set = new Set(DEFAULT_RESERVED_PATHS);
  if (reservedPaths) {
    for (const item of reservedPaths) {
      const cleaned = String(item ?? '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^\/+|\/+$/g, '')
        .toLowerCase();
      if (cleaned) set.add(cleaned);
    }
  }
  return set;
}

/**
 * Validate and normalize a site-root-relative literal alias route via the shared
 * metadata registry validator, classifying reserved-output collisions separately.
 *
 * @param {unknown} raw
 * @param {Set<string>} reservedSet
 * @returns {string} normalized route starting and ending with `/`
 */
function normalizeAliasRouteWithSet(raw, reservedSet) {
  try {
    return normalizeRegistryAliasRoute(raw, reservedSet);
  } catch (err) {
    const target = raw == null ? null : String(raw);
    const isCollision =
      typeof err?.message === 'string' && err.message.includes('collides with reserved');
    throw new AliasError(err?.message ?? `Invalid alias "${target}".`, {
      code: isCollision ? DIAGNOSTIC_CODES.ALIAS_COLLISION : DIAGNOSTIC_CODES.ALIAS_INVALID,
      target,
      fix: err?.fix ?? null,
    });
  }
}

export function normalizeAlias(raw, reservedPaths = []) {
  return normalizeAliasRouteWithSet(raw, buildReservedSet(reservedPaths));
}

export { normalizeRegistryAliasRoute as normalizeAliasRoute };

/**
 * Validate frontmatter aliases across all project documents (including drafts).
 *
 * @param {Array<object>} documents
 * @param {{ reservedPaths?: Iterable<string>, siteUrl?: string|null, config?: object }} [options]
 * @returns {{
 *   redirects: Array<{ from: string, to: string, status: 301 }>,
 *   aliasMap: Map<string, {
 *     from: string,
 *     to: string,
 *     ownerKey: string,
 *     ownerRoute: string,
 *     ownerStatus: string,
 *     file: string,
 *     line: number,
 *     column: number,
 *   }>,
 *   diagnostics: Array<ReturnType<typeof createDiagnostic>>,
 * }}
 */
export function validateAliases(documents, { reservedPaths, config } = {}) {
  const effectiveReserved =
    reservedPaths !== undefined
      ? reservedPaths
      : config
        ? getReservedOutputPaths(config)
        : DEFAULT_RESERVED_PATHS;
  const reservedSet = buildReservedSet(effectiveReserved);

  const docs = [...(documents ?? [])].sort((a, b) =>
    compareUtf8Bytes(String(a.relPath ?? a.key ?? ''), String(b.relPath ?? b.key ?? '')),
  );

  const liveRoutes = new Map();
  for (const doc of docs) {
    if (doc.public === false) continue;
    if (typeof doc.route === 'string' && doc.route.length > 0) {
      liveRoutes.set(doc.route.toLowerCase(), doc);
    }
  }

  const diagnostics = [];
  const candidates = [];
  const seenFrom = new Map();

  for (const doc of docs) {
    if (doc.public === false) continue;
    const rawAliases = doc?.metadata?.aliases;
    if (!Array.isArray(rawAliases) || rawAliases.length === 0) continue;

    const file = doc.relPath ?? doc.path ?? '';
    const ownerRoute = typeof doc.route === 'string' && doc.route.length > 0 ? doc.route : null;
    const ownerStatus = doc.metadata?.status ?? 'publish';

    for (let i = 0; i < rawAliases.length; i += 1) {
      const raw = rawAliases[i];
      const { line, column } = metadataLocation(doc, `aliases[${i}]`);

      let from;
      try {
        from = normalizeAliasRouteWithSet(raw, reservedSet);
      } catch (err) {
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code: err?.code ?? DIAGNOSTIC_CODES.ALIAS_INVALID,
            file,
            line,
            column,
            target: typeof raw === 'string' ? raw : String(raw),
            message: err.message,
            fix: err?.fix ?? null,
          }),
        );
        continue;
      }

      const to = typeof doc.targetRoute === 'string' ? doc.targetRoute : ownerRoute;
      if (!to) {
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.ALIAS_DEAD_TARGET,
            file,
            line,
            column,
            target: from,
            message: `Alias "${from}" has no valid target route.`,
            fix: 'Remove this alias or ensure its owning document has a valid canonical route.',
          }),
        );
        continue;
      }

      if (from.toLowerCase() === to.toLowerCase()) {
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.ALIAS_SELF,
            file,
            line,
            column,
            target: from,
            message: `Alias "${from}" points to its own canonical route "${to}".`,
            fix: `Remove "${raw}" from aliases.`,
          }),
        );
        continue;
      }

      const fromKey = from.toLowerCase();
      if (seenFrom.has(fromKey)) {
        const first = seenFrom.get(fromKey);
        const sameFile = first.file === file;
        diagnostics.push(
          createDiagnostic({
            severity: 'error',
            code: DIAGNOSTIC_CODES.ALIAS_DUPLICATE,
            file,
            line,
            column,
            target: from,
            message: sameFile
              ? `Duplicate alias "${from}" already declared on line ${first.line}.`
              : `Duplicate alias "${from}" already claimed by "${first.file}" (line ${first.line}).`,
            fix: 'Keep each alias unique across the entire site.',
          }),
        );
        continue;
      }

      const entry = {
        from,
        fromKey,
        to,
        toKey: to.toLowerCase(),
        raw,
        ownerKey: doc.key,
        ownerRoute: to,
        ownerStatus,
        file,
        line,
        column,
        invalid: false,
      };
      seenFrom.set(fromKey, entry);
      candidates.push(entry);
    }
  }

  // Pass 2: detect cycles BEFORE chains, then chains, dead targets, and live route collisions
  const edgesByFrom = new Map(candidates.map((entry) => [entry.fromKey, entry]));

  for (const entry of candidates) {
    // Cycle detection
    const visited = new Set([entry.fromKey]);
    const pathChain = [entry.from];
    let cursor = entry.toKey;
    let isCycle = false;

    while (edgesByFrom.has(cursor)) {
      const next = edgesByFrom.get(cursor);
      pathChain.push(next.from);
      if (visited.has(next.toKey)) {
        pathChain.push(next.to);
        isCycle = true;
        break;
      }
      visited.add(next.fromKey);
      cursor = next.toKey;
    }

    if (isCycle) {
      entry.invalid = true;
      diagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.ALIAS_CYCLE,
          file: entry.file,
          line: entry.line,
          column: entry.column,
          target: entry.from,
          message: `Redirect cycle detected: ${pathChain.join(' -> ')}.`,
          fix: 'Remove one of the conflicting aliases to break the redirect cycle.',
        }),
      );
      continue;
    }

    // Chain detection: target route is itself an alias source
    if (edgesByFrom.has(entry.toKey)) {
      const next = edgesByFrom.get(entry.toKey);
      entry.invalid = true;
      diagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.ALIAS_CHAIN,
          file: entry.file,
          line: entry.line,
          column: entry.column,
          target: entry.from,
          message: `Redirect chain detected: "${entry.from}" -> "${entry.to}" -> "${next.to}".`,
          fix: `Point alias "${entry.from}" directly to the final canonical destination "${next.to}".`,
        }),
      );
      continue;
    }

    // Dead/missing target detection
    if (!liveRoutes.has(entry.toKey)) {
      entry.invalid = true;
      diagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.ALIAS_DEAD_TARGET,
          file: entry.file,
          line: entry.line,
          column: entry.column,
          target: entry.from,
          message: `Alias "${entry.from}" targets missing route "${entry.to}".`,
          fix: 'Ensure the destination route exists or remove this alias.',
        }),
      );
      continue;
    }

    // Live route collision (including draft owners)
    if (liveRoutes.has(entry.fromKey)) {
      const collidingDoc = liveRoutes.get(entry.fromKey);
      entry.invalid = true;
      diagnostics.push(
        createDiagnostic({
          severity: 'error',
          code: DIAGNOSTIC_CODES.ALIAS_COLLISION,
          file: entry.file,
          line: entry.line,
          column: entry.column,
          target: entry.from,
          message: `Alias "${entry.from}" collides with live route owned by "${collidingDoc.relPath ?? collidingDoc.key}".`,
          fix: `Remove alias "${entry.from}" or move "${collidingDoc.relPath ?? collidingDoc.key}".`,
        }),
      );
      continue;
    }
  }

  const aliasMap = new Map();
  const redirects = [];

  for (const entry of candidates) {
    if (entry.invalid) continue;
    aliasMap.set(entry.from, {
      from: entry.from,
      to: entry.to,
      ownerKey: entry.ownerKey,
      ownerRoute: entry.ownerRoute,
      ownerStatus: entry.ownerStatus,
      file: entry.file,
      line: entry.line,
      column: entry.column,
    });
    if (entry.ownerStatus === 'publish') {
      redirects.push({
        from: entry.from,
        to: entry.to,
        status: 301,
      });
    }
  }

  redirects.sort((a, b) => compareUtf8Bytes(a.from, b.from));

  return {
    redirects,
    aliasMap,
    diagnostics: sortDiagnostics(diagnostics),
  };
}
