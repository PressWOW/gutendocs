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
      let list = listeners.get(type);
      if (!list) {
        list = [];
        listeners.set(type, list);
      }
      list.push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(event) {
      const evt = typeof event === 'string' ? { type: event } : event;
      for (const fn of [...(listeners.get(evt.type) ?? [])]) {
        fn(evt);
      }
      return true;
    },
  };
}

function loadEditorSyncHarness({
  hasGetEntityRecordNonTransientEdits = true,
  apiFetchHandler = async () => ({ status: 'ok', reason: 'unchanged', currentHash: 'a'.repeat(64) }),
} = {}) {
  const storeState = {
    isEditedPostDirty: false,
    nonTransientEdits: {},
    hasEditsForEntityRecord: false,
    entityRecordEdits: null,
    content: '<p>Initial content.</p>',
    pendingMove: false,
    notices: [],
    receiveEntityRecordsCalls: 0,
  };

  const subscribers = new Set();
  const notices = storeState.notices;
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
    querySelector(selector) {
      if (selector === 'iframe[name="editor-canvas"]') return canvasIframe;
      return null;
    },
  };

  const apiFetch = async (opts) => apiFetchHandler(opts);
  apiFetch.use = () => {};

  const coreSelect = {
    getEntityRecordEdits: () => storeState.entityRecordEdits,
    hasEditsForEntityRecord: () => storeState.hasEditsForEntityRecord,
    getEntityRecord: () => null,
    getEntityConfig: () => ({ baseURL: '/wp/v2/pages' }),
    ...(hasGetEntityRecordNonTransientEdits
      ? { getEntityRecordNonTransientEdits: () => storeState.nonTransientEdits }
      : {}),
  };

  const editorSelect = {
    getCurrentPost: () => ({ id: 101 }),
    isEditedPostDirty: () => storeState.isEditedPostDirty,
    getEditedPostContent: () => storeState.content,
    isSavingPost: () => false,
    isAutosavingPost: () => false,
    getEditedPostAttribute: () => '',
  };

  const noticesDispatch = {
    createWarningNotice(content, options = {}) {
      notices.push({ status: 'warning', content, ...options });
    },
    createErrorNotice(content, options = {}) {
      notices.push({ status: 'error', content, ...options });
    },
    createSuccessNotice(content, options = {}) {
      notices.push({ status: 'success', content, ...options });
    },
    removeNotice(id) {
      for (let i = notices.length - 1; i >= 0; i -= 1) {
        if (notices[i].id === id) notices.splice(i, 1);
      }
    },
  };

  const winTarget = createMockEventTarget();
  const win = {
    ...winTarget,
    location: { origin: 'http://127.0.0.1:4321' },
    document: doc,
    setTimeout(fn) {
      const id = nextTimerId++;
      scheduledTimers.set(id, fn);
      return id;
    },
    clearTimeout(id) {
      scheduledTimers.delete(id);
    },
    requestAnimationFrame(fn) {
      fn();
      return 1;
    },
    gutendocsRenameImpactBridge: {
      hasPendingMove: () => storeState.pendingMove,
    },
  };

  class MockMutationObserver {
    observe() {}
    disconnect() {}
  }

  class MockCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  }

  const sandbox = {
    window: win,
    document: doc,
    MutationObserver: MockMutationObserver,
    CustomEvent: MockCustomEvent,
    URL,
    URLSearchParams,
    Promise,
    Error,
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    gutendocsEditorState: {
      postId: 101,
      postType: 'page',
      restBase: '/wp/v2/pages',
      hierarchical: true,
      key: 'pages/index',
      baseHash: 'a'.repeat(64),
      sourceGeneration: 'g1',
      projectionHash: 'b'.repeat(64),
      revision: 1,
      retired: false,
      initialStatus: 'ok',
      initialDiagnostics: [],
      pollInterval: 350,
    },
    wp: {
      apiFetch,
      data: {
        select(name) {
          if (name === 'core/editor') return editorSelect;
          if (name === 'core') return coreSelect;
          return {};
        },
        dispatch(name) {
          if (name === 'core/notices') return noticesDispatch;
          if (name === 'core') {
            return {
              receiveEntityRecords() {
                storeState.receiveEntityRecordsCalls += 1;
              },
            };
          }
          if (name === 'core/editor') {
            return {
              lockPostSaving() {},
              unlockPostSaving() {},
              lockPostAutosaving() {},
              unlockPostAutosaving() {},
              savePost: async () => {},
            };
          }
          return {};
        },
        subscribe(fn) {
          subscribers.add(fn);
          return () => subscribers.delete(fn);
        },
        batch(fn) {
          fn();
        },
      },
    },
  };

  const context = vm.createContext(sandbox);
  vm.runInContext(EDITOR_SYNC_SOURCE, context, { filename: EDITOR_SYNC_JS });

  function notifyStore() {
    for (const fn of [...subscribers]) fn();
  }

  // Trigger initial hydration
  notifyStore();

  return {
    storeState,
    doc,
    canvasDoc,
    win,
    notifyStore,
    getSync: () => win.gutendocsEditorSync,
    cleanup() {
      win.dispatchEvent('beforeunload');
      scheduledTimers.clear();
    },
  };
}

test('editor-sync isEditorDirty covers clean baseline and Branch 1 (core/editor.isEditedPostDirty)', () => {
  const h = loadEditorSyncHarness();
  try {
    assert.equal(h.getSync().getState().isDirty, false);

    h.storeState.isEditedPostDirty = true;
    assert.equal(h.getSync().getState().isDirty, true);

    h.storeState.isEditedPostDirty = false;
    assert.equal(h.getSync().getState().isDirty, false);
  } finally {
    h.cleanup();
  }
});

test('editor-sync isEditorDirty covers Branch 2a (getEntityRecordNonTransientEdits) and Branch 2b (hasEditsForEntityRecord fallback)', () => {
  const h2a = loadEditorSyncHarness({ hasGetEntityRecordNonTransientEdits: true });
  try {
    h2a.storeState.isEditedPostDirty = false;
    h2a.storeState.nonTransientEdits = { title: 'Unsaved Non-Transient Title' };
    assert.equal(h2a.getSync().getState().isDirty, true);

    h2a.storeState.nonTransientEdits = {};
    assert.equal(h2a.getSync().getState().isDirty, false);
  } finally {
    h2a.cleanup();
  }

  const h2b = loadEditorSyncHarness({ hasGetEntityRecordNonTransientEdits: false });
  try {
    h2b.storeState.isEditedPostDirty = false;
    h2b.storeState.hasEditsForEntityRecord = true;
    assert.equal(h2b.getSync().getState().isDirty, true);

    h2b.storeState.hasEditsForEntityRecord = false;
    assert.equal(h2b.getSync().getState().isDirty, false);
  } finally {
    h2b.cleanup();
  }
});

test('editor-sync isEditorDirty covers Branch 3 (hasPendingRenameMove)', () => {
  const h = loadEditorSyncHarness();
  try {
    assert.equal(h.getSync().getState().isDirty, false);

    h.storeState.pendingMove = true;
    assert.equal(h.getSync().getState().isDirty, true);

    h.storeState.pendingMove = false;
    assert.equal(h.getSync().getState().isDirty, false);
  } finally {
    h.cleanup();
  }
});

test('editor-sync isEditorDirty covers Branch 4 (IME composition on document and canvas iframe) and blocks auto-apply on pollNow', async () => {
  const h = loadEditorSyncHarness({
    apiFetchHandler: async () => ({
      status: 'conflict',
      reason: 'changed',
      currentHash: 'c'.repeat(64),
      sourceGeneration: 'g1',
      projectionHash: 'd'.repeat(64),
      refreshed: true,
      record: { id: 101, title: { raw: 'External Disk Title' } },
    }),
  });
  try {
    assert.equal(h.getSync().getState().isDirty, false);

    // Main document composition events
    h.doc.dispatchEvent({ type: 'compositionstart' });
    assert.equal(h.getSync().getState().isDirty, true);
    h.doc.dispatchEvent({ type: 'compositionend' });
    assert.equal(h.getSync().getState().isDirty, false);

    // Canvas iframe compositionstart protects against auto-apply during pollNow(true)
    h.canvasDoc.dispatchEvent({ type: 'compositionstart' });
    assert.equal(h.getSync().getState().isDirty, true);

    await h.getSync().pollNow(true);
    assert.equal(h.storeState.receiveEntityRecordsCalls, 0);
    assert.ok(
      h.storeState.notices.some((n) => n.id === 'gutendocs-disk-conflict-notice' && n.isDismissible === false),
      'conflict notice must appear when disk changes during IME composition',
    );

    h.canvasDoc.dispatchEvent({ type: 'compositionend' });
    assert.equal(h.getSync().getState().isDirty, false);
  } finally {
    h.cleanup();
  }
});

test('editor-sync isEditorDirty covers Branch 5 (userTouchedDom content divergence) without false positives during hydration', () => {
  const h = loadEditorSyncHarness();
  try {
    // Before user DOM input, Gutenberg hydration updates baselineContent and stays clean
    h.storeState.content = '<p>Hydrated content.</p>';
    h.notifyStore();
    assert.equal(h.getSync().getState().isDirty, false);

    // After capturing input on document or canvas iframe, content divergence marks editor dirty even when isEditedPostDirty() is false
    h.canvasDoc.dispatchEvent({ type: 'input' });
    assert.equal(h.getSync().getState().isDirty, false);

    h.storeState.content = '<p>Locally typed content before WP dirty flag flips.</p>';
    assert.equal(h.getSync().getState().isDirty, true);
  } finally {
    h.cleanup();
  }
});
