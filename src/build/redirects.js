import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BuildError } from './errors.js';
import {
  escapeAttr,
  escapeHtml,
  normalizeRoute,
  relativePageHref,
  routeToOutputRelPath,
} from './html-utils.js';

const GENERATED_REDIRECT_STUB_RE =
  /^<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=([^"\r\n]+)"><link rel="canonical" href="([^"\r\n]+)"><title>Page moved<\/title><\/head><body data-pagefind-ignore><p>Page moved\. <a href="([^"\r\n]+)">Continue to ([^<\r\n]+)<\/a>\.<\/p><\/body><\/html>\r?\n?$/;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

function assertSafeRedirectRoute(rawRoute, label) {
  if (typeof rawRoute !== 'string' || rawRoute.length === 0 || CONTROL_CHAR_RE.test(rawRoute)) {
    throw new BuildError(`Invalid redirect ${label} route "${String(rawRoute ?? '')}": control characters or empty paths are not allowed.`, {
      stage: 'redirects',
      target: String(rawRoute ?? ''),
    });
  }
  const normalized = normalizeRoute(rawRoute);
  if (normalized.split('/').some((seg) => seg === '.' || seg === '..')) {
    throw new BuildError(`Invalid redirect ${label} route "${rawRoute}": dot segments are not allowed.`, {
      stage: 'redirects',
      target: rawRoute,
    });
  }
  return normalized;
}

/**
 * Resolve the canonical absolute URL for a site-root-relative route against an optional siteUrl.
 *
 * @param {string|null|undefined} siteUrl
 * @param {string} route
 * @returns {string|null}
 */
function resolveCanonicalSiteUrl(siteUrl, route) {
  if (typeof siteUrl !== 'string') {
    return null;
  }
  const trimmed = siteUrl.trim();
  if (!trimmed) {
    return null;
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new BuildError(`Invalid siteUrl "${siteUrl}" for redirect canonical link.`, {
      stage: 'redirects',
      target: siteUrl,
    });
  }
  let parsed;
  try {
    const normalizedBase = trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
    parsed = new URL(normalizedBase);
  } catch (err) {
    throw new BuildError(`Invalid siteUrl "${siteUrl}" for redirect canonical link.`, {
      stage: 'redirects',
      target: siteUrl,
      cause: err,
    });
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new BuildError(
      `Invalid siteUrl "${siteUrl}": canonical redirect links require an http(s) URL without credentials, query strings, or fragments.`,
      {
        stage: 'redirects',
        target: siteUrl,
      },
    );
  }
  const normRoute = assertSafeRedirectRoute(route, 'destination');
  return new URL(normRoute.slice(1), parsed.href).href;
}

/**
 * Render the frozen single-line UTF-8 HTML redirect stub for an active alias.
 *
 * @param {{ from: string, to: string }} redirect
 * @param {string|null} [siteUrl=null]
 * @returns {string}
 */
export function renderRedirectStub({ from, to }, siteUrl = null) {
  const normFrom = assertSafeRedirectRoute(from, 'source');
  const normTo = assertSafeRedirectRoute(to, 'destination');
  const fromOutputRelPath = routeToOutputRelPath(normFrom);
  const relativeTarget = relativePageHref(fromOutputRelPath, normTo);

  if (
    CONTROL_CHAR_RE.test(relativeTarget) ||
    relativeTarget.startsWith('//') ||
    URL_SCHEME_RE.test(relativeTarget)
  ) {
    throw new BuildError(
      `Unsafe redirect target "${relativeTarget}" computed for "${normFrom}" -> "${normTo}".`,
      {
        stage: 'redirects',
        target: normTo,
      },
    );
  }

  const canonicalHref = resolveCanonicalSiteUrl(siteUrl, normTo) ?? relativeTarget;

  const escapedRefresh = escapeAttr(`0;url=${relativeTarget}`);
  const escapedCanonical = escapeAttr(canonicalHref);
  const escapedHref = escapeAttr(relativeTarget);
  const escapedTargetText = escapeHtml(normTo);

  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="robots" content="noindex">` +
    `<meta http-equiv="refresh" content="${escapedRefresh}">` +
    `<link rel="canonical" href="${escapedCanonical}">` +
    `<title>Page moved</title></head>` +
    `<body data-pagefind-ignore><p>Page moved. <a href="${escapedHref}">Continue to ${escapedTargetText}</a>.</p></body></html>\n`
  );
}

/**
 * Strictly detect whether an HTML string (or Buffer) matches the frozen structure
 * of a Gutendocs-generated redirect stub.
 *
 * @param {string|Buffer} html
 * @returns {boolean}
 */
export function isGeneratedRedirectStub(html) {
  const text = Buffer.isBuffer(html) ? html.toString('utf8') : html;
  if (typeof text !== 'string' || text.length === 0) {
    return false;
  }
  return GENERATED_REDIRECT_STUB_RE.test(text);
}

/**
 * Write static HTML redirect stubs into `stagingDir` for all active redirects.
 * Refuses to overwrite any existing rendered page or generated file in staging.
 *
 * @param {string} stagingDir
 * @param {Array<{ from: string, to: string, status?: number }>} redirects
 * @param {string|null} [siteUrl=null]
 * @returns {Array<{ from: string, to: string, status: 301, outputRelPath: string, bytes: number }>}
 */
export function writeRedirectStubs(stagingDir, redirects, siteUrl = null) {
  if (!Array.isArray(redirects) || redirects.length === 0) {
    return [];
  }

  const resolvedStaging = path.resolve(stagingDir);
  const realStaging = realpathSync(resolvedStaging);
  const written = [];

  for (const redirect of redirects) {
    const normFrom = assertSafeRedirectRoute(redirect.from, 'source');
    const normTo = assertSafeRedirectRoute(redirect.to, 'destination');
    const outputRelPath = routeToOutputRelPath(normFrom);
    const parts = outputRelPath.split('/');
    const destAbsPath = path.resolve(resolvedStaging, ...parts);

    const relCheck = path.relative(resolvedStaging, destAbsPath);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new BuildError(
        `Redirect stub path "${outputRelPath}" for alias "${normFrom}" escapes staging directory.`,
        {
          stage: 'redirects',
          path: outputRelPath,
          target: normFrom,
          hint: 'Use a valid site-root-relative route without dot segments for aliases.',
        },
      );
    }

    // Walk ancestor directory segments to reject symlink escapes and file collisions before mkdir/write
    let cursor = realStaging;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cursor = path.join(cursor, parts[i]);
      const segStat = lstatSync(cursor, { throwIfNoEntry: false });
      if (!segStat) {
        break;
      }
      if (segStat.isSymbolicLink()) {
        throw new BuildError(
          `Redirect stub path "${outputRelPath}" for alias "${normFrom}" traverses a symbolic link in staging output.`,
          {
            stage: 'redirects',
            path: outputRelPath,
            target: normFrom,
            hint: 'Staging output must not contain symbolic links.',
          },
        );
      }
      if (!segStat.isDirectory()) {
        throw new BuildError(
          `Redirect stub "${outputRelPath}" for alias "${normFrom}" collides with an existing file in staging output.`,
          {
            stage: 'redirects',
            path: outputRelPath,
            target: normFrom,
            hint: 'Remove or rename the colliding alias so it does not conflict with a rendered page or generated file.',
          },
        );
      }
    }

    // Refuse to overwrite an existing file, directory, or symlink at or blocking the stub path
    let existing = null;
    try {
      existing = lstatSync(destAbsPath, { throwIfNoEntry: false });
    } catch (err) {
      if (err && err.code === 'ENOTDIR') {
        throw new BuildError(
          `Redirect stub "${outputRelPath}" for alias "${normFrom}" collides with an existing file in staging output.`,
          {
            stage: 'redirects',
            path: outputRelPath,
            target: normFrom,
            hint: 'Remove or rename the colliding alias so it does not conflict with a rendered page or generated file.',
            cause: err,
          },
        );
      }
      throw err;
    }
    if (existing) {
      throw new BuildError(
        `Redirect stub "${outputRelPath}" for alias "${normFrom}" collides with an existing file in staging output.`,
        {
          stage: 'redirects',
          path: outputRelPath,
          target: normFrom,
          hint: 'Remove or rename the colliding alias so it does not conflict with a rendered page or generated file.',
        },
      );
    }

    const html = renderRedirectStub({ from: normFrom, to: normTo }, siteUrl);
    const buffer = Buffer.from(html, 'utf8');

    try {
      const destDir = path.dirname(destAbsPath);
      mkdirSync(destDir, { recursive: true });
      const realDestDir = realpathSync(destDir);
      const relReal = path.relative(realStaging, realDestDir);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
        throw new BuildError(
          `Redirect stub path "${outputRelPath}" for alias "${normFrom}" escapes staging directory.`,
          {
            stage: 'redirects',
            path: outputRelPath,
            target: normFrom,
          },
        );
      }
      writeFileSync(destAbsPath, buffer, { flag: 'wx' });
    } catch (err) {
      if (err instanceof BuildError) {
        throw err;
      }
      if (err && (err.code === 'EEXIST' || err.code === 'ENOTDIR' || err.code === 'EISDIR')) {
        throw new BuildError(
          `Redirect stub "${outputRelPath}" for alias "${normFrom}" collides with an existing file in staging output.`,
          {
            stage: 'redirects',
            path: outputRelPath,
            target: normFrom,
            hint: 'Remove or rename the colliding alias so it does not conflict with a rendered page or generated file.',
            cause: err,
          },
        );
      }
      throw err;
    }

    written.push({
      from: normFrom,
      to: normTo,
      status: 301,
      outputRelPath,
      bytes: buffer.length,
    });
  }

  return written;
}
