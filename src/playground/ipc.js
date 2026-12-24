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
const ALLOWED_OPERATIONS = new Set(['ping', 'check', 'reconcile', 'impact', 'save', 'delete', 'result', 'media']);
const MUTATION_CACHE_OPS = new Set(['ping', 'impact', 'save', 'delete', 'media']);
const MAX_JSON_BYTES = 4 * 1024 * 1024; // 4 MiB for text/doc requests
const MAX_MEDIA_BYTES = 20 * 1024 * 1024; // 20 MiB for base64 media staging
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
      // ignore temp cleanup errors
    }
    throw err;
  }
}

/**
 * Private mounted file IPC server (inbox/outbox atomic temp-write + rename).
 * Watches the inbox directory with both fs.watch and a fast periodic rescan fallback,
 * validates envelopes, caches outcomes by requestId for retry/reconciliation, and publishes atomic replies.
 */
export class FileIpcServer {
  constructor({ ipcDir, sessionId, handler, pollIntervalMs = 20 }) {
    this.ipcDir = ipcDir;
    this.inboxDir = path.join(ipcDir, 'inbox');
    this.outboxDir = path.join(ipcDir, 'outbox');
    this.sessionId = sessionId;
    this.handler = handler;
    this.pollIntervalMs = pollIntervalMs;

    this.outcomes = new Map(); // requestId -> reply object (mutations & lightweight ops)
    this.readOutcomes = new Map(); // requestId -> bounded tiny cache for reconcile/document reads
    this.inFlight = new Set(); // active request filenames
    this.inFlightByRequestId = new Map(); // requestId -> Promise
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
        if (!this.closed) {
          this.scanInbox();
        }
      });
      this.watcher.on('error', () => {
        // Periodic rescan fallback keeps IPC working even if fs.watch errors
      });
    } catch {
      // Fall back to periodic rescan alone
    }

    this.timer = setInterval(() => {
      if (!this.closed) {
        this.scanInbox();
      }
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
    if (!existsSync(this.inboxDir)) {
      return;
    }
    let files;
    try {
      files = readdirSync(this.inboxDir);
    } catch {
      return;
    }

    for (const filename of files) {
      if (!filename.endsWith('.json') || filename.startsWith('.')) {
        continue;
      }
      if (this.inFlight.has(filename)) {
        continue;
      }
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

    if (!stat.isFile()) {
      return;
    }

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

    // Handle outcome reconciliation (`result` operation)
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
      // If the target request is still finishing on Node, wait for its completion before reading outcomes
      const pending = this.inFlightByRequestId.get(targetId);
      if (pending) {
        await pending.catch(() => undefined);
      }
      const cached = this.outcomes.get(targetId) ?? this.readOutcomes.get(targetId);
      if (cached) {
        this._publishReply(replyId, {
          ...cached,
          requestId: replyId,
          reconciledRequestId: targetId,
        });
      } else {
        this._publishReply(replyId, {
          version: IPC_PROTOCOL_VERSION,
          requestId: replyId,
          status: 'unknown',
          currentHash: null,
          reconciledRequestId: targetId,
          message: `No completed outcome found for request "${targetId}".`,
        });
      }
      return;
    }

    // Replay cached outcome for duplicate requestId (idempotent retry)
    const existingOutcome = this.outcomes.get(replyId) ?? this.readOutcomes.get(replyId);
    if (existingOutcome) {
      this._publishReply(replyId, existingOutcome);
      return;
    }

    // If an identical requestId is already in flight, wait for it and replay its outcome
    const existingInFlight = this.inFlightByRequestId.get(replyId);
    if (existingInFlight) {
      await existingInFlight.catch(() => undefined);
      const completedOutcome = this.outcomes.get(replyId) ?? this.readOutcomes.get(replyId);
      if (completedOutcome) {
        this._publishReply(replyId, completedOutcome);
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

      // Cache mutation outcomes in the 2,000-entry FIFO so retries & result reconciliation stay exact;
      // route all read operations (check/reconcile) to the tiny bounded cache so polling never evicts mutations.
      if (MUTATION_CACHE_OPS.has(envelope.operation)) {
        this.outcomes.set(replyId, reply);
        while (this.outcomes.size > MAX_OUTCOME_CACHE) {
          const oldestKey = this.outcomes.keys().next().value;
          if (oldestKey === undefined) break;
          this.outcomes.delete(oldestKey);
        }
      } else {
        this.readOutcomes.set(replyId, reply);
        while (this.readOutcomes.size > MAX_READ_OUTCOME_CACHE) {
          const oldestKey = this.readOutcomes.keys().next().value;
          if (oldestKey === undefined) break;
          this.readOutcomes.delete(oldestKey);
        }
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
      return {
        ok: false,
        message: `Unsupported IPC protocol version "${envelope.version}" (expected ${IPC_PROTOCOL_VERSION}).`,
      };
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
    if (!REQUEST_ID_RE.test(requestId)) {
      return;
    }
    try {
      const outPath = path.join(this.outboxDir, `${requestId}.json`);
      writeAtomicJson(outPath, reply);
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
