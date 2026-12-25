// SPDX-License-Identifier: BUSL-1.1
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { routeToOutputRelPath } from '../build/html-utils.js';
import { sanitizeCliText } from '../cli/progress.js';
import { getSiteUrlBasePath, loadConfig } from '../config/index.js';
import { resolveBaselineCacheDir } from './baseline.js';
import { isStrictlyInsideDir } from './live-documents.js';
import { buildMinimalChildEnv } from './runner.js';
import { getPlaygroundCacheDir } from './wp-version.js';
import { scanPreviewInputs } from './writer-preview-inputs.js';

async function createRoot(config) {
  const temp = await realpath(os.tmpdir());
  const caches = [resolveBaselineCacheDir({ excludedRoots: [config.projectRoot] }), getPlaygroundCacheDir()];
  const protectedRoots = [];
  for (const dir of [config.projectRoot, ...Object.values(config.paths), ...caches]) {
    const root = await realpath(dir).catch((err) => {
      if (err.code === 'ENOENT') return dir;
      throw err;
    });
    if (temp === root || isStrictlyInsideDir(root, temp)) {
      throw new Error('Choose a temporary directory outside the project and WordPress caches.');
    }
    protectedRoots.push(root);
  }
  const created = await mkdtemp(path.join(temp, 'gutendocs-preview-'));
  const actual = await realpath(created);
  if (actual !== created || protectedRoots.some((dir) =>
    dir === actual || isStrictlyInsideDir(dir, actual) || isStrictlyInsideDir(actual, dir))) {
    await rmdir(created);
    throw new Error('Preview workspace overlaps a protected directory.');
  }
  return created;
}

export function forkPreviewWorker(job, { signal, onProgress, timeoutMs }) {
  signal.throwIfAborted();
  const env = buildMinimalChildEnv();
  for (const key of [
    'GUTENDOCS_CACHE_DIR',
    'GUTENDOCS_DISABLE_WP_BASELINE',
    'GUTENDOCS_TEST_RESOLVED_LATEST_WP',
    'XDG_CACHE_HOME',
    'LOCALAPPDATA',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  // Keep the runner's disposable temp files inside the owned job, including on crash.
  env.TMPDIR = env.TEMP = env.TMP = job.workRoot;
  return new Promise((resolve, reject) => {
    const group = process.platform !== 'win32';
    const child = fork(new URL('./writer-preview-worker.js', import.meta.url), [], {
      cwd: job.workRoot, env, execArgv: [], detached: group,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let reply, failure, killTimer;
    function kill() {
      if (!child.pid) return;
      try {
        if (group) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* Already exited. */ }
    }
    function abort() {
      if (failure) return;
      failure = new Error(signal.aborted ? 'Preview cancelled.' : 'Preview worker stopped or timed out.');
      if (child.connected) child.send({ type: 'abort', jobId: job.jobId }, () => {});
      killTimer = setTimeout(kill, 3000);
    }
    const timeout = setTimeout(abort, timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    function cleanup() {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      signal.removeEventListener('abort', abort);
    }
    child.on('error', (err) => {
      if (child.pid) return abort();
      failure = err;
      cleanup();
      reject(err);
    });
    child.on('message', (message) => {
      if (message?.jobId !== job.jobId || failure || reply) return;
      if (message.type === 'progress') onProgress(message.stage);
      else reply = message;
    });
    child.once('disconnect', () => { if (!reply) abort(); });
    child.once('close', (code) => {
      cleanup();
      if (failure || code !== 0 || !reply) {
        if (group) kill();
        reject(failure ?? new Error('Preview worker exited unexpectedly.'));
      } else if (reply.type === 'failed') reject(reply.error);
      else resolve(reply);
    });
    if (child.pid) child.send(job, (err) => { if (err) abort(); });
  });
}

function diagnostic(err, stage, roots) {
  const d = err?.diagnostics?.[0] ?? err ?? {};
  function clean(value) {
    if (typeof value !== 'string' || !value) return null;
    let text = value.split(/[\r\n]/)[0];
    for (const root of roots) {
      if (root) text = text.replaceAll(root + path.sep, '').replaceAll(root, '[project]');
    }
    // The CLI treats long fragments as launch secrets. Preserve headings on
    // Markdown links while still passing the heading text through its sanitizer.
    text = text.replace(/(\.md)#(?=[\w-])/gi, '$1%23');
    return sanitizeCliText(text).replace(/(\.md)%23/gi, '$1#')
      .replace(/https?:\/\/[^\s"']+/gi, '[URL]')
      .replace(/(^|[\s"'(=])(?:\/(?:home|Users|tmp|var|private|etc|opt|srv|root)\/|[A-Za-z]:[\\/])[^\s"']*/g, '$1[path]')
      .replace(/\?[^\s"']+|#(?:access_token|token|secret|password|api_?key|auth|session)=[^\s"']+/gi, '[redacted]')
      .replace(/\b[a-f0-9]{32,}\b/gi, '[redacted]')
      .slice(0, 500);
  }
  return {
    stage: clean(err?.stage) ?? stage, code: clean(d.code) ?? 'preview-failed',
    file: clean(d.file ?? err?.path), target: clean(d.target),
    line: Number.isInteger(d.line) ? d.line : null, column: Number.isInteger(d.column) ? d.column : null,
    message: clean(d.message) ?? 'Preview failed.',
    hint: clean(d.fix ?? d.hint ?? err?.hint) ?? 'Check the saved files and retry preview.',
  };
}

function retired() {
  return Object.assign(new Error('Document moved or deleted. Reopen it from the list.'), { statusCode: 409 });
}

export function createWriterPreview({
  config, session, runWorker = forkPreviewWorker, now = Date.now, graceMs = 60_000,
  timeoutMs = 300_000, scanInputs = scanPreviewInputs,
}) {
  const { store, wordpressVersion } = session;
  const controller = new AbortController();
  const { signal } = controller;
  const current = new Map();
  const records = new Map();
  const pending = new Map();
  const failures = new Map();
  const targetErrors = new Map();
  const stale = new Set();
  const readers = new Set();
  let root, active, running, stopping, snapshot, scanning, scannedAt = -Infinity;
  let observedConfig = config;

  function expire(record) {
    if (record.leases || record.expires > now()) return;
    clearTimeout(record.timer);
    records.delete(record.revision);
    if (current.get(record.scope) === record) current.delete(record.scope);
    rm(record.workRoot, { recursive: true, force: true }).catch(() => {});
  }

  function revoke(key) {
    for (const record of records.values()) {
      if (record.scope !== 'published' || !record.routes.has(key)) continue;
      record.revoked = true;
      record.expires = -Infinity;
      if (current.get('published') === record) current.delete('published');
      stale.add('published');
      expire(record);
    }
  }

  // External pages can enter the build before the editor has reconciled them.
  // Bind once so a later delete/recreate never redirects an old tab.
  function resolveGeneration(page) {
    return page.sourceGeneration ??= store.byKey.get(page.key)?.sourceGeneration;
  }

  function acquire(scope, revision) {
    const record = records.get(revision);
    if (signal.aborted || !record || record.scope !== scope || record.revoked) return null;
    if (record.expires <= now()) {
      expire(record);
      return null;
    }
    const lease = Promise.withResolvers();
    readers.add(lease.promise);
    record.leases++;
    return {
      root: record.root, files: record.files, pages: record.pages, prefix: record.prefix,
      timings: record.timings, resolveGeneration,
      release() {
        if (!readers.delete(lease.promise)) return;
        record.leases--;
        lease.resolve();
        expire(record);
      },
    };
  }

  async function scan() {
    const options = { previous: snapshot, signal };
    let result = await scanInputs(observedConfig, wordpressVersion, options);
    if (snapshot && snapshot.entries.get('gutendocs.json')?.hash !== result.entries.get('gutendocs.json')?.hash) {
      const updated = loadConfig(config.projectRoot);
      if (updated.paths.docs !== config.paths.docs) {
        throw new Error('Document root changed. Reopen the editor for the new root.');
      }
      if (Object.keys(updated.paths).some((key) => updated.paths[key] !== observedConfig.paths[key])) {
        result = await scanInputs(updated, wordpressVersion, { previous: result, signal });
      }
      observedConfig = updated;
    }
    for (const key of result.drafts) revoke(key);
    snapshot = result;
    scannedAt = now();
    return result;
  }

  async function inventory(force = false) {
    signal.throwIfAborted();
    if (scanning) {
      const result = await scanning;
      if (!force) return result;
    }
    if (!force && snapshot && now() - scannedAt < 1000) return snapshot;
    scanning ??= scan().finally(() => { scanning = null; });
    return scanning;
  }

  async function identify({ key, sourceGeneration }, includeDocument = true) {
    const result = await store.check({
      key, sourceGeneration, baseHash: null, projectionHash: null,
      includeDocument: includeDocument || !store.byKey.get(key)?.metadata,
    });
    if (result.retired || result.status === 'missing' ||
        (result.sourceGeneration && result.sourceGeneration !== sourceGeneration)) throw retired();
    if (result.status !== 'ok') throw result;
    const doc = result.document ?? store.byKey.get(key);
    const scope = doc?.metadata?.status === 'draft' ? 'draft' : 'published';
    if (scope === 'draft') revoke(key);
    return { scope, hash: result.currentHash };
  }

  function describe(target, scope, digest) {
    const record = current.get(scope);
    const page = record?.routes.get(target.key);
    const available = page && resolveGeneration(page) === target.sourceGeneration;
    const revision = available ? record.revision : null;
    const url = available
      ? `/_gutendocs/preview/site/${scope}/${revision}${record.prefix}${page.route.slice(1)}` : null;
    const job = active?.scope === scope ? active : pending.get(scope);
    const error = targetErrors.get(target.sourceGeneration) ?? failures.get(scope) ?? null;
    let state = 'idle';
    if (job) state = 'building';
    else if (error) state = 'failed';
    else if (stale.has(scope) || target.revision || record) {
      state = available && !stale.has(scope) && digest === record.digest &&
        (!target.revision || (target.scope === scope && target.revision === revision)) ? 'current' : 'stale';
    }
    return { state, stage: job?.stage ?? null, scope, revision, url, error: job ? null : error };
  }

  async function request(target, build) {
    signal.throwIfAborted();
    const { key, sourceGeneration } = target;
    let scope, digest;
    try {
      const identity = await identify(target, build);
      scope = identity.scope;
      const inputs = await inventory(build);
      const entry = inputs.entries.get(`${config.relativePaths.docs}/${key}.md`);
      digest = !build && identity.hash && identity.hash !== entry?.hash ? null : inputs.digest;
    } catch (err) {
      if (err.statusCode === 409 || signal.aborted) throw err;
      scope ??= store.byKey.get(key)?.metadata?.status === 'draft' ? 'draft' : 'published';
      if (build) targetErrors.set(sourceGeneration, diagnostic(err, 'capture', [config.projectRoot]));
      return describe(target, scope, null);
    }
    signal.throwIfAborted();
    const status = describe(target, scope, digest);
    if (!build || status.state === 'current') return status;
    const join = active?.scope === scope && active.digest === digest;
    const existing = join ? active : pending.get(scope);
    if (existing) {
      // A saved revert may make the active snapshot the newest request again.
      if (join && pending.has(scope)) {
        for (const [key, generation] of pending.get(scope).targets) existing.targets.set(key, generation);
        pending.delete(scope);
      }
      existing.targets.set(key, sourceGeneration);
      existing.digest = digest;
    } else {
      pending.set(scope, {
        scope, digest, targets: new Map([[key, sourceGeneration]]), stage: 'queued', queuedAt: now(),
      });
    }
    if (!running) running = drain();
    return describe(target, scope, digest);
  }

  async function drain() {
    while (pending.size && !signal.aborted) {
      active = pending.values().next().value;
      pending.delete(active.scope);
      try {
        await execute(active);
      } catch (err) {
        if (!signal.aborted) {
          const replica = active.workRoot && path.join(active.workRoot, 'project');
          failures.set(active.scope, diagnostic(err, active.stage, [replica, config.projectRoot, root]));
          for (const generation of active.targets.values()) targetErrors.delete(generation);
        }
      } finally {
        const finished = active;
        active = null;
        if (finished.workRoot && !records.has(finished.jobId)) {
          await rm(finished.workRoot, { recursive: true, force: true }).catch(() => {});
        }
      }
    }
    running = null;
  }

  // A queued request can outlive its page. Only genuine validation failures
  // should fail the shared build for other pages in the same scope.
  async function retainActiveTargets({ targets, scope }) {
    for (const [key, sourceGeneration] of targets) {
      try {
        if ((await identify({ key, sourceGeneration })).scope === scope) continue;
      } catch (err) {
        if (err.statusCode !== 409) throw err;
      }
      if (targets.get(key) === sourceGeneration) targets.delete(key);
    }
    return targets.size > 0;
  }

  async function execute(job) {
    const { scope, targets } = job;
    const queueMs = now() - job.queuedAt;
    job.stage = 'capture';
    if (!await retainActiveTargets(job)) return;
    stale.add(scope);
    const [key, sourceGeneration] = targets.entries().next().value;
    const target = { key, sourceGeneration };
    const inputs = await inventory(true);
    if (inputs.digest !== job.digest) return;
    root ??= await createRoot(config);
    job.jobId = randomBytes(16).toString('hex');
    job.workRoot = path.join(root, scope, job.jobId);
    await mkdir(job.workRoot, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    const result = await runWorker({
      type: 'build', jobId: job.jobId, projectRoot: config.projectRoot, workRoot: job.workRoot,
      wordpressVersion, scope, target, digest: job.digest,
    }, { signal, timeoutMs, onProgress(stage) { job.stage = stage; } });
    const admission = now();
    if (result.type === 'superseded') return;
    if (!await retainActiveTargets(job)) return;
    if (result.type === 'failed') throw result.error;
    if (result.scope !== scope || result.digest !== job.digest ||
        (result.jobId && result.jobId !== job.jobId)) throw new Error('Invalid preview worker response.');
    const routes = new Map();
    const pages = new Map();
    const files = new Set(result.files);
    for (const { key, route } of result.routes) {
      const name = routeToOutputRelPath(route);
      if (!files.has(name) || (scope === 'published' && inputs.drafts.has(key))) {
        throw new Error('Invalid preview route inventory.');
      }
      const page = { key, route, sourceGeneration: store.byKey.get(key)?.sourceGeneration ?? targets.get(key) };
      pages.set(name, page);
      routes.set(key, page);
    }
    const latest = await inventory(true);
    if (signal.aborted || latest.digest !== job.digest) return;
    for (const [key, generation] of targets) {
      if (routes.get(key)?.sourceGeneration !== generation) throw new Error('Missing requested preview page.');
    }
    const record = {
      scope, revision: job.jobId, digest: job.digest, routes, pages, files,
      root: path.join(job.workRoot, 'site'), workRoot: job.workRoot,
      prefix: result.prefix ?? getSiteUrlBasePath(config), leases: 0, expires: Infinity,
      timings: { ...result.timings, queueMs, admissionMs: now() - admission },
    };
    const previous = current.get(scope);
    records.set(record.revision, record);
    current.set(scope, record);
    failures.delete(scope);
    stale.delete(scope);
    for (const page of routes.values()) {
      if (page.sourceGeneration) targetErrors.delete(page.sourceGeneration);
    }
    if (previous) {
      previous.expires = now() + graceMs;
      previous.timer = setTimeout(() => expire(previous), graceMs).unref();
    }
  }

  async function shutdown() {
    controller.abort();
    pending.clear();
    await Promise.allSettled([running, scanning, ...readers]);
    for (const record of records.values()) clearTimeout(record.timer);
    records.clear();
    current.clear();
    if (root) await rm(root, { recursive: true, force: true });
  }

  return {
    status: (target) => request(target, false),
    build: (target) => request(target, true),
    acquire,
    async checkPublished() {
      for (const [key, doc] of store.byKey) {
        if (doc?.metadata?.status === 'draft') revoke(key);
      }
      // Input failures are reported by status/build. A broken source tree must
      // not break reads from the last manifest-validated snapshot.
      if (records.size) await inventory().catch(() => {});
    },
    stop() { return stopping ??= shutdown(); },
  };
}
