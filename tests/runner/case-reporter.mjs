import { appendFileSync } from 'node:fs';

const MAX_ERROR_LEN = 500;
const CASE_EVENTS = new Set([
  'test:dequeue',
  'test:start',
  'test:complete',
  'test:pass',
  'test:fail',
]);
const ACTIVITY_EVENTS = new Set([
  'test:stdout',
  'test:stderr',
  'test:diagnostic',
]);
const ACTIVITY_THROTTLE_MS = 1000;

function extractErrorMessage(err) {
  if (!err) return null;
  const raw = err.cause?.message ?? err.message ?? String(err);
  const text = String(raw).trim();
  if (!text) return null;
  return text.length > MAX_ERROR_LEN ? `${text.slice(0, MAX_ERROR_LEN)}...` : text;
}

function appendJsonLine(eventFile, payload) {
  try {
    appendFileSync(eventFile, `${JSON.stringify(payload)}\n`, 'utf8');
  } catch {
    // Ignore write failures during abrupt worker teardown.
  }
}

/**
 * Silent `node --test` custom reporter that streams structured NDJSON case events
 * directly to `GUTENDOCS_EVENT_FILE` using OS-flushed appends so hangs/SIGKILL
 * preserve the active test case identity. Never yields output, so pairing with
 * `--test-reporter=spec` leaves human console output untouched.
 */
export default async function* caseReporter(source) {
  const eventFile = process.env.GUTENDOCS_EVENT_FILE;
  if (!eventFile) {
    for await (const _ev of source) {
      // Drain stream without overhead when no event file is configured.
    }
    return;
  }

  let lastActivityWriteAt = 0;

  for await (const ev of source) {
    const type = ev?.type;
    if (CASE_EVENTS.has(type)) {
      const d = ev.data ?? {};
      const details = d.details ?? null;
      const err = details?.error ?? null;
      appendJsonLine(eventFile, {
        t: Date.now(),
        type,
        name: typeof d.name === 'string' ? d.name : null,
        nesting: Number.isInteger(d.nesting) ? d.nesting : 0,
        file: typeof d.file === 'string' ? d.file : null,
        line: Number.isInteger(d.line) ? d.line : null,
        column: Number.isInteger(d.column) ? d.column : null,
        skip: d.skip ?? false,
        todo: d.todo ?? false,
        detailsType: typeof details?.type === 'string' ? details.type : null,
        durationMs: typeof details?.duration_ms === 'number' ? details.duration_ms : null,
        failureType: typeof err?.failureType === 'string' ? err.failureType : null,
        errorMessage: extractErrorMessage(err),
      });
    } else if (ACTIVITY_EVENTS.has(type)) {
      const now = Date.now();
      if (now - lastActivityWriteAt >= ACTIVITY_THROTTLE_MS) {
        lastActivityWriteAt = now;
        appendJsonLine(eventFile, { t: now, type: 'activity' });
      }
    }
  }
}
