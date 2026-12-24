import { writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import * as realNodeTest from 'node:test';

const FILTER_RAW = process.env.GUTENDOCS_RETRY_FILTER;

if (FILTER_RAW) {
  const SELF_URL = import.meta.url;
  const VIRTUAL_URL = 'gutendocs-retry-filter:node:test';
  const GLOBAL_KEY = Symbol.for('gutendocs.retryFilter.exports');

  const config = JSON.parse(FILTER_RAW);
  const targets = Array.isArray(config?.targets) ? config.targets : [];
  const matchReportFile = typeof config?.matchReportFile === 'string' ? config.matchReportFile : null;

  const occurrenceCounts = new Map();
  const matchedCaseIds = new Set();
  const suiteFrames = [];
  let passthroughDepth = 0;

  function persistMatches() {
    if (!matchReportFile) return;
    try {
      writeFileSync(
        matchReportFile,
        `${JSON.stringify({ matchedCaseIds: [...matchedCaseIds] })}\n`,
        'utf8',
      );
    } catch {
      // Ignore write failures during abrupt worker teardown.
    }
  }

  // Persist initial empty state so runner can distinguish loaded filter from crash.
  persistMatches();

  function keyForPath(namePath) {
    return JSON.stringify(namePath);
  }

  function nextOccurrence(namePath) {
    const key = keyForPath(namePath);
    const next = (occurrenceCounts.get(key) ?? 0) + 1;
    occurrenceCounts.set(key, next);
    return next;
  }

  function findExactTargets(namePath, occ) {
    const hits = [];
    for (const target of targets) {
      if (
        target.occurrenceOrdinal === occ &&
        Array.isArray(target.namePath) &&
        target.namePath.length === namePath.length &&
        target.namePath.every((seg, i) => seg === namePath[i])
      ) {
        hits.push(target);
      }
    }
    return hits;
  }

  function hasDescendantTarget(prefixPath) {
    for (const target of targets) {
      if (
        Array.isArray(target.namePath) &&
        target.namePath.length > prefixPath.length &&
        prefixPath.every((seg, i) => target.namePath[i] === seg)
      ) {
        return true;
      }
    }
    return false;
  }

  function currentSuitePath() {
    if (suiteFrames.length === 0) return [];
    return suiteFrames[suiteFrames.length - 1].namePath;
  }

  function parseTestArgs(args) {
    let name;
    let options;
    let fn;
    let hasOptions = false;

    const a0 = args[0];
    const a1 = args[1];
    const a2 = args[2];

    if (typeof a0 === 'string') {
      name = a0;
      if (typeof a1 === 'function') {
        fn = a1;
      } else if (a1 && typeof a1 === 'object') {
        options = a1;
        hasOptions = true;
        if (typeof a2 === 'function') fn = a2;
      }
    } else if (typeof a0 === 'function') {
      fn = a0;
      name = a0.name || '<anonymous>';
    } else if (a0 && typeof a0 === 'object') {
      options = a0;
      hasOptions = true;
      name = typeof a0.name === 'string' && a0.name ? a0.name : (typeof a1 === 'function' ? a1.name : '') || '<anonymous>';
      if (typeof a1 === 'function') fn = a1;
    } else {
      name = '<anonymous>';
    }

    return { name, options, hasOptions, fn };
  }

  function markMatched(hits) {
    let changed = false;
    for (const hit of hits) {
      if (hit.caseId && !matchedCaseIds.has(hit.caseId)) {
        matchedCaseIds.add(hit.caseId);
        changed = true;
      }
    }
    if (changed) persistMatches();
  }

  function markFrameMatched() {
    for (let i = suiteFrames.length - 1; i >= 0; i -= 1) {
      suiteFrames[i].matchedAny = true;
    }
  }

  function invokeWithRawArgs(rawFn, parsed, overrideFn = parsed.fn) {
    if (parsed.hasOptions) {
      return overrideFn !== undefined
        ? rawFn(parsed.name, parsed.options, overrideFn)
        : rawFn(parsed.name, parsed.options);
    }
    return overrideFn !== undefined ? rawFn(parsed.name, overrideFn) : rawFn(parsed.name);
  }

  function makeSubtestWrapper(rawSubtest, parentPath) {
    const wrapped = (...args) => {
      if (passthroughDepth > 0) {
        return rawSubtest(...args);
      }
      const parsed = parseTestArgs(args);
      const namePath = [...parentPath, parsed.name];
      const occ = nextOccurrence(namePath);
      const exactHits = findExactTargets(namePath, occ);

      if (exactHits.length > 0) {
        markMatched(exactHits);
        passthroughDepth += 1;
        try {
          return invokeWithRawArgs(rawSubtest, parsed);
        } finally {
          passthroughDepth -= 1;
        }
      }

      if (hasDescendantTarget(namePath) && typeof parsed.fn === 'function') {
        const origFn = parsed.fn;
        const wrappedFn = origFn.length >= 2
          ? (t, done) => {
              if (t && typeof t.test === 'function') {
                t.test = makeSubtestWrapper(t.test.bind(t), namePath);
              }
              return origFn(t, done);
            }
          : (t) => {
              if (t && typeof t.test === 'function') {
                t.test = makeSubtestWrapper(t.test.bind(t), namePath);
              }
              return origFn(t);
            };
        return invokeWithRawArgs(rawSubtest, parsed, wrappedFn);
      }

      return Promise.resolve();
    };

    for (const key of ['skip', 'todo', 'only']) {
      if (typeof rawSubtest[key] === 'function') {
        wrapped[key] = makeSubtestWrapper(rawSubtest[key].bind(rawSubtest), parentPath);
      }
    }
    return wrapped;
  }

  function makeTestWrapper(rawFn) {
    return (...args) => {
      if (passthroughDepth > 0) {
        return rawFn(...args);
      }
      const parsed = parseTestArgs(args);
      const namePath = [...currentSuitePath(), parsed.name];
      const occ = nextOccurrence(namePath);
      const exactHits = findExactTargets(namePath, occ);
      const activeFrame = suiteFrames.length > 0 ? suiteFrames[suiteFrames.length - 1] : null;

      if (exactHits.length > 0) {
        markMatched(exactHits);
        const register = () => {
          passthroughDepth += 1;
          try {
            return invokeWithRawArgs(rawFn, parsed);
          } finally {
            passthroughDepth -= 1;
          }
        };
        if (activeFrame) {
          activeFrame.children.push(register);
          markFrameMatched();
          return Promise.resolve();
        }
        return register();
      }

      if (hasDescendantTarget(namePath) && typeof parsed.fn === 'function') {
        const origFn = parsed.fn;
        const wrappedFn = origFn.length >= 2
          ? (t, done) => {
              if (t && typeof t.test === 'function') {
                t.test = makeSubtestWrapper(t.test.bind(t), namePath);
              }
              return origFn(t, done);
            }
          : (t) => {
              if (t && typeof t.test === 'function') {
                t.test = makeSubtestWrapper(t.test.bind(t), namePath);
              }
              return origFn(t);
            };
        const register = () => invokeWithRawArgs(rawFn, parsed, wrappedFn);
        if (activeFrame) {
          activeFrame.children.push(register);
          markFrameMatched();
          return Promise.resolve();
        }
        return register();
      }

      return Promise.resolve();
    };
  }

  function makeDescribeWrapper(rawFn) {
    return (...args) => {
      if (passthroughDepth > 0) {
        return rawFn(...args);
      }
      const parsed = parseTestArgs(args);
      const namePath = [...currentSuitePath(), parsed.name];
      const occ = nextOccurrence(namePath);
      const exactHits = findExactTargets(namePath, occ);
      const parentFrame = suiteFrames.length > 0 ? suiteFrames[suiteFrames.length - 1] : null;

      if (exactHits.length > 0) {
        markMatched(exactHits);
        const origFn = parsed.fn;
        const wrappedFn = typeof origFn === 'function'
          ? (...suiteArgs) => {
              passthroughDepth += 1;
              try {
                return origFn(...suiteArgs);
              } finally {
                passthroughDepth -= 1;
              }
            }
          : origFn;
        const register = () => {
          passthroughDepth += 1;
          try {
            return invokeWithRawArgs(rawFn, parsed, wrappedFn);
          } finally {
            passthroughDepth -= 1;
          }
        };
        if (parentFrame) {
          parentFrame.children.push(register);
          markFrameMatched();
          return Promise.resolve();
        }
        return register();
      }

      if (hasDescendantTarget(namePath) && typeof parsed.fn === 'function') {
        const frame = {
          name: parsed.name,
          namePath,
          hooks: [],
          children: [],
          matchedAny: false,
        };
        suiteFrames.push(frame);
        try {
          parsed.fn();
        } finally {
          suiteFrames.pop();
        }
        if (!frame.matchedAny) {
          return Promise.resolve();
        }
        const register = () =>
          invokeWithRawArgs(rawFn, parsed, () => {
            for (const hookFn of frame.hooks) hookFn();
            for (const childFn of frame.children) childFn();
          });
        if (parentFrame) {
          parentFrame.children.push(register);
          markFrameMatched();
          return Promise.resolve();
        }
        return register();
      }

      return Promise.resolve();
    };
  }

  function makeHookWrapper(rawHook) {
    return (...args) => {
      if (passthroughDepth > 0) {
        return rawHook(...args);
      }
      const activeFrame = suiteFrames.length > 0 ? suiteFrames[suiteFrames.length - 1] : null;
      if (activeFrame) {
        activeFrame.hooks.push(() => rawHook(...args));
        return undefined;
      }
      return rawHook(...args);
    };
  }

  const wrappedTest = makeTestWrapper(realNodeTest.test);
  const wrappedDescribe = makeDescribeWrapper(realNodeTest.describe);
  const wrappedSuite = makeDescribeWrapper(realNodeTest.suite);
  const wrappedIt = makeTestWrapper(realNodeTest.it);
  const wrappedSkip = makeTestWrapper(realNodeTest.skip);
  const wrappedTodo = makeTestWrapper(realNodeTest.todo);
  const wrappedOnly = makeTestWrapper(realNodeTest.only);
  const wrappedBefore = makeHookWrapper(realNodeTest.before);
  const wrappedAfter = makeHookWrapper(realNodeTest.after);
  const wrappedBeforeEach = makeHookWrapper(realNodeTest.beforeEach);
  const wrappedAfterEach = makeHookWrapper(realNodeTest.afterEach);

  for (const key of ['skip', 'todo', 'only']) {
    if (typeof realNodeTest.describe[key] === 'function') {
      wrappedDescribe[key] = makeDescribeWrapper(realNodeTest.describe[key]);
    }
    if (typeof realNodeTest.suite[key] === 'function') {
      wrappedSuite[key] = makeDescribeWrapper(realNodeTest.suite[key]);
    }
    if (typeof realNodeTest.it[key] === 'function') {
      wrappedIt[key] = makeTestWrapper(realNodeTest.it[key]);
    }
  }

  Object.assign(wrappedTest, {
    test: wrappedTest,
    describe: wrappedDescribe,
    suite: wrappedSuite,
    it: wrappedIt,
    skip: wrappedSkip,
    todo: wrappedTodo,
    only: wrappedOnly,
    before: wrappedBefore,
    after: wrappedAfter,
    beforeEach: wrappedBeforeEach,
    afterEach: wrappedAfterEach,
    mock: realNodeTest.mock,
    snapshot: realNodeTest.snapshot,
    assert: realNodeTest.assert,
    getTestContext: realNodeTest.getTestContext,
    expectFailure: realNodeTest.expectFailure,
    run: realNodeTest.run,
  });

  globalThis[GLOBAL_KEY] = {
    default: wrappedTest,
    test: wrappedTest,
    describe: wrappedDescribe,
    suite: wrappedSuite,
    it: wrappedIt,
    skip: wrappedSkip,
    todo: wrappedTodo,
    only: wrappedOnly,
    before: wrappedBefore,
    after: wrappedAfter,
    beforeEach: wrappedBeforeEach,
    afterEach: wrappedAfterEach,
    mock: realNodeTest.mock,
    snapshot: realNodeTest.snapshot,
    assert: realNodeTest.assert,
    getTestContext: realNodeTest.getTestContext,
    expectFailure: realNodeTest.expectFailure,
    run: realNodeTest.run,
  };

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'node:test' && context.parentURL !== SELF_URL) {
        return { url: VIRTUAL_URL, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === VIRTUAL_URL) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
            const mod = globalThis[Symbol.for('gutendocs.retryFilter.exports')];
            export default mod.default;
            export const test = mod.test;
            export const describe = mod.describe;
            export const suite = mod.suite;
            export const it = mod.it;
            export const skip = mod.skip;
            export const todo = mod.todo;
            export const only = mod.only;
            export const before = mod.before;
            export const after = mod.after;
            export const beforeEach = mod.beforeEach;
            export const afterEach = mod.afterEach;
            export const mock = mod.mock;
            export const snapshot = mod.snapshot;
            export const assert = mod.assert;
            export const getTestContext = mod.getTestContext;
            export const expectFailure = mod.expectFailure;
            export const run = mod.run;
          `,
        };
      }
      return nextLoad(url, context);
    },
  });
}
