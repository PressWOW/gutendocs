// SPDX-License-Identifier: BUSL-1.1
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { discoverBlocks } from '../blocks/index.js';
import { runBuild } from '../build/index.js';
import { getSiteUrlBasePath } from '../config/index.js';
import { scanProjectDocuments } from '../content/discovery.js';
import { loadContentAdapter } from './fallback-content.js';
import { startPlaygroundSession } from './runner.js';
import { capturePreviewInputs } from './writer-preview-inputs.js';

export async function runPreviewWorker(job, { signal, onProgress, build = runBuild }) {
  const start = performance.now();
  const { config, digest } = await capturePreviewInputs({ ...job, signal });
  if (digest !== job.digest) return { type: 'superseded' };
  const contentAdapter = await loadContentAdapter();
  const { directives, fencedCode } = discoverBlocks({ blocks: config.paths.blocks });
  const { documents, byKey } = scanProjectDocuments(config, contentAdapter, {
    includeDrafts: true, parseOptions: { directives, fencedCode },
  });
  const target = byKey.get(job.target.key);
  if (!target) throw new Error('Saved page missing. Reopen it from the document list.');
  const includeDrafts = target.metadata.status === 'draft';
  const scope = includeDrafts ? 'draft' : 'published';
  if (job.scope !== scope) return { type: 'superseded' };

  const timings = { captureMs: performance.now() - start };
  let stage, since;
  const progress = {
    start(name) {
      stage = name;
      since = performance.now();
      onProgress(name);
    },
    done() {
      if (stage) timings[stage + 'Ms'] = performance.now() - since;
      stage = null;
    },
  };
  const result = await build({
    config, contentAdapter, includeDrafts, signal, progress, stdout: null, stderr: null,
    async startSession(options) {
      const session = await startPlaygroundSession(options);
      timings.baselineMode = session.baselineMode;
      timings.baselineRestoreMs = session.timings.verifyAndRestoreMs ?? 0;
      timings.wpBootMs = session.timings.spawnToBootstrapMs ?? session.timings.totalSessionStartMs;
      return session;
    },
  });
  signal.throwIfAborted();
  const routes = documents.filter((doc) => includeDrafts || doc.metadata.status !== 'draft')
    .map(({ key, route }) => ({ key, route }));
  const files = result.manifest.files.map(({ path: name }) => name);
  // Leave only the manifest-validated output. The parent derives this path itself.
  await rename(config.paths.output, path.join(job.workRoot, 'site'));
  await rm(config.projectRoot, { recursive: true, force: true });
  return {
    type: 'ready', revision: job.jobId, scope, digest, routes, files,
    prefix: getSiteUrlBasePath(config), timings,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.send) {
  const controller = new AbortController();
  let jobId;
  const send = (message) => {
    if (process.connected) process.send({ ...message, jobId });
  };
  process.once('disconnect', () => controller.abort());
  process.on('message', async (job) => {
    if (job.type === 'abort' && job.jobId === jobId) controller.abort();
    if (job.type !== 'build' || jobId) return;
    jobId = job.jobId;
    try {
      send(await runPreviewWorker(job, {
        signal: controller.signal,
        onProgress: (stage) => send({ type: 'progress', stage }),
      }));
    } catch (err) {
      const diag = err.diagnostics?.[0] ?? err.cause?.diagnostics?.[0];
      send({ type: 'failed', error: {
        stage: err.stage, code: diag?.code ?? err.code, file: diag?.file ?? err.path,
        line: diag?.line ?? err.line, column: diag?.column ?? err.column,
        message: diag?.message ?? err.message, target: diag?.target ?? err.target,
        hint: diag?.fix ?? err.hint,
      } });
    } finally {
      if (process.connected) process.disconnect();
    }
  });
}
