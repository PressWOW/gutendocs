import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export const IPC_PROTOCOL_VERSION = 1;
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const ALLOWED_OPERATIONS = new Set([
  'ping',
  'check',
  'reconcile',
  'reorder',
  'save',
  'delete',
  'result',
  'media',
  'recover',
  'save-theme',
]);
const MUTATION_CACHE_OPS = new Set(['ping', 'save', 'reorder', 'delete', 'media', 'recover', 'save-theme']);
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_MEDIA_BYTES = 20 * 1024 * 1024;
const MAX_OUTCOME_CACHE = 2000;
const MAX_READ_OUTCOME_CACHE = 16;

function writeAtomicJson(targetPath, payload) {
  const dir = path.dirname(targetPath);
  const tmpPath = path.join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}.json`);
  try {
    writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export class FileIpcServer {
  constructor({ ipcDir, sessionId, handler, pollIntervalMs = 20 }) {
    this.ipcDir = ipcDir;
    this.inboxDir = path.join(ipcDir, 'inbox');
    this.outboxDir = path.join(ipcDir, 'outbox');
    this.sessionId = sessionId;
    this.handler = handler;
    this.pollIntervalMs = pollIntervalMs;

    this.outcomes = new Map();
    this.readOutcomes = new Map();
    this.inFlight = new Set();
    this.inFlightByRequestId = new Map();
    this.activePromises = new Set();
    this.watcher = null;
    this.timer = null;
    this.closed = false;
  }

  start() {
    mkdirSync(this.inboxDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.outboxDir, { recursive: true, mode: 0o700 });

    try {
      this.watcher = watch(this.inboxDir, () => {
        if (!this.closed) this.scanInbox();
      });
      this.watcher.on('error', () => {});
    } catch {
      // Fall back to periodic rescan
    }

    this.timer = setInterval(() => {
      if (!this.closed) this.scanInbox();
    }, this.pollIntervalMs);
    this.timer.unref?.();
    this.scanInbox();
  }

  async stop() {
    this.closed = true;
    if (this.watcher) {
      try {
        this.watcher.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.activePromises.size > 0) {
      await Promise.allSettled([...this.activePromises]);
    }
  }

  scanInbox() {
    if (!existsSync(this.inboxDir)) return;
    let files;
    try {
      files = readdirSync(this.inboxDir);
    } catch {
      return;
    }
    for (const filename of files) {
      if (!filename.endsWith('.json') || filename.startsWith('.') || this.inFlight.has(filename)) continue;
      this.inFlight.add(filename);
      const promise = this._processRequestFile(filename).finally(() => {
        this.inFlight.delete(filename);
        this.activePromises.delete(promise);
      });
      this.activePromises.add(promise);
    }
  }

  async _processRequestFile(filename) {
    const reqPath = path.join(this.inboxDir, filename);
    const fallbackRequestId = filename.slice(0, -'.json'.length);
    let stat;
    try {
      stat = statSync(reqPath);
    } catch {
      return;
    }
    if (!stat.isFile()) return;
    if (stat.size > MAX_MEDIA_BYTES) {
      this._safeUnlink(reqPath);
      this._publishReply(fallbackRequestId, {
        version: IPC_PROTOCOL_VERSION,
        requestId: fallbackRequestId,
        status: 'invalid',
        currentHash: null,
        message: 'IPC request exceeds maximum allowed size.',
      });
      return;
    }

    let rawText;
    try {
      rawText = readFileSync(reqPath, 'utf8');
    } catch {
      return;
    }
    this._safeUnlink(reqPath);

    let envelope;
    try {
      envelope = JSON.parse(rawText);
    } catch {
      this._publishReply(fallbackRequestId, {
        version: IPC_PROTOCOL_VERSION,
        requestId: fallbackRequestId,
        status: 'invalid',
        currentHash: null,
        message: 'Malformed JSON in IPC request envelope.',
      });
      return;
    }

    const validation = this._validateEnvelope(envelope, stat.size);
    const replyId =
      typeof envelope?.requestId === 'string' && REQUEST_ID_RE.test(envelope.requestId)
        ? envelope.requestId
        : fallbackRequestId;

    if (!validation.ok) {
      this._publishReply(replyId, {
        version: IPC_PROTOCOL_VERSION,
        requestId: replyId,
        status: 'invalid',
        currentHash: null,
        message: validation.message,
      });
      return;
    }

    if (envelope.operation === 'result') {
      const targetId = envelope.payload?.targetRequestId;
      if (typeof targetId !== 'string' || !REQUEST_ID_RE.test(targetId)) {
        this._publishReply(replyId, {
          version: IPC_PROTOCOL_VERSION,
          requestId: replyId,
          status: 'invalid',
          currentHash: null,
          message: 'result operation requires payload.targetRequestId.',
        });
        return;
      }
      const pending = this.inFlightByRequestId.get(targetId);
      if (pending) await pending.catch(() => undefined);
      const cached = this.outcomes.get(targetId) ?? this.readOutcomes.get(targetId);
      this._publishReply(
        replyId,
        cached
          ? { ...cached, requestId: replyId, reconciledRequestId: targetId }
          : {
              version: IPC_PROTOCOL_VERSION,
              requestId: replyId,
              status: 'unknown',
              currentHash: null,
              reconciledRequestId: targetId,
              message: `No completed outcome found for request "${targetId}".`,
            },
      );
      return;
    }

    const existingOutcome = this.outcomes.get(replyId) ?? this.readOutcomes.get(replyId);
    if (existingOutcome) {
      this._publishReply(replyId, existingOutcome);
      return;
    }

    const existingInFlight = this.inFlightByRequestId.get(replyId);
    if (existingInFlight) {
      await existingInFlight.catch(() => undefined);
      const completed = this.outcomes.get(replyId) ?? this.readOutcomes.get(replyId);
      if (completed) {
        this._publishReply(replyId, completed);
        return;
      }
    }

    let resolveInFlight;
    const inFlightDone = new Promise((resolve) => {
      resolveInFlight = resolve;
    });
    this.inFlightByRequestId.set(replyId, inFlightDone);

    let reply;
    try {
      let result;
      try {
        result = await this.handler(envelope);
      } catch (err) {
        result = {
          status: 'error',
          currentHash: null,
          message: err?.message ?? 'Internal IPC handler error.',
        };
      }
      reply = {
        version: IPC_PROTOCOL_VERSION,
        requestId: replyId,
        status: result?.status ?? 'error',
        currentHash: result?.currentHash ?? null,
        ...result,
      };
      const cache = MUTATION_CACHE_OPS.has(envelope.operation) ? this.outcomes : this.readOutcomes;
      const limit = MUTATION_CACHE_OPS.has(envelope.operation) ? MAX_OUTCOME_CACHE : MAX_READ_OUTCOME_CACHE;
      cache.set(replyId, reply);
      while (cache.size > limit) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    } finally {
      this.inFlightByRequestId.delete(replyId);
      resolveInFlight();
    }
    this._publishReply(replyId, reply);
  }

  _validateEnvelope(envelope, byteSize) {
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
      return { ok: false, message: 'IPC envelope must be a JSON object.' };
    }
    if (envelope.version !== IPC_PROTOCOL_VERSION) {
      return { ok: false, message: `Unsupported IPC protocol version "${envelope.version}".` };
    }
    if (envelope.session !== this.sessionId) {
      return { ok: false, message: 'IPC session mismatch.' };
    }
    if (typeof envelope.requestId !== 'string' || !REQUEST_ID_RE.test(envelope.requestId)) {
      return { ok: false, message: 'Invalid IPC requestId.' };
    }
    if (!ALLOWED_OPERATIONS.has(envelope.operation)) {
      return { ok: false, message: `Unsupported IPC operation "${envelope.operation}".` };
    }
    if (envelope.operation !== 'media' && byteSize > MAX_JSON_BYTES) {
      return { ok: false, message: 'IPC request exceeds 4 MiB JSON limit.' };
    }
    return { ok: true };
  }

  _publishReply(requestId, reply) {
    if (!REQUEST_ID_RE.test(requestId)) return;
    try {
      writeAtomicJson(path.join(this.outboxDir, `${requestId}.json`), reply);
    } catch {
      // Outbox may already be cleaned up on shutdown
    }
  }

  _safeUnlink(filePath) {
    try {
      unlinkSync(filePath);
    } catch {
      // ignore
    }
  }
}
