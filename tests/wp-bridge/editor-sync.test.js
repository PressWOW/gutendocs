import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const EDITOR_SYNC_JS = path.join(REPO_ROOT, 'src', 'wp-bridge', 'assets', 'editor-sync.js');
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
    setTimeout(fn) { const id = nextTimerId++; scheduledTimers.set(id, fn); return id; },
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

  vm.runInContext(EDITOR_SYNC_SOURCE, vm.createContext(sandbox), { filename: EDITOR_SYNC_JS });
  const notifyStore = () => { for (const fn of [...subscribers]) fn(); };
  notifyStore();

  return {
    storeState, doc, canvasDoc, win, apiFetch, notifyStore, scheduledTimers,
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
    assert.equal(h.getSync().getState().key, 'pages/guide/setup');
  } finally {
    h.cleanup();
  }
});

test('Workflow 6: Save my copy posts dirty snapshot to /gutendocs/v1/recover/{id} and reloads only after durable write', async () => {
  const calls = [];
  const h = loadEditorSyncHarness({
    apiFetchHandler: async (opts) => {
      calls.push(opts);
      if (String(opts.path || '').includes('/gutendocs/v1/recover/101')) {
        return { ok: true, relativePath: '.gutendocs/recovery/pages-guide-install-123.md' };
      }
      if (String(opts.path || '').includes('/gutendocs/v1/reload/101')) {
        return { ok: true, key: 'pages/guide/install', baseHash: 'd'.repeat(64), record: { id: 101, title: { raw: 'Agent Version' } } };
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
    assert.equal(calls[1].path, '/gutendocs/v1/reload/101');
    assert.ok(h.storeState.notices.some((n) => n.id === 'gutendocs-recovery-saved-notice' && n.content.includes('.gutendocs/recovery/')));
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
