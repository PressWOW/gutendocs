import assert from 'node:assert/strict';
import test from 'node:test';
import { createProgress } from '../../src/cli/progress.js';

// Helper to strip ANSI CSI sequences for visual assertions
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
function stripAnsi(text) {
  return text.replace(ANSI_CSI_RE, '');
}

// Conservative display cell width mirror for width-budget assertions
const SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
function displayWidth(text) {
  let width = 0;
  for (const { segment } of SEGMENTER.segment(text)) {
    if (/[\u200D\uFE0F\u20E3]|\p{Extended_Pictographic}|\p{Emoji_Presentation}/u.test(segment)) {
      width += 2;
    } else if (/^[\x20-\x7E]\p{Mn}*$/u.test(segment) || /^[\u2800-\u28FF\u2713\u2717\u2026]$/u.test(segment)) {
      width += 1;
    } else if (/^(?:\p{Mn}|\p{Me}|\p{Cf})+$/u.test(segment)) {
      width += 0;
    } else if (/^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]\p{Mn}*$/u.test(segment)) {
      width += 1;
    } else {
      width += 2;
    }
  }
  return width;
}

function createHarness({
  isTTY = true,
  columns = 80,
  env = { LANG: 'en_US.UTF-8' },
  quiet = false,
  unicode,
  startMs = 1000,
  projectRoot,
  secrets,
} = {}) {
  const chunks = [];
  const stream = {
    isTTY,
    columns,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
  };

  let currentMs = startMs;
  let nowCalls = 0;
  const now = () => {
    nowCalls += 1;
    return currentMs;
  };

  let nextTimerId = 1;
  const activeTimers = new Map();
  let createdTimers = 0;
  let clearedTimers = 0;
  let unrefCalls = 0;
  const intervalDelays = [];

  const fakeSetInterval = (fn, delayMs) => {
    createdTimers += 1;
    intervalDelays.push(delayMs);
    const id = nextTimerId++;
    const handle = {
      id,
      fn,
      delayMs,
      unref() {
        unrefCalls += 1;
        return handle;
      },
    };
    activeTimers.set(id, handle);
    return handle;
  };

  const fakeClearInterval = (handle) => {
    if (handle && activeTimers.has(handle.id)) {
      activeTimers.delete(handle.id);
      clearedTimers += 1;
    }
  };

  const progress = createProgress({
    stream,
    env,
    quiet,
    unicode,
    now,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    projectRoot,
    secrets,
  });

  function advance(deltaMs) {
    currentMs += deltaMs;
  }

  function tick(count = 1, stepMs = 100) {
    for (let i = 0; i < count; i += 1) {
      currentMs += stepMs;
      for (const timer of [...activeTimers.values()]) {
        timer.fn();
      }
    }
  }

  return {
    progress,
    stream,
    chunks,
    get raw() {
      return chunks.join('');
    },
    get plain() {
      return stripAnsi(chunks.join(''));
    },
    get nowCalls() {
      return nowCalls;
    },
    resetNowCalls() {
      nowCalls = 0;
    },
    get timers() {
      return {
        created: createdTimers,
        cleared: clearedTimers,
        active: activeTimers.size,
        unrefCalls,
        delays: [...intervalDelays],
      };
    },
    advance,
    tick,
  };
}

function assertStylesResetPerWrite(chunks) {
  for (const chunk of chunks) {
    const opens = chunk.match(/\x1b\[(?:1;34|32|31)m/g) ?? [];
    const resets = chunk.match(/\x1b\[0m/g) ?? [];
    assert.equal(
      opens.length,
      resets.length,
      `Every styled write must reset in the same write: ${JSON.stringify(chunk)}`,
    );
    assert.doesNotMatch(
      chunk,
      /\x1b\[\?25[lh]/,
      `Cursor visibility must never be toggled: ${JSON.stringify(chunk)}`,
    );
  }
}

test('interactive TTY build lifecycle: heading, raw erases, resets, spinner, coalescing, and Next hint', () => {
  const h = createHarness({ isTTY: true, columns: 80 });

  h.progress.heading({ command: 'build', title: 'My Docs', includeDrafts: true });
  // Duplicate heading and late heading are ignored
  h.progress.heading({ command: 'deploy', title: 'Ignored', target: 'prod' });

  assert.equal(h.chunks.length, 1);
  assert.equal(h.chunks[0], '\x1b[1;34m==>\x1b[0m Building My Docs (including drafts)\n');

  h.progress.start('render', 'Rendering pages', { current: 0, total: 8 });
  assert.equal(h.timers.created, 1);
  assert.equal(h.timers.active, 1);
  assert.equal(h.timers.unrefCalls, 1);
  assert.deepEqual(h.timers.delays, [100]);

  // Immediate live frame uses \r\x1b[2K with no trailing newline and spinner frame 0
  const firstFrame = h.chunks[1];
  assert.ok(firstFrame.startsWith('\r\x1b[2K'));
  assert.ok(!firstFrame.endsWith('\n'));
  assert.equal(displayWidth(stripAnsi(firstFrame).replace(/^\r/, '')), 79);
  assert.match(firstFrame, /^(\r\x1b\[2K)    ⠋ Rendering pages +0 \/ 8$/);

  // Coalescing: multiple updates between ticks produce zero immediate writes
  const writesBeforeUpdates = h.chunks.length;
  h.progress.update({ current: 1, total: 8 });
  h.progress.update({ current: 2, total: 8 });
  h.progress.update({ current: 3, total: 8 });
  assert.equal(h.chunks.length, writesBeforeUpdates);

  // Next 100 ms tick advances spinner to ⠙ and renders latest coalesced metric 3 / 8
  h.tick(1, 100);
  const secondFrame = h.chunks[h.chunks.length - 1];
  assert.match(secondFrame, /^(\r\x1b\[2K)    ⠙ Rendering pages +3 \/ 8$/);
  assert.ok(!secondFrame.includes('%'), 'Never display percentages');

  // Cycle through remaining spinner frames
  h.tick(8, 100);
  assert.match(h.chunks[h.chunks.length - 1], /    ⠏ Rendering pages +3 \/ 8$/);
  h.tick(1, 100);
  assert.match(h.chunks[h.chunks.length - 1], /    ⠋ Rendering pages +3 \/ 8$/);

  // Complete stage: erases live line, writes green ✓ + duration + newline, stops timer
  h.advance(1200);
  h.progress.done();
  assert.equal(h.timers.active, 0);
  assert.equal(h.timers.cleared, 1);

  const doneChunk = h.chunks[h.chunks.length - 1];
  assert.ok(doneChunk.startsWith('\r\x1b[2K'));
  assert.ok(doneChunk.endsWith('\n'));
  assert.ok(doneChunk.includes('\x1b[32m✓\x1b[0m'));
  assert.match(stripAnsi(doneChunk).replace(/^\r/, ''), /^    ✓ Rendering pages +2s\n$/);

  // Standalone interactive build finish prints Next hint
  h.progress.finish();
  assert.equal(h.chunks[h.chunks.length - 1], '    Next: gutendocs preview\n');

  // Idempotent finish emits nothing more
  const countAfterFinish = h.chunks.length;
  h.progress.finish();
  h.progress.start('late', 'Should be ignored');
  h.progress.done();
  assert.equal(h.chunks.length, countAfterFinish);

  assertStylesResetPerWrite(h.chunks);
});

test('heading formats for edit and deploy (dry-run vs live) and ignoring irrelevant fields', () => {
  const editH = createHarness({ isTTY: true, columns: 80 });
  editH.progress.heading({
    command: 'edit',
    title: 'Docs',
    target: 'ignored-target',
    dryRun: true,
    includeDrafts: true,
  });
  assert.equal(stripAnsi(editH.raw), '==> Starting editor for Docs\n');

  const buildH = createHarness({ isTTY: true, columns: 80 });
  buildH.progress.heading({
    command: 'build',
    title: 'Docs',
    target: 'ignored-target',
    dryRun: true,
    includeDrafts: false,
  });
  assert.equal(stripAnsi(buildH.raw), '==> Building Docs\n');

  const dryDeployH = createHarness({ isTTY: true, columns: 80 });
  dryDeployH.progress.heading({
    command: 'deploy',
    title: 'Docs',
    target: 'staging',
    dryRun: true,
    includeDrafts: true,
  });
  assert.equal(stripAnsi(dryDeployH.raw), '==> Dry-run deploy Docs to staging\n');

  const liveDeployH = createHarness({ isTTY: true, columns: 80 });
  liveDeployH.progress.heading({
    command: 'deploy',
    title: 'Docs',
    target: 'production',
    dryRun: false,
  });
  assert.equal(stripAnsi(liveDeployH.raw), '==> Deploying Docs to production\n');

  // Stage can start before heading (library use); subsequent heading is ignored
  const libH = createHarness({ isTTY: true, columns: 80 });
  libH.progress.start('check', 'Checking project');
  libH.progress.heading({ command: 'build', title: 'Late Heading' });
  libH.progress.done();
  libH.progress.finish();
  assert.doesNotMatch(libH.plain, /Late Heading/);
  assert.doesNotMatch(libH.plain, /Next: gutendocs preview/);
});

test('metric validation, byte formatting (B/KiB/MiB/GiB), and live vs final duration formatting', () => {
  const h = createHarness({ isTTY: true, columns: 80 });
  h.progress.start('download', 'Downloading WordPress 7.2', { bytes: 0 });
  assert.match(h.chunks[h.chunks.length - 1], /0 B$/);

  const byteCases = [
    [{ bytes: 512 }, '512 B'],
    [{ bytes: 1023 }, '1023 B'],
    [{ bytes: 1024 }, '1 KiB'],
    [{ bytes: 1536 }, '1.5 KiB'],
    [{ bytes: 1048575 }, '1 MiB'], // 1023.999 KiB promotes to 1 MiB
    [{ bytes: Math.round(14.2 * 1024 * 1024) }, '14.2 MiB'],
    [{ bytes: 2 * 1024 * 1024 }, '2 MiB'],
    [{ bytes: 1024 ** 3 }, '1 GiB'],
    [{ bytes: Math.round(2.5 * 1024 ** 3) }, '2.5 GiB'],
    [{ bytes: Math.round(14.2 * 1024 * 1024), totalBytes: Math.round(42.1 * 1024 * 1024) }, '14.2 MiB / 42.1 MiB'],
    [{ bytes: 0, totalBytes: 1024 }, '0 B / 1 KiB'],
    [{ bytes: 1024, totalBytes: 1024 }, '1 KiB / 1 KiB'],
  ];
  for (const [metric, expected] of byteCases) {
    h.progress.update(metric);
    h.tick(1, 100);
    assert.ok(
      h.chunks[h.chunks.length - 1].endsWith(` ${expected}`),
      `Expected ${JSON.stringify(metric)} to format as "${expected}", got ${JSON.stringify(h.chunks[h.chunks.length - 1])}`,
    );
  }

  // Invalid metrics must fall back to floored elapsed stage time
  const invalidMetrics = [
    { current: -1, total: 5 },
    { current: 6, total: 5 },
    { current: 0, total: 0 },
    { current: 0, total: -2 },
    { current: 1.5, total: 5 },
    { current: 1, total: NaN },
    { current: 1, total: Infinity },
    { current: Number.MAX_SAFE_INTEGER + 1, total: Number.MAX_SAFE_INTEGER + 2 },
    { current: '1', total: '5' },
    { bytes: -1 },
    { bytes: 12.5 },
    { bytes: NaN },
    { bytes: Infinity },
    { bytes: Number.MAX_SAFE_INTEGER + 1 },
    { bytes: 2048, totalBytes: 1024 }, // bytes > totalBytes
    { bytes: 0, totalBytes: 0 }, // non-positive totalBytes
    { bytes: 0, totalBytes: -10 },
    { bytes: 100, totalBytes: 100.5 },
    { totalBytes: 1024 }, // missing bytes
    { current: 1, total: 2, bytes: 100 }, // ambiguous
    null,
  ];
  for (const bad of invalidMetrics) {
    h.progress.update(bad);
    h.tick(1, 0);
    // Elapsed is currently 1200ms -> floor seconds = 1s
    assert.ok(
      h.chunks[h.chunks.length - 1].endsWith(' 1s'),
      `Invalid metric ${JSON.stringify(bad)} must fall back to elapsed time, got ${JSON.stringify(h.chunks[h.chunks.length - 1])}`,
    );
  }

  // Live elapsed time floors seconds: 1999ms -> 1s, 2000ms -> 2s, 59999ms -> 59s, 60000ms -> 1m 0s, 125999ms -> 2m 5s
  h.advance(799);
  h.tick(1, 0); // 1999ms
  assert.ok(h.chunks[h.chunks.length - 1].endsWith(' 1s'));
  h.advance(1);
  h.tick(1, 0); // 2000ms
  assert.ok(h.chunks[h.chunks.length - 1].endsWith(' 2s'));
  h.advance(57999);
  h.tick(1, 0); // 59999ms
  assert.ok(h.chunks[h.chunks.length - 1].endsWith(' 59s'));
  h.advance(1);
  h.tick(1, 0); // 60000ms
  assert.ok(h.chunks[h.chunks.length - 1].endsWith(' 1m 0s'));
  h.advance(65999);
  h.tick(1, 0); // 125999ms
  assert.ok(h.chunks[h.chunks.length - 1].endsWith(' 2m 5s'));
  h.progress.done();
  assert.match(stripAnsi(h.chunks[h.chunks.length - 1]), /2m 6s\n$/);

  // Final durations across ms, seconds, and minutes+seconds
  const durationCases = [
    ['d1', 0.4, '0ms'],
    ['d2', 240.3, '240ms'],
    ['d3', 999.4, '999ms'],
    ['d4', 999.6, '1s'],
    ['d5', 8120, '8s'],
    ['d6', 59400, '59s'],
    ['d7', 59600, '1m 0s'],
    ['d8', 125400, '2m 5s'],
  ];
  for (const [id, ms, expected] of durationCases) {
    h.progress.start(id, `Stage ${id}`);
    h.advance(ms);
    h.progress.done();
    assert.ok(
      stripAnsi(h.chunks[h.chunks.length - 1]).endsWith(` ${expected}\n`),
      `Expected ${ms}ms final row to end with "${expected}", got ${JSON.stringify(h.chunks[h.chunks.length - 1])}`,
    );
  }

  // Start() and phase() accept { bytes, totalBytes } directly, and phase() without metric resets to elapsed time
  const dlH = createHarness({ isTTY: true, columns: 80 });
  dlH.progress.start('wordpress', 'Starting WordPress 7.2', {
    bytes: Math.round(14.2 * 1024 * 1024),
    totalBytes: Math.round(42.1 * 1024 * 1024),
  });
  const dlStart = dlH.chunks[dlH.chunks.length - 1];
  assert.ok(dlStart.endsWith(' 14.2 MiB / 42.1 MiB'), `Unexpected start metric: ${JSON.stringify(dlStart)}`);
  assert.ok(!dlStart.includes('%'));

  dlH.advance(2100);
  dlH.progress.phase('download', 'Downloading WordPress 7.2', {
    bytes: Math.round(21.5 * 1024 * 1024),
    totalBytes: Math.round(42.1 * 1024 * 1024),
  });
  dlH.tick(1, 0);
  const dlPhase = dlH.chunks[dlH.chunks.length - 1];
  assert.ok(dlPhase.endsWith(' 21.5 MiB / 42.1 MiB'), `Unexpected phase metric: ${JSON.stringify(dlPhase)}`);
  assert.ok(!dlPhase.includes('%'));

  dlH.progress.phase('boot', 'Starting WordPress and importing docs');
  dlH.tick(1, 0);
  const bootPhase = dlH.chunks[dlH.chunks.length - 1];
  assert.doesNotMatch(bootPhase, /MiB/);
  assert.ok(bootPhase.endsWith(' 2s'), `Expected phase() without metric to reset to elapsed time: ${JSON.stringify(bootPhase)}`);

  dlH.progress.phase('render', 'Rendering pages', { current: 2, total: 5 });
  dlH.tick(1, 0);
  assert.ok(dlH.chunks[dlH.chunks.length - 1].endsWith(' 2 / 5'));
  dlH.progress.phase('stage', 'Checking links');
  dlH.tick(1, 0);
  assert.doesNotMatch(dlH.chunks[dlH.chunks.length - 1], /2 \/ 5/);
  assert.ok(dlH.chunks[dlH.chunks.length - 1].endsWith(' 2s'));
  dlH.progress.done();
});

test('warnings and interrupt preserve order, redraw in finally even on throw, and preserve prefixes', () => {
  const h = createHarness({ isTTY: true, columns: 80 });
  h.progress.start('assets', 'Processing assets', { current: 2, total: 5 });

  const startCount = h.chunks.length;
  h.progress.warn('Warning: Missing alt text on hero.png');
  h.progress.warn('docs/pages/a.md:2:1: warning [alias-link] Use canonical.\n\n');

  const warnChunks = h.chunks.slice(startCount);
  // First warn: erase -> warning line -> redraw
  assert.equal(warnChunks[0], '\r\x1b[2K');
  assert.equal(warnChunks[1], 'Warning: Missing alt text on hero.png\n');
  assert.match(warnChunks[2], /^\r\x1b\[2K    ⠋ Processing assets +2 \/ 5$/);
  // Second warn: erase -> warning line (single trailing newline) -> redraw
  assert.equal(warnChunks[3], '\r\x1b[2K');
  assert.equal(warnChunks[4], 'docs/pages/a.md:2:1: warning [alias-link] Use canonical.\n');
  assert.match(warnChunks[5], /^\r\x1b\[2K    ⠋ Processing assets +2 \/ 5$/);

  // interrupt() calls write synchronously once, returns value, redraws in finally even when throwing
  let calls = 0;
  const val = h.progress.interrupt(() => {
    calls += 1;
    h.stream.write('Custom stdout/stderr line\n');
    return 42;
  });
  assert.equal(calls, 1);
  assert.equal(val, 42);

  const beforeThrow = h.chunks.length;
  assert.throws(
    () =>
      h.progress.interrupt(() => {
        throw new Error('callback boom');
      }),
    /callback boom/,
  );
  const afterThrow = h.chunks.slice(beforeThrow);
  assert.equal(afterThrow[0], '\r\x1b[2K');
  assert.match(afterThrow[1], /^\r\x1b\[2K    ⠋ Processing assets +2 \/ 5$/);

  // interrupt() when callback terminates the reporter must not redraw
  const reentrantH = createHarness({ isTTY: true, columns: 80 });
  reentrantH.progress.start('assets', 'Processing assets');
  const beforeRe = reentrantH.chunks.length;
  reentrantH.progress.interrupt(() => {
    reentrantH.progress.cancel();
  });
  // Only the erase before callback; no redraw in finally
  assert.deepEqual(reentrantH.chunks.slice(beforeRe), ['\r\x1b[2K']);

  // Warnings still pass through after finish()
  h.progress.done();
  h.progress.finish();
  const afterFinishCount = h.chunks.length;
  h.progress.warn('Warning: Post-finish notice');
  assert.equal(h.chunks[afterFinishCount], 'Warning: Post-finish notice\n');
});

test('terminal cleanup on both cancellation paths (cancel and unfinished finish) and failure with active phase label', () => {
  // Path 1: cancel() during active stage with nested phase
  const cancelH = createHarness({ isTTY: true, columns: 80 });
  cancelH.progress.heading({ command: 'build', title: 'My Docs' });
  cancelH.progress.start('wordpress', 'Starting WordPress 7.2');
  cancelH.advance(250.5);
  cancelH.progress.phase('download', 'Downloading WordPress 7.2', { bytes: 4096 });
  cancelH.tick(1, 100);
  cancelH.progress.cancel();

  assert.equal(cancelH.timers.active, 0);
  assert.equal(cancelH.timers.cleared, 1);
  assert.equal(cancelH.chunks[cancelH.chunks.length - 1], '\r\x1b[2K');
  assert.doesNotMatch(cancelH.plain, /Next: gutendocs preview/);
  assert.deepEqual(cancelH.progress.getTimings(), [
    {
      id: 'wordpress',
      parentId: null,
      startMs: 0,
      endMs: 350.5,
      durationMs: 350.5,
      status: 'cancelled',
    },
    {
      id: 'download',
      parentId: 'wordpress',
      startMs: 250.5,
      endMs: 350.5,
      durationMs: 100,
      status: 'cancelled',
    },
  ]);

  // Idempotent cancel writes nothing further
  const countAfterCancel = cancelH.chunks.length;
  cancelH.progress.cancel();
  cancelH.progress.fail('Late error');
  assert.equal(cancelH.chunks.length, countAfterCancel);

  // Path 2: finish() with unfinished stage treats it as cancelled and suppresses Next hint
  const unfinishedH = createHarness({ isTTY: true, columns: 80 });
  unfinishedH.progress.heading({ command: 'build', title: 'My Docs' });
  unfinishedH.progress.start('render', 'Rendering pages');
  unfinishedH.advance(500);
  unfinishedH.progress.finish();

  assert.equal(unfinishedH.timers.active, 0);
  assert.equal(unfinishedH.timers.cleared, 1);
  assert.equal(unfinishedH.chunks[unfinishedH.chunks.length - 1], '\r\x1b[2K');
  assert.doesNotMatch(unfinishedH.plain, /Next: gutendocs preview/);
  assert.deepEqual(unfinishedH.progress.getTimings(), [
    {
      id: 'render',
      parentId: null,
      startMs: 0,
      endMs: 500,
      durationMs: 500,
      status: 'cancelled',
    },
  ]);

  // Failure path: uses active phase label, replaces live line with red ✗ + duration, prints diagnostic once
  const failH = createHarness({ isTTY: true, columns: 80 });
  failH.progress.heading({ command: 'build', title: 'My Docs' });
  failH.progress.start('wordpress', 'Starting WordPress 7.2');
  failH.advance(2000);
  failH.progress.phase('download', 'Downloading WordPress 7.2', { bytes: 2048 });
  failH.advance(28000);
  failH.progress.fail(
    'Error [playground]: Bootstrap timeout (30s).\nFix: Retry or pin a cached WordPress version.\n',
  );
  // Idempotent second fail() must not print twice
  failH.progress.fail('Error [playground]: Duplicate error');

  assert.equal(failH.timers.active, 0);
  assert.equal(failH.timers.cleared, 1);
  assert.doesNotMatch(failH.plain, /Duplicate error/);
  assert.ok(failH.raw.includes('\x1b[31m✗\x1b[0m'));
  assert.match(
    stripAnsi(failH.chunks[failH.chunks.length - 2]).replace(/^\r/, ''),
    /^    ✗ Downloading WordPress 7\.2 +30s\n$/,
  );
  assert.equal(
    failH.chunks[failH.chunks.length - 1],
    'Error [playground]: Bootstrap timeout (30s).\nFix: Retry or pin a cached WordPress version.\n',
  );
  assertStylesResetPerWrite(failH.chunks);

  // Failure from idle still prints diagnostic once without fake stage row
  const idleFailH = createHarness({ isTTY: true, columns: 80 });
  idleFailH.progress.fail('Error [config]: Invalid gutendocs.json.');
  assert.equal(idleFailH.raw, 'Error [config]: Invalid gutendocs.json.\n');
});

test('nested fractional timings, single clock sample per boundary, start order, and snapshot isolation', () => {
  const h = createHarness({ isTTY: true, columns: 80, startMs: 500.125 });

  h.resetNowCalls();
  h.advance(10.25);
  h.progress.start('wordpress', 'Starting WordPress 7.2');
  assert.equal(h.nowCalls, 1, 'start() must sample clock exactly once');

  h.resetNowCalls();
  h.advance(5.5);
  h.progress.phase('setup', 'Preparing WordPress 7.2');
  assert.equal(h.nowCalls, 1, 'first phase() must sample clock exactly once');

  h.resetNowCalls();
  h.advance(12.375);
  h.progress.phase('launch'); // omitted label reverts to parent label
  assert.equal(h.nowCalls, 1, 'phase transition must share one clock sample');

  // Verify omitted phase label reverted to parent stage label and elapsed uses stage time (not phase time)
  h.advance(1990); // stage elapsed = 2007.875ms (2s), while launch phase elapsed = 1990ms (1s)
  h.tick(1, 0);
  assert.match(h.chunks[h.chunks.length - 1], /Starting WordPress 7\.2 +2s$/);

  // Only completed phase (`setup`) appears while `wordpress` and `launch` are still running
  const midTimings = h.progress.getTimings();
  assert.equal(midTimings.length, 1);
  assert.equal(midTimings[0].id, 'setup');

  h.resetNowCalls();
  h.advance(45.625);
  h.progress.done('WordPress 7.2 ready (cached)');
  assert.equal(h.nowCalls, 1, 'done() must close open phase and stage with one clock sample');

  const timings = h.progress.getTimings();
  assert.deepEqual(timings, [
    {
      id: 'wordpress',
      parentId: null,
      startMs: 10.25,
      endMs: 2063.75,
      durationMs: 2053.5,
      status: 'ok',
    },
    {
      id: 'setup',
      parentId: 'wordpress',
      startMs: 15.75,
      endMs: 28.125,
      durationMs: 12.375,
      status: 'ok',
    },
    {
      id: 'launch',
      parentId: 'wordpress',
      startMs: 28.125,
      endMs: 2063.75,
      durationMs: 2035.625,
      status: 'ok',
    },
  ]);

  // Verify exact allowed keys only (no labels, paths, error payloads, or tick history)
  for (const record of timings) {
    assert.deepEqual(Object.keys(record).sort(), [
      'durationMs',
      'endMs',
      'id',
      'parentId',
      'startMs',
      'status',
    ]);
    assert.equal(record.durationMs, record.endMs - record.startMs);
  }

  // Snapshot isolation: mutating returned copies does not affect internal state
  timings[0].status = 'failed';
  timings[0].durationMs = 999999;
  timings.push({ id: 'injected', parentId: null, startMs: 0, endMs: 0, durationMs: 0, status: 'ok' });

  const fresh = h.progress.getTimings();
  assert.equal(fresh.length, 3);
  assert.equal(fresh[0].status, 'ok');
  assert.equal(fresh[0].durationMs, 2053.5);

  // done() without replacement label uses parent stage label even after a renamed phase
  const labelH = createHarness({ isTTY: true, columns: 80 });
  labelH.progress.start('wp', 'Starting WordPress 7.2');
  labelH.progress.phase('dl', 'Downloading WordPress 7.2', { bytes: 1024 });
  labelH.advance(500);
  labelH.progress.done();
  assert.match(stripAnsi(labelH.chunks[labelH.chunks.length - 1]), /✓ Starting WordPress 7\.2 +500ms\n$/);
});

test('serial stage invariants: ignores duplicate stage IDs, starts while active, and orphan calls', () => {
  const h = createHarness({ isTTY: true, columns: 80 });

  // Orphan calls while idle are ignored
  h.progress.phase('orphan', 'Orphan');
  h.progress.update({ current: 1, total: 2 });
  h.progress.done('Orphan');
  assert.equal(h.chunks.length, 0);
  assert.deepEqual(h.progress.getTimings(), []);

  h.progress.start('check', 'Checking project');
  // Start while active is ignored
  h.progress.start('render', 'Should be ignored while active');
  h.advance(50);
  h.progress.done();

  // Duplicate stage ID is ignored even when idle again
  const writesBeforeDup = h.chunks.length;
  h.progress.start('check', 'Duplicate check');
  assert.equal(h.chunks.length, writesBeforeDup);
  assert.equal(h.timers.active, 0);
  assert.equal(h.progress.getTimings().length, 1);
});

test('plain mode (non-TTY, CI active, TERM=dumb) emits bounded milestones with no ANSI or timers', () => {
  const plainCases = [
    { name: 'non-TTY', isTTY: false, env: { LANG: 'en_US.UTF-8' } },
    { name: 'CI=true', isTTY: true, env: { LANG: 'en_US.UTF-8', CI: 'true' } },
    { name: 'CI=1', isTTY: true, env: { LANG: 'en_US.UTF-8', CI: '1' } },
    { name: 'TERM=dumb', isTTY: true, env: { LANG: 'en_US.UTF-8', TERM: 'dumb' } },
  ];

  for (const cfg of plainCases) {
    const h = createHarness({ isTTY: cfg.isTTY, env: cfg.env, columns: 80 });
    h.progress.heading({ command: 'build', title: 'My Docs' });
    h.progress.start('wordpress', 'Starting WordPress 7.2');
    h.advance(1000);
    h.progress.phase('download', 'Downloading WordPress 7.2', { bytes: 500000 });
    h.progress.update({ bytes: 1000000 });
    h.advance(7000);
    h.progress.done('WordPress 7.2 ready (cached)');
    h.progress.finish();

    assert.equal(h.timers.created, 0, `${cfg.name} must not create timers`);
    assert.doesNotMatch(h.raw, /\x1b/, `${cfg.name} must not emit ANSI escapes`);
    assert.doesNotMatch(h.raw, /\r/, `${cfg.name} must not emit carriage returns`);
    assert.doesNotMatch(h.raw, /Downloading/, `${cfg.name} must ignore phase/tick output`);
    assert.doesNotMatch(h.raw, /Next: gutendocs preview/, `${cfg.name} must not print interactive Next hint`);
    assert.equal(
      h.raw,
      [
        '==> Building My Docs',
        '    - Starting WordPress 7.2',
        '    ✓ WordPress 7.2 ready (cached)  8s',
        '',
      ].join('\n'),
    );
  }

  // Plain mode failure uses active phase label with no ANSI; cancel emits no ANSI
  const plainFail = createHarness({ isTTY: false, env: { LANG: 'en_US.UTF-8' } });
  plainFail.progress.heading({ command: 'build', title: 'My Docs' });
  plainFail.progress.start('wordpress', 'Starting WordPress 7.2');
  plainFail.advance(2000);
  plainFail.progress.phase('download', 'Downloading WordPress 7.2', { bytes: 4096 });
  plainFail.advance(28000);
  plainFail.progress.fail('Error [playground]: Download timed out.\nFix: Check network connectivity.');
  assert.doesNotMatch(plainFail.raw, /\x1b|\r/);
  assert.equal(
    plainFail.raw,
    [
      '==> Building My Docs',
      '    - Starting WordPress 7.2',
      '    ✗ Downloading WordPress 7.2  30s',
      'Error [playground]: Download timed out.',
      'Fix: Check network connectivity.',
      '',
    ].join('\n'),
  );

  const plainCancel = createHarness({ isTTY: false, env: { LANG: 'en_US.UTF-8' } });
  plainCancel.progress.start('check', 'Checking');
  plainCancel.progress.cancel();
  assert.doesNotMatch(plainCancel.raw, /\x1b|\r/);
  assert.equal(plainCancel.progress.getTimings()[0].status, 'cancelled');

  // Inactive CI values keep interactive mode active
  for (const inactiveCi of [undefined, '', '0', 'false', 'FALSE']) {
    const h = createHarness({
      isTTY: true,
      env: { LANG: 'en_US.UTF-8', CI: inactiveCi },
    });
    h.progress.start('check', 'Checking project');
    assert.equal(h.timers.created, 1, `CI=${String(inactiveCi)} should remain interactive`);
    h.progress.done();
  }
});

test('NO_COLOR disables color SGR while keeping TTY line erasure, and ASCII fallback follows locale/override', () => {
  // NO_COLOR=1 keeps \r\x1b[2K erasure and spinner, strips SGR color codes
  const noColorH = createHarness({
    isTTY: true,
    columns: 80,
    env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' },
  });
  noColorH.progress.heading({ command: 'build', title: 'My Docs' });
  noColorH.progress.start('check', 'Checking project');
  noColorH.tick(1, 100);
  noColorH.progress.done();
  noColorH.progress.finish();

  assert.doesNotMatch(noColorH.raw, /\x1b\[[0-9;]*m/, 'NO_COLOR=1 must suppress SGR colors');
  assert.ok(noColorH.raw.includes('\r\x1b[2K'), 'NO_COLOR=1 must still permit TTY line erasure');
  assert.ok(noColorH.raw.includes('✓'));
  assert.ok(noColorH.raw.includes('    Next: gutendocs preview\n'));

  // Empty NO_COLOR allows colors
  const emptyNoColorH = createHarness({
    isTTY: true,
    columns: 80,
    env: { LANG: 'en_US.UTF-8', NO_COLOR: '' },
  });
  emptyNoColorH.progress.heading({ command: 'build', title: 'My Docs' });
  assert.ok(emptyNoColorH.raw.includes('\x1b[1;34m==>\x1b[0m'));

  // ASCII fallback via locale precedence: LC_ALL > LC_CTYPE > LANG
  const lcAllWins = createHarness({
    isTTY: true,
    columns: 80,
    env: { LC_ALL: 'C', LANG: 'en_US.UTF-8', NO_COLOR: '1' },
  });
  lcAllWins.progress.heading({ command: 'build', title: 'My Docs' });
  lcAllWins.progress.start('check', 'Checking project');
  assert.match(lcAllWins.chunks[1], /^\r\x1b\[2K    \| Checking project +0s$/);
  lcAllWins.tick(1, 100);
  assert.match(lcAllWins.chunks[2], /^\r\x1b\[2K    \/ Checking project +0s$/);
  lcAllWins.tick(1, 100);
  assert.match(lcAllWins.chunks[3], /^\r\x1b\[2K    - Checking project +0s$/);
  lcAllWins.tick(1, 100);
  assert.match(lcAllWins.chunks[4], /^\r\x1b\[2K    \\ Checking project +0s$/);
  lcAllWins.progress.done();
  assert.match(lcAllWins.chunks[5], /^\r\x1b\[2K    \[ok\] Checking project +300ms\n$/);
  lcAllWins.progress.start('wp', 'Starting WordPress 7.2');
  lcAllWins.advance(30000);
  lcAllWins.progress.fail('Error [playground]: Timeout.');
  assert.match(lcAllWins.chunks[7], /^\r\x1b\[2K    \[failed\] Starting WordPress 7\.2 +30s\n$/);

  // Empty LC_ALL falls through to LC_CTYPE, then LANG
  const lcCtypeFallback = createHarness({
    isTTY: true,
    env: { LC_ALL: '', LC_CTYPE: 'de_DE.UTF-8', LANG: 'C' },
  });
  lcCtypeFallback.progress.start('check', 'Checking');
  assert.ok(lcCtypeFallback.raw.includes('⠋'));
  lcCtypeFallback.progress.done();

  // Explicit unicode override wins over locale
  const overrideTrue = createHarness({
    isTTY: true,
    env: { LC_ALL: 'C' },
    unicode: true,
  });
  overrideTrue.progress.start('check', 'Checking');
  assert.ok(overrideTrue.raw.includes('⠋'));
  overrideTrue.progress.done();

  const overrideFalse = createHarness({
    isTTY: true,
    env: { LANG: 'en_US.UTF-8' },
    unicode: false,
  });
  overrideFalse.progress.start('check', 'Checking');
  assert.ok(overrideFalse.raw.includes('|'));
  overrideFalse.progress.done();
});

test('quiet mode suppresses all chrome and timers while preserving warnings, fail diagnostics, and timings', () => {
  const h = createHarness({ isTTY: true, columns: 80, quiet: true });
  h.progress.heading({ command: 'build', title: 'My Docs' });
  h.progress.start('check', 'Checking project');
  h.advance(42.5);
  h.progress.warn('Warning: Deprecated option');
  h.progress.done();
  h.progress.start('wordpress', 'Starting WordPress 7.2');
  h.advance(100);
  h.progress.fail('Error [playground]: Failed to boot.');

  assert.equal(h.timers.created, 0);
  assert.equal(
    h.raw,
    'Warning: Deprecated option\nError [playground]: Failed to boot.\n',
  );
  assert.deepEqual(h.progress.getTimings(), [
    {
      id: 'check',
      parentId: null,
      startMs: 0,
      endMs: 42.5,
      durationMs: 42.5,
      status: 'ok',
    },
    {
      id: 'wordpress',
      parentId: null,
      startMs: 42.5,
      endMs: 142.5,
      durationMs: 100,
      status: 'failed',
    },
  ]);

  // Quiet successful build also suppresses Next hint
  const quietOk = createHarness({ isTTY: true, columns: 80, quiet: true });
  quietOk.progress.heading({ command: 'build', title: 'My Docs' });
  quietOk.progress.start('check', 'Checking');
  quietOk.progress.done();
  quietOk.progress.finish();
  assert.equal(quietOk.raw, '');
});

test('hint gating emits Next: gutendocs preview ONLY on successful interactive standalone build', () => {
  const scenarios = [
    {
      name: 'standalone interactive build',
      setup: (h) => {
        h.progress.heading({ command: 'build', title: 'Docs' });
        h.progress.start('check', 'Checking');
        h.progress.done();
        h.progress.finish();
      },
      expectHint: true,
    },
    {
      name: 'deploy with implicit build stages',
      setup: (h) => {
        h.progress.heading({ command: 'deploy', title: 'Docs', target: 'prod' });
        h.progress.start('target', 'Validating target');
        h.progress.done();
        h.progress.start('check', 'Checking');
        h.progress.done();
        h.progress.finish();
      },
      expectHint: false,
    },
    {
      name: 'edit command',
      setup: (h) => {
        h.progress.heading({ command: 'edit', title: 'Docs' });
        h.progress.start('check', 'Checking');
        h.progress.done();
        h.progress.finish();
      },
      expectHint: false,
    },
    {
      name: 'library use without heading',
      setup: (h) => {
        h.progress.start('check', 'Checking');
        h.progress.done();
        h.progress.finish();
      },
      expectHint: false,
    },
    {
      name: 'failed standalone build',
      setup: (h) => {
        h.progress.heading({ command: 'build', title: 'Docs' });
        h.progress.start('check', 'Checking');
        h.progress.fail('Error [check]: Failed.');
        h.progress.finish();
      },
      expectHint: false,
    },
    {
      name: 'cancelled standalone build',
      setup: (h) => {
        h.progress.heading({ command: 'build', title: 'Docs' });
        h.progress.start('check', 'Checking');
        h.progress.cancel();
        h.progress.finish();
      },
      expectHint: false,
    },
  ];

  for (const sc of scenarios) {
    const h = createHarness({ isTTY: true, columns: 80 });
    sc.setup(h);
    assert.equal(
      h.plain.includes('    Next: gutendocs preview\n'),
      sc.expectHint,
      `Hint expectation mismatch for "${sc.name}"`,
    );
  }
});

test('redacts gateway and deploy secrets, masks private paths, strips terminal escapes, and substitutes suspicious labels', () => {
  const fakePem =
    '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAACmZha2U=\n-----END OPENSSH PRIVATE KEY-----';

  const h = createHarness({
    isTTY: true,
    columns: 48, // narrow terminal to also verify diagnostics stay complete (never truncated)
    projectRoot: '/tmp/my-docs-project',
    env: {
      LANG: 'en_US.UTF-8',
      HOME: '/home/alice',
      TMPDIR: '/tmp',
      DEPLOY_SECRET_TOKEN: 'envSuperSecret9876',
    },
    secrets: ['explicitExtraSecret42'],
  });

  // Suspicious labels & terminal injection in heading/stage labels
  h.progress.heading({
    command: 'deploy',
    title: 'Docs\nwith \x1b[31mnewline\x1b[0m and \x1b]8;;https://evil.example\x07OSC\x1b\\',
    target: 'https://alice:s3cr3tPass@host.example/repo',
    dryRun: true,
  });
  const headingPlain = stripAnsi(h.chunks[0]);
  assert.doesNotMatch(headingPlain, /s3cr3tPass|evil\.example|\x1b/);
  assert.ok(headingPlain.startsWith('==> Dry-run deploy '));
  assert.equal(headingPlain.split('\n').length, 2, 'Heading must remain a single line');

  // Suspicious stage labels get substituted with generic fallback
  const suspiciousLabels = [
    'http://127.0.0.1:4321/_gutendocs/launch#abcdefghijklmnopqrstuvwxyz123456',
    'Cookie: gutendocs_gateway_session=supersecretcookie',
    'Authorization: Bearer my_secret_token_999',
    'password="top-secret-password"',
    `key=${fakePem}`,
    'Reading /home/alice/.ssh/id_ed25519',
    '{"host":"prod","token":"secret123"}',
    'Error: boom\n    at Object.run (/tmp/foo.js:1:1)',
  ];
  suspiciousLabels.forEach((badLabel, idx) => {
    h.progress.start(`s${idx}`, badLabel);
    const frame = stripAnsi(h.chunks[h.chunks.length - 1]).replace(/^\r/, '');
    assert.ok(frame.includes('Working'), `Suspicious label #${idx} must fall back to generic label: ${frame}`);
    assert.doesNotMatch(
      frame,
      /abcdefghijklmnopqrstuvwxyz123456|supersecretcookie|my_secret_token_999|top-secret-password|b3BlbnNzaC1rZXktdjE|id_ed25519|secret123/,
    );
    h.progress.done();
  });

  // Benign label with newlines/ANSI is flattened & stripped cleanly
  h.progress.start('clean', 'Checking\n\x1b[31mproject\x1b[0m\tand docs');
  assert.ok(stripAnsi(h.chunks[h.chunks.length - 1]).includes('Checking project and docs'));

  // Comprehensive diagnostic redaction (gateway + deploy + SSH + env + paths)
  const rawDiagnostic = [
    'Error [deploy] (path=/tmp/my-docs-project/gutendocs.json): Failed sync',
    'Launch: http://127.0.0.1:4321/_gutendocs/launch#abcdefghijklmnopqrstuvwxyz123456',
    'Cookie: gutendocs_gateway_session=supersecretcookie; wordpress_logged_in_a1b2c3=wpsecret1; wordpress_a1b2c3=wpsecret2',
    'x-gutendocs-internal-secret: internal-secret-val',
    'x-gutendocs-login-secret: login-secret-val',
    'Authorization: Bearer my_secret_token_999',
    'URL: https://alice:s3cr3tPass@host.example/repo?token=querySecret123',
    'KV: password="top-secret-password" MY_API_KEY=ghp_1234567890abcdef1234567890',
    `PEM: ${fakePem}`,
    'SSH: sshpass -p sshPass123 Enter passphrase for key \'/home/alice/.ssh/id_ed25519\': keyPass456',
    'Known: envSuperSecret9876 explicitExtraSecret42',
    'Paths: /tmp/my-docs-project/docs/pages/index.md /tmp/my-docs-project/node_modules/@wp-playground/cli/index.js /home/alice/.wordpress-playground/7.2.zip /tmp/gutendocs-run-42/bootstrap.json ~/.ssh/known_hosts',
    'Escape: \x1bc\x1b[31mRED\x1b[0m\x1b]0;hijack\x07',
    'Fix: Check credentials and retry.',
  ].join('\n');

  h.progress.fail(rawDiagnostic);
  const emittedDiag = h.chunks[h.chunks.length - 1];

  // Zero secret or private path leakage
  const forbidden = [
    'abcdefghijklmnopqrstuvwxyz123456',
    'supersecretcookie',
    'wpsecret1',
    'wpsecret2',
    'internal-secret-val',
    'login-secret-val',
    'my_secret_token_999',
    's3cr3tPass',
    'querySecret123',
    'top-secret-password',
    'ghp_1234567890abcdef1234567890',
    'b3BlbnNzaC1rZXktdjE',
    'sshPass123',
    'keyPass456',
    'envSuperSecret9876',
    'explicitExtraSecret42',
    '/home/alice/.ssh/id_ed25519',
    '~/.ssh/known_hosts',
    'node_modules/@wp-playground/cli',
    '/home/alice/.wordpress-playground',
    '/tmp/gutendocs-run-42',
    '\x1b',
  ];
  for (const secret of forbidden) {
    assert.ok(!emittedDiag.includes(secret), `Diagnostic leaked forbidden substring: ${secret}`);
  }

  // Expected safe replacements & project-relative paths & complete (untruncated) Fix line
  assert.ok(emittedDiag.includes('path=gutendocs.json'));
  assert.ok(emittedDiag.includes('docs/pages/index.md'));
  assert.ok(emittedDiag.includes('<dependency>'));
  assert.ok(emittedDiag.includes('<cache>'));
  assert.ok(emittedDiag.includes('<temp>'));
  assert.ok(emittedDiag.includes('<ssh>'));
  assert.ok(emittedDiag.includes('https://alice:[REDACTED]@host.example/repo'));
  assert.ok(emittedDiag.includes('#[REDACTED]'));
  assert.ok(emittedDiag.includes('Fix: Check credentials and retry.\n'));
});

test('width budgeting: default 80, cap 100, reserve last col, dynamic resize, degradation order, wide glyphs, and zero width', () => {
  // Default width (absent/invalid columns -> 80 -> 79 usable cells)
  for (const invalidCols of [undefined, NaN, -5, Infinity]) {
    const h = createHarness({ isTTY: true, columns: invalidCols });
    h.progress.start('check', 'Checking project');
    const line = stripAnsi(h.chunks[0]).replace(/^\r/, '');
    assert.equal(displayWidth(line), 79);
    h.progress.done();
  }

  // Wide terminal (160 cols) capped at 100 cells; 100 cols reserves last col (99 cells)
  const wideH = createHarness({ isTTY: true, columns: 160 });
  wideH.progress.start('check', 'Checking project');
  assert.equal(displayWidth(stripAnsi(wideH.chunks[0]).replace(/^\r/, '')), 100);
  wideH.stream.columns = 100;
  wideH.tick(1, 100);
  assert.equal(displayWidth(stripAnsi(wideH.chunks[1]).replace(/^\r/, '')), 99);
  wideH.progress.done();

  // Dynamic resize + 48 cols (47 usable cells) + Dry-run prefix kept visible first
  const narrowH = createHarness({ isTTY: true, columns: 48 });
  narrowH.progress.heading({
    command: 'deploy',
    title: 'Very Long Documentation Site Name Here',
    target: 'production-cluster',
    dryRun: true,
  });
  const narrowHeading = stripAnsi(narrowH.chunks[0]).trimEnd();
  assert.ok(displayWidth(narrowHeading) <= 47);
  assert.ok(narrowHeading.startsWith('==> Dry-run deploy '));
  assert.ok(narrowHeading.endsWith('…'));

  // Degradation order test:
  // 1. At 48 columns (47 usable cells), KEEP the 4-space indent by truncating the label FIRST
  narrowH.progress.start('s1', 'Downloading WordPress 7.2 and verifying archive', { bytes: Math.round(14.2 * 1024 * 1024) });
  const step1 = stripAnsi(narrowH.chunks[narrowH.chunks.length - 1]).replace(/^\r/, '');
  assert.equal(displayWidth(step1), 47);
  assert.ok(step1.startsWith('    ⠋ Downloading WordPress 7.2'), `Expected 4-space indent preserved at 48 cols: ${JSON.stringify(step1)}`);
  assert.ok(step1.includes('…'));
  assert.ok(step1.endsWith(' 14.2 MiB'));
  narrowH.progress.done();

  // 1b. At 48 columns (47 usable cells), { bytes, totalBytes } also preserves 4-space indent by truncating label first
  narrowH.progress.start('s1b', 'Downloading WordPress 7.2 archive', {
    bytes: Math.round(14.2 * 1024 * 1024),
    totalBytes: Math.round(42.1 * 1024 * 1024),
  });
  const step1b = stripAnsi(narrowH.chunks[narrowH.chunks.length - 1]).replace(/^\r/, '');
  assert.equal(displayWidth(step1b), 47);
  assert.ok(step1b.startsWith('    ⠋ Downloading'), `Expected 4-space indent preserved for bytes/totalBytes at 48 cols: ${JSON.stringify(step1b)}`);
  assert.ok(step1b.includes('…'));
  assert.ok(step1b.endsWith(' 14.2 MiB / 42.1 MiB'));
  assert.ok(!step1b.includes('%'));
  narrowH.progress.done();

  // 1c. Failure rows at 48 columns preserve 4-space indent in both Unicode and ASCII modes (use dedicated harnesses since fail() is terminal)
  const narrowUniFailH = createHarness({ isTTY: true, columns: 48, env: { LANG: 'en_US.UTF-8', NO_COLOR: '1' } });
  narrowUniFailH.progress.start('sFailU', 'Starting WordPress 7.2');
  narrowUniFailH.advance(30000);
  narrowUniFailH.progress.fail('Error [playground]: Failed.');
  const stepFailU = stripAnsi(narrowUniFailH.chunks[narrowUniFailH.chunks.length - 2]).replace(/^\r/, '').trimEnd();
  assert.ok(displayWidth(stepFailU) <= 47);
  assert.equal(stepFailU, '    ✗ Starting WordPress 7.2                30s');

  const narrowAsciiFailH = createHarness({ isTTY: true, columns: 48, unicode: false, env: { LANG: 'C' } });
  narrowAsciiFailH.progress.start('sFailA', 'Downloading WordPress 7.2 archive and verifying');
  narrowAsciiFailH.advance(30000);
  narrowAsciiFailH.progress.fail('Error [playground]: Failed.');
  const stepFailA = stripAnsi(narrowAsciiFailH.chunks[narrowAsciiFailH.chunks.length - 2]).replace(/^\r/, '').trimEnd();
  assert.ok(displayWidth(stepFailA) <= 47);
  assert.ok(stepFailA.startsWith('    [failed] Downloading WordPress'), `Expected 4-space indent on ASCII fail row at 48 cols: ${JSON.stringify(stepFailA)}`);
  assert.ok(stepFailA.includes('...'));
  assert.ok(stepFailA.endsWith(' 30s'));

  // 2. Drop 4-space indent ONLY as a last resort when even a minimal truncated label cannot fit with indent
  narrowH.stream.columns = 19; // 18 usable cells: with 4-space indent + '⠋ ' + ' ' + '14.2 MiB' = 15 -> only 3 cells (<4), so indent drops -> 7 cells for label
  narrowH.progress.start('s2', 'Downloading WordPress 7.2 archive', { bytes: Math.round(14.2 * 1024 * 1024) });
  const step2 = stripAnsi(narrowH.chunks[narrowH.chunks.length - 1]).replace(/^\r/, '');
  assert.equal(displayWidth(step2), 18);
  assert.ok(step2.startsWith('⠋ '), `Expected indent dropped at 18 usable cells: ${JSON.stringify(step2)}`);
  assert.ok(step2.includes('…'));
  assert.ok(step2.endsWith(' 14.2 MiB'));
  narrowH.progress.done();

  // 3. Drop metric when even a short label cannot fit alongside metric without indent
  narrowH.stream.columns = 13; // 12 usable cells; '⠋ ' (2) + ' ' (1) + '14.2 MiB' (8) leaves 1 cell -> drops metric
  narrowH.progress.start('s3', 'Downloading WordPress', { bytes: Math.round(14.2 * 1024 * 1024) });
  const step3 = stripAnsi(narrowH.chunks[narrowH.chunks.length - 1]).replace(/^\r/, '');
  assert.ok(displayWidth(step3) <= 12);
  assert.ok(!step3.includes('MiB'), `Expected metric dropped at 12 usable cells: ${JSON.stringify(step3)}`);
  assert.ok(step3.startsWith('⠋ '));
  assert.ok(step3.endsWith('…'));
  narrowH.progress.done();

  // 4. Clip marker at tiny widths (ASCII [failed] = 8 cells at 5 usable cells)
  const tinyH = createHarness({ isTTY: true, columns: 6, unicode: false }); // 5 usable cells
  tinyH.progress.start('s4', 'Starting WordPress');
  tinyH.progress.fail('Error [playground]: Failed.');
  const failRow = stripAnsi(tinyH.chunks[1]).replace(/^\r/, '').trimEnd();
  assert.equal(failRow, '[fail');
  assert.equal(displayWidth(failRow), 5);
  assertStylesResetPerWrite(tinyH.chunks);

  // 5. Omit frame completely at zero usable width (columns = 1 or columns = 0)
  for (const zeroCols of [0, 1]) {
    const zeroH = createHarness({ isTTY: true, columns: zeroCols });
    zeroH.progress.heading({ command: 'build', title: 'My Docs' });
    zeroH.progress.start('check', 'Checking');
    zeroH.tick(1, 100);
    zeroH.progress.done();
    zeroH.progress.finish();
    assert.equal(zeroH.raw, '', `Expected omitted chrome at columns=${zeroCols}`);
  }

  // Live resize down to 0 usable width erases active line and recovers on resize back up
  const resizeZeroH = createHarness({ isTTY: true, columns: 80 });
  resizeZeroH.progress.start('check', 'Checking project');
  resizeZeroH.stream.columns = 1; // 0 usable cells
  resizeZeroH.tick(1, 100);
  assert.equal(resizeZeroH.chunks[resizeZeroH.chunks.length - 1], '\r\x1b[2K');
  resizeZeroH.stream.columns = 48; // 47 usable cells
  resizeZeroH.tick(1, 100);
  assert.equal(displayWidth(stripAnsi(resizeZeroH.chunks[resizeZeroH.chunks.length - 1]).replace(/^\r/, '')), 47);
  resizeZeroH.progress.done();

  // Wide CJK, emoji ZWJ, flag, and keycap clusters never exceed budget or split graphemes
  const wideGlyphLabel = '构建文档 🚀 👩‍💻 🇩🇪 1️⃣ Café\u0301 站点发布中';
  for (const cols of [1, 2, 5, 10, 15, 24, 35, 48, 80]) {
    const usable = Math.min(Math.max(0, cols - 1), 100);
    const gh = createHarness({ isTTY: true, columns: cols });
    gh.progress.heading({ command: 'build', title: wideGlyphLabel });
    gh.progress.start('g1', wideGlyphLabel, { current: 3, total: 8 });
    gh.tick(1, 100);
    gh.progress.done();
    gh.progress.finish();

    for (const chunk of gh.chunks) {
      const visible = stripAnsi(chunk).replace(/^\r/, '').replace(/\n$/, '');
      assert.ok(
        displayWidth(visible) <= usable,
        `Width ${displayWidth(visible)} exceeded usable ${usable} at cols=${cols}: ${JSON.stringify(visible)}`,
      );
      // Ensure no broken UTF-16 surrogate halves
      assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(visible));
    }
    assertStylesResetPerWrite(gh.chunks);
  }
});

test('does not attach global process listeners or write to stdout', () => {
  const sigintBefore = process.listenerCount('SIGINT');
  const sigtermBefore = process.listenerCount('SIGTERM');
  let stdoutWrites = 0;
  const origStdoutWrite = process.stdout.write;
  process.stdout.write = (...args) => {
    stdoutWrites += 1;
    return origStdoutWrite.apply(process.stdout, args);
  };

  try {
    const h = createHarness({ isTTY: true, columns: 80 });
    h.progress.heading({ command: 'build', title: 'My Docs' });
    h.progress.start('check', 'Checking project');
    h.tick(2, 100);
    h.progress.done();
    h.progress.finish();
  } finally {
    process.stdout.write = origStdoutWrite;
  }

  assert.equal(stdoutWrites, 0);
  assert.equal(process.listenerCount('SIGINT'), sigintBefore);
  assert.equal(process.listenerCount('SIGTERM'), sigtermBefore);
});
