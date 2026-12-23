import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DeployError } from './errors.js';

/**
 * Expand a leading `~/` or `~` against a home directory.
 *
 * @param {string} p
 * @param {string} [homeDir=os.homedir()]
 * @returns {string}
 */
export function expandTilde(p, homeDir = os.homedir()) {
  if (p === '~') {
    return homeDir;
  }
  if (p.startsWith('~/')) {
    return path.join(homeDir, p.slice(2));
  }
  return p;
}

/**
 * Match an OpenSSH wildcard host pattern (`*` and `?`).
 *
 * @param {string} value
 * @param {string} pattern
 * @returns {boolean}
 */
function matchSshPattern(value, pattern) {
  // Convert SSH wildcard (* and ?) safely into case-insensitive anchored regex
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const regexSrc = `^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`;
  return new RegExp(regexSrc, 'i').test(value);
}

/**
 * Match a host string against a list of OpenSSH `Host` patterns (supporting `!negation`).
 *
 * @param {string} host
 * @param {string[]} patterns
 * @returns {boolean}
 */
function matchesHostPatterns(host, patterns) {
  let matched = false;
  for (const raw of patterns) {
    if (raw.startsWith('!')) {
      if (matchSshPattern(host, raw.slice(1))) {
        return false;
      }
    } else if (matchSshPattern(host, raw)) {
      matched = true;
    }
  }
  return matched;
}

/**
 * Parse OpenSSH config text and resolve effective settings for a given host alias.
 * Follows OpenSSH first-match-wins semantics for single-value directives and accumulates
 * multi-value directives (`IdentityFile`, `UserKnownHostsFile`).
 *
 * @param {string} configText
 * @param {string} hostAlias
 * @param {string} [homeDir=os.homedir()]
 * @returns {{ hostName?: string, user?: string, port?: number, identityFiles: string[], userKnownHostsFiles: string[] }}
 */
export function parseSshConfig(configText, hostAlias, homeDir = os.homedir()) {
  /** @type {{ hostName?: string, user?: string, port?: number, identityFiles: string[], userKnownHostsFiles: string[] }} */
  const result = {
    identityFiles: [],
    userKnownHostsFiles: [],
  };

  let active = true; // Directives before any Host line apply globally
  const lines = configText.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    // Split directive and value (supports whitespace or '=' separator)
    const match = trimmed.match(/^([A-Za-z0-9]+)(?:\s*=\s*|\s+)(.+)$/);
    if (!match) {
      continue;
    }

    const keyword = match[1].toLowerCase();
    const rawValue = match[2].trim();

    if (keyword === 'host') {
      const patterns = rawValue.split(/\s+/).filter(Boolean);
      active = matchesHostPatterns(hostAlias, patterns);
      continue;
    }

    if (keyword === 'match') {
      // Do not guess conditional Match blocks
      active = false;
      continue;
    }

    if (!active) {
      continue;
    }

    const unquoted = stripOuterQuotes(rawValue);

    if (keyword === 'hostname' && result.hostName === undefined) {
      result.hostName = unquoted;
    } else if (keyword === 'user' && result.user === undefined) {
      result.user = unquoted;
    } else if (keyword === 'port' && result.port === undefined) {
      const parsedPort = Number.parseInt(unquoted, 10);
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
        result.port = parsedPort;
      }
    } else if (keyword === 'identityfile') {
      result.identityFiles.push(expandTilde(unquoted, homeDir));
    } else if (keyword === 'userknownhostsfile') {
      for (const token of unquoted.split(/\s+/).filter(Boolean)) {
        if (token.toLowerCase() !== 'none') {
          result.userKnownHostsFiles.push(expandTilde(token, homeDir));
        }
      }
    }
  }

  return result;
}

/**
 * Strip matching single or double quotes around a string.
 *
 * @param {string} value
 * @returns {string}
 */
function stripOuterQuotes(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Resolve effective SSH connection metadata from options, env, and OpenSSH config.
 *
 * @param {object} params
 * @param {string} params.host - Validated host alias or hostname
 * @param {string} [params.user]
 * @param {number} [params.port]
 * @param {Record<string, string | undefined>} [params.env=process.env]
 * @returns {Promise<{ alias: string, hostName: string, user: string, port: number, identityFiles: string[], knownHostsFiles: string[], agentSocket?: string, privateKeyEnv?: string, passphraseEnv?: string }>}
 */
export async function resolveSshConnectionParams({ host, user, port, env = process.env }) {
  const homeDir = env.HOME || os.homedir();
  const configPath = env.GUTENDOCS_SSH_CONFIG || path.join(homeDir, '.ssh', 'config');

  let sshCfg = {
    hostName: undefined,
    user: undefined,
    port: undefined,
    identityFiles: /** @type {string[]} */ ([]),
    userKnownHostsFiles: /** @type {string[]} */ ([]),
  };

  try {
    const text = await fs.readFile(configPath, 'utf8');
    sshCfg = parseSshConfig(text, host, homeDir);
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) {
      // Only fail hard if user explicitly configured GUTENDOCS_SSH_CONFIG
      if (env.GUTENDOCS_SSH_CONFIG) {
        throw new DeployError(`Failed to read SSH config "${configPath}": ${err.message}`, {
          code: 'SSH_CONFIG_ERROR',
          stage: 'deploy',
          path: configPath,
          cause: err,
        });
      }
    }
  }

  const resolvedHostName = sshCfg.hostName || host;
  const resolvedPort = port ?? sshCfg.port ?? 22;
  const resolvedUser = user ?? sshCfg.user ?? env.GUTENDOCS_SSH_USER ?? env.USER ?? env.LOGNAME ?? os.userInfo().username;

  /** @type {string[]} */
  let knownHostsFiles;
  if (env.GUTENDOCS_SSH_KNOWN_HOSTS) {
    knownHostsFiles = [expandTilde(env.GUTENDOCS_SSH_KNOWN_HOSTS, homeDir)];
  } else if (sshCfg.userKnownHostsFiles.length > 0) {
    knownHostsFiles = sshCfg.userKnownHostsFiles;
  } else {
    knownHostsFiles = [path.join(homeDir, '.ssh', 'known_hosts')];
  }

  const explicitKeyFile = env.GUTENDOCS_SSH_KEY_FILE
    ? expandTilde(env.GUTENDOCS_SSH_KEY_FILE, homeDir)
    : undefined;

  /** @type {string[]} */
  const identityFiles = [];
  if (explicitKeyFile) {
    identityFiles.push(explicitKeyFile);
  } else {
    identityFiles.push(...sshCfg.identityFiles);
    identityFiles.push(
      path.join(homeDir, '.ssh', 'id_ed25519'),
      path.join(homeDir, '.ssh', 'id_ecdsa'),
      path.join(homeDir, '.ssh', 'id_rsa'),
    );
  }

  return {
    alias: host,
    hostName: resolvedHostName,
    user: resolvedUser,
    port: resolvedPort,
    explicitKeyFile,
    identityFiles: [...new Set(identityFiles)],
    knownHostsFiles: [...new Set(knownHostsFiles)],
    agentSocket: env.SSH_AUTH_SOCK || undefined,
    privateKeyEnv: env.GUTENDOCS_SSH_PRIVATE_KEY || undefined,
    passphraseEnv: env.GUTENDOCS_SSH_PASSPHRASE || undefined,
  };
}

/**
 * Test if a hashed OpenSSH known_hosts entry (`|1|<b64salt>|<b64hash>`) matches a candidate host string.
 *
 * @param {string} hashedPattern
 * @param {string} candidate
 * @returns {boolean}
 */
function matchHashedKnownHost(hashedPattern, candidate) {
  const parts = hashedPattern.split('|');
  // Expected: ['', '1', saltB64, hashB64]
  if (parts.length !== 4 || parts[0] !== '' || parts[1] !== '1') {
    return false;
  }
  try {
    const salt = Buffer.from(parts[2], 'base64');
    const expectedHash = Buffer.from(parts[3], 'base64');
    if (salt.length === 0 || expectedHash.length !== 20) {
      return false;
    }
    const actualHash = crypto.createHmac('sha1', salt).update(candidate, 'utf8').digest();
    return actualHash.length === expectedHash.length && crypto.timingSafeEqual(actualHash, expectedHash);
  } catch {
    return false;
  }
}

/**
 * Check if a comma-separated OpenSSH known_hosts host-pattern field matches any candidate host identifier.
 *
 * @param {string} hostField
 * @param {string[]} candidates
 * @returns {boolean}
 */
function matchKnownHostField(hostField, candidates) {
  const patterns = hostField.split(',').filter(Boolean);
  for (const candidate of candidates) {
    let matched = false;
    let negated = false;
    for (const pattern of patterns) {
      if (pattern.startsWith('|1|')) {
        if (matchHashedKnownHost(pattern, candidate)) {
          matched = true;
        }
      } else if (pattern.startsWith('!')) {
        if (matchSshPattern(candidate, pattern.slice(1))) {
          negated = true;
          break;
        }
      } else if (matchSshPattern(candidate, pattern)) {
        matched = true;
      }
    }
    if (matched && !negated) {
      return true;
    }
  }
  return false;
}

/**
 * Build the candidate host identifiers OpenSSH uses when matching `known_hosts`.
 *
 * @param {string} alias
 * @param {string} hostName
 * @param {number} port
 * @returns {string[]}
 */
export function buildKnownHostCandidates(alias, hostName, port) {
  const names = [...new Set([hostName, alias, hostName?.toLowerCase(), alias?.toLowerCase()].filter(Boolean))];
  /** @type {string[]} */
  const candidates = [];
  for (const name of names) {
    if (port === 22) {
      candidates.push(name, `[${name}]:22`);
    } else {
      candidates.push(`[${name}]:${port}`);
    }
  }
  return [...new Set(candidates)];
}

/**
 * Parse one or more `known_hosts` files and verify a server's presented public key bytes.
 * Always scans every line in every file so `@revoked` entries override any earlier match.
 *
 * @param {object} params
 * @param {Buffer} params.serverKey - Raw public key bytes presented by the SSH server
 * @param {string} params.alias - Configured host alias
 * @param {string} params.hostName - Resolved TCP hostname
 * @param {number} params.port - Resolved TCP port
 * @param {string[]} params.knownHostsFiles - Candidate known_hosts file paths
 * @returns {Promise<{ ok: boolean, reason: 'matched' | 'revoked' | 'mismatch' | 'unknown' | 'no_file', file?: string }>}
 */
export async function verifyKnownHostKey({ serverKey, alias, hostName, port, knownHostsFiles }) {
  const candidates = buildKnownHostCandidates(alias, hostName, port);
  let readAnyFile = false;
  let hostMatched = false;
  let keyMatched = false;
  let matchedFile;
  let hostMatchedFile;

  for (const filePath of knownHostsFiles) {
    let content;
    try {
      content = await fs.readFile(filePath, 'utf8');
      readAnyFile = true;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        continue;
      }
      throw err;
    }

    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0 || line.startsWith('#')) {
        continue;
      }

      const tokens = line.split(/\s+/);
      let marker = null;
      let idx = 0;
      if (tokens[0] === '@revoked' || tokens[0] === '@cert-authority') {
        marker = tokens[0];
        idx = 1;
      }
      if (tokens.length < idx + 3) {
        continue;
      }

      const hostField = tokens[idx];
      const keyBase64 = tokens[idx + 2];

      if (!matchKnownHostField(hostField, candidates)) {
        continue;
      }

      let expectedKey;
      try {
        expectedKey = Buffer.from(keyBase64, 'base64');
      } catch {
        continue;
      }

      const sameKey =
        expectedKey.length === serverKey.length &&
        expectedKey.length > 0 &&
        crypto.timingSafeEqual(expectedKey, serverKey);

      if (marker === '@revoked') {
        if (sameKey) {
          return { ok: false, reason: 'revoked', file: filePath };
        }
        continue;
      }

      if (marker === '@cert-authority') {
        continue;
      }

      hostMatched = true;
      hostMatchedFile = hostMatchedFile ?? filePath;
      if (sameKey && !keyMatched) {
        keyMatched = true;
        matchedFile = filePath;
      }
    }
  }

  if (keyMatched) {
    return { ok: true, reason: 'matched', file: matchedFile };
  }
  if (!readAnyFile) {
    return { ok: false, reason: 'no_file', file: knownHostsFiles[0] };
  }
  if (hostMatched) {
    return { ok: false, reason: 'mismatch', file: hostMatchedFile };
  }
  return { ok: false, reason: 'unknown', file: knownHostsFiles[0] };
}
