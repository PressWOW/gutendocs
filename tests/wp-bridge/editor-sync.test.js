import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ADMIN_COMMON_JS = path.join(REPO_ROOT, 'src', 'wp-bridge', 'assets', 'admin-common.js');
const EDITOR_SYNC_JS = path.join(REPO_ROOT, 'src', 'wp-bridge', 'assets', 'editor-sync.js');
const ADMIN_COMMON_SOURCE = readFileSync(ADMIN_COMMON_JS, 'utf8');
const EDITOR_SYNC_SOURCE = readFileSync(EDITOR_SYNC_JS, 'utf8');

function createMockEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const evt = typeof event === 'string' ? { type: event } : event;
      for (const fn of [...(listeners.get(evt.type) ?? [])]) fn(evt);
      return true;
    },
  };
}

function loadEditorSyncHarness({
  hasGetEntityRecordNonTransientEdits = true,
  apiFetchHandler = async () => ({ status: 'ok', reason: 'unchanged', currentHash: 'a'.repeat(64) }),
  initialSlug = 'index',
  fsSeqUrl = '',
  fetchHandler = null,
} = {}) {
  const storeState = {
    isEditedPostDirty: false,
    nonTransientEdits: {},
    hasEditsForEntityRecord: false,
    entityRecordEdits: null,
    content: '<p>Initial content.</p>',
    title: 'Home',
    notices: [],
    receiveEntityRecordsCalls: 0,
    savePostCalls: 0,
  };

  const subscribers = new Set();
  const middlewares = [];
  const scheduledTimers = new Map();
  const scheduledDelays = [];
  let nextTimerId = 1;

  const canvasDoc = createMockEventTarget();
  const canvasIframe = {
    isConnected: true,
    contentDocument: canvasDoc,
    contentWindow: { scrollY: 0, scrollX: 0, scrollTo() {} },
    addEventListener() {},
  };

  const doc = {
    ...createMockEventTarget(),
    visibilityState: 'visible',
    body: {},
    documentElement: {},
    querySelector: (s) => (s === 'iframe[name="editor-canvas"]' ? canvasIframe : null),
  };

  const apiFetch = async (opts) => {
    let idx = 0;
    const run = async (curOpts) => {
      if (idx < middlewares.length) {
        const mw = middlewares[idx++];
        return mw(curOpts, run);
      }
      return apiFetchHandler(curOpts);
    };
    return run(opts);
  };
  apiFetch.use = (fn) => middlewares.push(fn);

  const coreSelect = {
    getEntityRecordEdits: () => storeState.entityRecordEdits,
    hasEditsForEntityRecord: () => storeState.hasEditsForEntityRecord,
    getEntityRecord: () => null,
    getEntityConfig: () => ({ baseURL: '/wp/v2/pages' }),
    ...(hasGetEntityRecordNonTransientEdits ? { getEntityRecordNonTransientEdits: () => storeState.nonTransientEdits } : {}),
  };

  const editorSelect = {
    getCurrentPost: () => ({ id: 101, slug: initialSlug }),
    isEditedPostDirty: () => storeState.isEditedPostDirty,
    getEditedPostContent: () => storeState.content,
    isSavingPost: () => false,
    isAutosavingPost: () => false,
    getEditedPostAttribute: (k) => (k === 'title' ? storeState.title : k === 'meta' ? {} : ''),
  };

  const noticesDispatch = {
    createWarningNotice(content, options = {}) { storeState.notices.push({ status: 'warning', content, ...options }); },
    createErrorNotice(content, options = {}) { storeState.notices.push({ status: 'error', content, ...options }); },
    createSuccessNotice(content, options = {}) { storeState.notices.push({ status: 'success', content, ...options }); },
    removeNotice(id) {
      for (let i = storeState.notices.length - 1; i >= 0; i -= 1) {
        if (storeState.notices[i].id === id) storeState.notices.splice(i, 1);
      }
    },
  };

  const win = {
    ...createMockEventTarget(),
    location: { origin: 'http://127.0.0.1:4321' },
    document: doc,
    ...(fetchHandler ? { fetch: fetchHandler } : {}),
    setTimeout(fn, delay) { const id = nextTimerId++; scheduledDelays.push(delay); scheduledTimers.set(id, fn); return id; },
    clearTimeout(id) { scheduledTimers.delete(id); },
    requestAnimationFrame(fn) { fn(); return 1; },
  };

  class MockMutationObserver { observe() {} disconnect() {} }
  class MockCustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }

  const sandbox = {
    window: win, document: doc, MutationObserver: MockMutationObserver, CustomEvent: MockCustomEvent,
    URL, URLSearchParams, Promise, Error, Object, Array, String, Number, Boolean, Math, JSON,
    gutendocsEditorState: {
      postId: 101, postType: 'page', restBase: '/wp/v2/pages', hierarchical: true,
      key: 'pages/guide/install', folder: 'pages', stem: 'guide/install', slug: initialSlug,
      baseHash: 'a'.repeat(64), retired: false, initialStatus: 'ok', initialDiagnostics: [], pollInterval: 1000,
      ...(fsSeqUrl ? { fsSeqUrl } : {}),
    },
    wp: {
      apiFetch,
      data: {
        select: (n) => (n === 'core/editor' ? editorSelect : n === 'core' ? coreSelect : {}),
        dispatch: (n) => {
          if (n === 'core/notices') return noticesDispatch;
          if (n === 'core') return { receiveEntityRecords() { storeState.receiveEntityRecordsCalls += 1; } };
          if (n === 'core/editor') return {
            lockPostSaving() {}, unlockPostSaving() {}, lockPostAutosaving() {}, unlockPostAutosaving() {},
            savePost: async () => { storeState.savePostCalls += 1; },
          };
          return {};
        },
        subscribe: (fn) => { subscribers.add(fn); return () => subscribers.delete(fn); },
        batch: (fn) => fn(),
      },
    },
  };

  const ctx = vm.createContext(sandbox);
  vm.runInContext(ADMIN_COMMON_SOURCE, ctx, { filename: ADMIN_COMMON_JS });
  vm.runInContext(EDITOR_SYNC_SOURCE, ctx, { filename: EDITOR_SYNC_JS });
  const notifyStore = () => { for (const fn of [...subscribers]) fn(); };
  notifyStore();

  return {
    storeState, doc, canvasDoc, win, apiFetch, notifyStore, scheduledTimers, scheduledDelays,
    getSync: () => win.gutendocsEditorSync,
    cleanup() { win.dispatchEvent('beforeunload'); scheduledTimers.clear(); },
  };
}

test('editor-sync protects dirty edits, auto-refreshes clean tabs, and offers warning + Save my copy (no overwrite negotiation)', async () => {
  const h = loadEditorSyncHarness({
    apiFetchHandler: async () => ({
      status: 'conflict', reason: 'changed', currentHash: 'c'.repeat(64), refreshed: true,
      record: { id: 101, title: { raw: 'External Disk Title' } },
    }),
  });
  try {
    // Clean tab auto-refreshes automatically on disk change
    assert.equal(h.getSync().getState().isDirty, false);
    await h.getSync().pollNow();
    assert.equal(h.storeState.receiveEntityRecordsCalls, 1);
    assert.equal(h.getSync().getState().baseHash, 'c'.repeat(64));

    // Dirty tab (via IME or store edits) never overwrites and shows simplified conflict warning
    h.canvasDoc.dispatchEvent({ type: 'compositionstart' });
    assert.equal(h.getSync().getState().isDirty, true);
    await h.getSync().pollNow();
    assert.equal(h.storeState.receiveEntityRecordsCalls, 1);
    const conflictNotice = h.storeState.notices.find((n) => n.id === 'gutendocs-disk-conflict-notice');
    assert.ok(conflictNotice && conflictNotice.isDismissible === false);
    assert.ok(conflictNotice.actions.some((a) => a.label === 'Save my copy'));
    assert.ok(!conflictNotice.actions.some((a) => /overwrite/i.test(a.label)), 'overwrite negotiation must be removed');

    h.canvasDoc.dispatchEvent({ type: 'compositionend' });
    assert.equal(h.getSync().getState().isDirty, false);
  } finally {
    h.cleanup();
  }

  const h2 = loadEditorSyncHarness({ hasGetEntityRecordNonTransientEdits: false });
  try {
    h2.storeState.hasEditsForEntityRecord = true;
    assert.equal(h2.getSync().getState().isDirty, true);
  } finally {
    h2.cleanup();
  }
});

test('ordinary slug save passes baseHash directly without interactive rename-impact preflight', async () => {
  const calls = [];
  const h = loadEditorSyncHarness({
    initialSlug: 'install',
    apiFetchHandler: async (opts) => {
      calls.push(opts);
      return { id: 101, slug: 'setup', gutendocs: { key: 'pages/guide/setup', baseHash: 'b'.repeat(64) } };
    },
  });
  try {
    await h.apiFetch({ path: '/wp/v2/pages/101', method: 'POST', headers: { 'X-Keep': 'yes' }, data: { slug: 'setup', title: 'Setup' } });
    assert.equal(calls.length, 1, 'must not issue /gutendocs/v1/impact preflight request');
    assert.equal(calls[0].headers['X-Keep'], 'yes');
    assert.equal(calls[0].headers['X-Gutendocs-Base-Hash'], 'a'.repeat(64));
    assert.equal(Object.hasOwn(calls[0].headers, 'X-Gutendocs-Key'), false, 'unused X-Gutendocs-Key must not be sent');
    assert.equal(h.getSync().getState().key, 'pages/guide/setup');
  } finally {
    h.cleanup();
  }
});

test('Workflow 6: Save my copy posts dirty snapshot to /gutendocs/v1/recover/{id} and reloads via GET /status/{id}?includeRecord=1&force=1', async () => {
  const calls = [];
  const h = loadEditorSyncHarness({
    apiFetchHandler: async (opts) => {
      calls.push(opts);
      if (String(opts.path || '').includes('/gutendocs/v1/recover/101')) {
        return { ok: true, relativePath: '.gutendocs/recovery/pages-guide-install-123.md' };
      }
      if (String(opts.path || '').includes('/gutendocs/v1/status/101?includeRecord=1&force=1')) {
        return { status: 'ok', key: 'pages/guide/install', baseHash: 'd'.repeat(64), currentHash: 'd'.repeat(64), record: { id: 101, title: { raw: 'Agent Version' } } };
      }
      return { status: 'ok' };
    },
  });
  try {
    h.storeState.title = 'My Dirty Title';
    h.storeState.content = '<p>My unsaved work</p>';
    h.storeState.isEditedPostDirty = true;
    const ok = await h.getSync().saveMyCopy();
    assert.equal(ok, true);
    assert.equal(calls[0].path, '/gutendocs/v1/recover/101');
    assert.equal(calls[0].data.title, 'My Dirty Title');
    assert.equal(calls[0].data.content, '<p>My unsaved work</p>');
    assert.equal(calls[1].path, '/gutendocs/v1/status/101?includeRecord=1&force=1');
    assert.equal(calls[1].method, 'GET');
    assert.ok(h.storeState.notices.some((n) => n.id === 'gutendocs-recovery-saved-notice' && n.content.includes('.gutendocs/recovery/')));

    // Direct "Reload from disk" action on conflict notice calls merged GET /status/101?includeRecord=1&force=1
    const h2 = loadEditorSyncHarness({
      apiFetchHandler: async (opts) => {
        calls.push(opts);
        const p = String(opts.path || '');
        if (p.includes('/gutendocs/v1/status/101?includeRecord=1&force=1')) {
          return { status: 'ok', key: 'pages/guide/install', baseHash: 'e'.repeat(64), currentHash: 'e'.repeat(64), record: { id: 101, title: { raw: 'Reloaded Agent Version' } } };
        }
        return { status: 'conflict', reason: 'changed', currentHash: 'e'.repeat(64) };
      },
    });
    try {
      h2.storeState.isEditedPostDirty = true;
      await h2.getSync().pollNow();
      const notice = h2.storeState.notices.find((n) => n.id === 'gutendocs-disk-conflict-notice');
      const reloadAction = notice?.actions?.find((a) => /Reload from disk/i.test(a.label));
      assert.ok(reloadAction && typeof reloadAction.onClick === 'function', 'conflict notice must expose Reload from disk action');
      const beforeReload = calls.length;
      await reloadAction.onClick();
      assert.equal(calls.length, beforeReload + 1);
      assert.equal(calls.at(-1).path, '/gutendocs/v1/status/101?includeRecord=1&force=1');
      assert.equal(calls.at(-1).method, 'GET');
      assert.equal(h2.getSync().getState().baseHash, 'e'.repeat(64));
    } finally {
      h2.cleanup();
    }
  } finally {
    h.cleanup();
  }
});

test('real-time sync pauses when tab is hidden, checks immediately on return, and reloads referenced media when mediaStamp changes', async () => {
  let pollCount = 0;
  let stamp = 'stamp-1';
  const imgAttrs = { src: '/wp-content/gutendocs-media/pages/assets/hero.png' };
  const fakeImg = {
    isConnected: true,
    getAttribute: (k) => imgAttrs[k] ?? null,
    removeAttribute: (k) => { delete imgAttrs[k]; },
    setAttribute: (k, v) => { imgAttrs[k] = v; },
  };

  const h = loadEditorSyncHarness({
    apiFetchHandler: async () => {
      pollCount += 1;
      return { status: 'ok', currentHash: 'a'.repeat(64), mediaStamp: stamp };
    },
  });
  h.doc.querySelectorAll = () => [fakeImg];

  try {
    // Baseline visible poll records initial mediaStamp without mutating img src
    await h.getSync().pollNow();
    assert.equal(pollCount, 1);
    assert.equal(imgAttrs.src, '/wp-content/gutendocs-media/pages/assets/hero.png');
    assert.equal(h.scheduledTimers.size, 1);

    // Hiding tab pauses polling (clears timer, no polls while hidden)
    h.doc.visibilityState = 'hidden';
    h.doc.dispatchEvent('visibilitychange');
    assert.equal(h.scheduledTimers.size, 0, 'hidden view must pause timer');
    await h.getSync().pollNow();
    assert.equal(pollCount, 1, 'hidden view must not poll');

    // Returning to visible checks immediately and busts changed referenced image without dirtying editor
    stamp = 'stamp-2';
    h.doc.visibilityState = 'visible';
    h.doc.dispatchEvent('visibilitychange');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(pollCount, 2, 'returning to visible must check immediately');
    assert.equal(imgAttrs.src, '/wp-content/gutendocs-media/pages/assets/hero.png?_gd_m=stamp-2');
    assert.equal(h.getSync().getState().isDirty, false);
  } finally {
    h.cleanup();
  }
});

test('recovery pauses redundant status checks, suppresses focus poll while conflict pending, and resumes normal sync after success', async () => {
  const statusCalls = [];
  const otherCalls = [];
  let releaseRecover;
  const recoverGate = new Promise((resolve) => { releaseRecover = resolve; });
  let phase = 'conflict-1';

  const h = loadEditorSyncHarness({
    apiFetchHandler: async (opts) => {
      const p = String(opts.path || '');
      if (p.includes('/gutendocs/v1/status/101?includeRecord=1&force=1')) {
        otherCalls.push(opts);
        return {
          status: 'ok',
          key: 'pages/guide/install',
          baseHash: 'd'.repeat(64),
          currentHash: 'd'.repeat(64),
          record: { id: 101, title: { raw: 'Agent Version 1' } },
        };
      }
      if (p.includes('/gutendocs/v1/status/101')) {
        statusCalls.push(opts);
        if (phase === 'conflict-1') {
          return { status: 'conflict', reason: 'changed', currentHash: 'b'.repeat(64) };
        }
        if (phase === 'agent-change-2') {
          return {
            status: 'conflict',
            reason: 'changed',
            currentHash: 'e'.repeat(64),
            refreshed: true,
            record: { id: 101, title: { raw: 'Later Agent Title' } },
          };
        }
        return { status: 'ok', currentHash: 'd'.repeat(64) };
      }
      otherCalls.push(opts);
      if (p.includes('/gutendocs/v1/recover/101')) {
        await recoverGate;
        return { ok: true, relativePath: '.gutendocs/recovery/copy.md' };
      }
      return { status: 'ok' };
    },
  });

  try {
    // 1. Normal focus without pending conflict still checks immediately.
    phase = 'ok';
    h.win.dispatchEvent('focus');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(statusCalls.length, 1, 'non-conflict focus must still poll immediately');

    // 2. Dirty editor enters conflict state.
    phase = 'conflict-1';
    h.storeState.isEditedPostDirty = true;
    await h.getSync().pollNow();
    assert.equal(statusCalls.length, 2);
    assert.equal(h.getSync().getState().pendingConflict?.currentHash, 'b'.repeat(64));
    assert.equal(h.scheduledTimers.size, 1, 'normal poll timer stays armed while conflict is pending');

    // 3. Window focus while conflict is already pending must NOT queue a redundant /status call.
    h.win.dispatchEvent('focus');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(statusCalls.length, 2, 'focus during pending conflict must not fire redundant /status');
    assert.equal(h.scheduledTimers.size, 1, 'existing poll timer remains armed');

    // 4. Returning from a hidden tab via visibilitychange still checks immediately.
    h.doc.visibilityState = 'hidden';
    h.doc.dispatchEvent('visibilitychange');
    assert.equal(h.scheduledTimers.size, 0);
    h.doc.visibilityState = 'visible';
    h.doc.dispatchEvent('visibilitychange');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(statusCalls.length, 3, 'visibilitychange back to visible must still poll immediately');

    // 5. Starting recovery clears poll timer and suppresses pollNow/focus/visibilitychange while in flight.
    const savePromise = h.getSync().saveMyCopy();
    assert.equal(h.scheduledTimers.size, 0, 'saveMyCopyAndReload must clear poll timer on start');

    await h.getSync().pollNow();
    h.win.dispatchEvent('focus');
    h.doc.dispatchEvent('visibilitychange');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(statusCalls.length, 3, 'no /status requests may fire while state.recovering is true');
    assert.equal(h.scheduledTimers.size, 0, 'poll timer must stay cleared while recovering');

    // 6. Completing recovery clears conflict, reloads disk version, and resumes normal polling.
    releaseRecover();
    const ok = await savePromise;
    assert.equal(ok, true);
    assert.equal(h.getSync().getState().pendingConflict, null);
    assert.equal(h.getSync().getState().baseHash, 'd'.repeat(64));
    assert.equal(h.scheduledTimers.size, 1, 'normal polling must resume in finally after recovery succeeds');

    // 7. Subsequent scheduled poll and focus detect later agent changes normally.
    h.storeState.isEditedPostDirty = false;
    phase = 'agent-change-2';
    const [timerCallback] = [...h.scheduledTimers.values()];
    h.scheduledTimers.clear();
    timerCallback();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(statusCalls.length, 4);
    assert.equal(statusCalls[3].headers['X-Gutendocs-Base-Hash'], 'd'.repeat(64));
    assert.equal(h.getSync().getState().baseHash, 'e'.repeat(64));
    assert.equal(h.storeState.receiveEntityRecordsCalls, 2);

    // Focus works normally again now that no conflict is pending.
    phase = 'ok';
    h.win.dispatchEvent('focus');
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(statusCalls.length, 5, 'focus must poll immediately again after conflict is cleared');
  } finally {
    releaseRecover?.();
    h.cleanup();
  }
});

test('recovery failure resumes polling cleanly and preserves stale-write protection', async () => {
  const calls = [];
  let failMode = 'recover';

  const h = loadEditorSyncHarness({
    apiFetchHandler: async (opts) => {
      calls.push(opts);
      const p = String(opts.path || '');
      if (p.includes('/gutendocs/v1/recover/101')) {
        if (failMode === 'recover') {
          throw new Error('Disk full');
        }
        return { ok: true, relativePath: '.gutendocs/recovery/copy.md' };
      }
      if (p.includes('/gutendocs/v1/status/101?includeRecord=1&force=1')) {
        const err = new Error('Reload conflict');
        err.data = { status: 500 };
        throw err;
      }
      if (p.includes('/wp/v2/pages/101') && opts.method === 'POST') {
        const err = new Error('Conflict');
        err.data = { status: 409, gutendocs: { currentHash: 'f'.repeat(64) } };
        throw err;
      }
      return { status: 'ok', currentHash: 'a'.repeat(64) };
    },
  });

  try {
    h.storeState.isEditedPostDirty = true;

    // 1. /recover failure clears recovering, shows error, preserves baseHash, and resumes poll timer.
    const failedRecover = await h.getSync().saveMyCopy();
    assert.equal(failedRecover, false);
    assert.equal(h.scheduledTimers.size, 1, 'polling must resume in finally after /recover failure');
    assert.equal(h.getSync().getState().baseHash, 'a'.repeat(64));
    assert.ok(h.storeState.notices.some((n) => n.status === 'error' && n.content.includes('Disk full')));

    // 2. /reload failure after /recover still clears recovering and resumes polling.
    failMode = 'reload';
    const okAfterReloadErr = await h.getSync().saveMyCopy();
    assert.equal(okAfterReloadErr, true);
    assert.equal(h.scheduledTimers.size, 1, 'polling must resume in finally after /reload error');

    // Polling actually executes again (proving state.recovering was reset to false).
    const beforePollCount = calls.filter((c) => String(c.path || '').includes('/gutendocs/v1/status/')).length;
    await h.getSync().pollNow();
    const afterPollCount = calls.filter((c) => String(c.path || '').includes('/gutendocs/v1/status/')).length;
    assert.equal(afterPollCount, beforePollCount + 1, 'pollStatus must work again after failed recovery');

    // 3. Stale-write protection stays intact: POST sends X-Gutendocs-Base-Hash and 409 raises conflict notice.
    await assert.rejects(
      () => h.apiFetch({ path: '/wp/v2/pages/101', method: 'POST', data: { title: 'Stale Save' } }),
      /Conflict/,
    );
    const saveCall = calls.find((c) => String(c.path || '').includes('/wp/v2/pages/101'));
    assert.equal(saveCall.headers['X-Gutendocs-Base-Hash'], 'a'.repeat(64));
    assert.equal(h.getSync().getState().pendingConflict?.currentHash, 'f'.repeat(64));
  } finally {
    h.cleanup();
  }
});

test('editor-sync skips PHP /status polling when fsSeqUrl reports unchanged seq and wakes immediately on seq bump', async () => {
  let seq = 1;
  let statusCalls = 0;
  let seqCalls = 0;
  const h = loadEditorSyncHarness({
    fsSeqUrl: '/_gutendocs/fs-seq',
    fetchHandler: async (url) => {
      assert.equal(url, '/_gutendocs/fs-seq');
      seqCalls += 1;
      return { ok: true, json: async () => ({ seq }) };
    },
    apiFetchHandler: async () => {
      statusCalls += 1;
      return { status: 'ok', currentHash: 'a'.repeat(64) };
    },
  });

  const fireNextTimer = async () => {
    const [cb] = [...h.scheduledTimers.values()];
    h.scheduledTimers.clear();
    cb();
    await new Promise((r) => setTimeout(r, 10));
  };

  try {
    // First scheduled poll runs 1 baseline PHP check and records seq = 1
    await fireNextTimer();
    assert.equal(seqCalls, 1);
    assert.equal(statusCalls, 1);

    // Subsequent idle timer polls see unchanged seq = 1, skip PHP completely, and back off delay smoothly
    await fireNextTimer();
    const delayAfterIdle1 = h.scheduledDelays.at(-1);
    await fireNextTimer();
    const delayAfterIdle2 = h.scheduledDelays.at(-1);
    assert.equal(seqCalls, 3);
    assert.equal(statusCalls, 1, 'idle polls with unchanged fs-seq must not call PHP /status');
    assert.ok(delayAfterIdle1 > 1000, `expected idle backoff > 1000ms, got ${delayAfterIdle1}`);
    assert.ok(delayAfterIdle2 > delayAfterIdle1, `expected growing backoff, got ${delayAfterIdle1} -> ${delayAfterIdle2}`);

    // Disk change bumps seq -> next timer poll immediately calls PHP /status
    seq = 2;
    await fireNextTimer();
    assert.equal(seqCalls, 4);
    assert.equal(statusCalls, 2);

    // Explicit pollNow() always forces a PHP check and resets backoff to base interval
    await h.getSync().pollNow();
    assert.equal(statusCalls, 3);
    h.win.dispatchEvent('focus');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(h.scheduledDelays.at(-1), 1500, 'focus resets backoff before recording idle ok');
  } finally {
    h.cleanup();
  }
});
