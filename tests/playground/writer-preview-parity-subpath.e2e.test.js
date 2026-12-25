// SPDX-License-Identifier: BUSL-1.1
import test from 'node:test';
import { runParityCase } from './writer-preview-parity-helpers.js';

test(
  'clean-build parity (subpath siteUrl /docs/), feature presence, draft/output isolation, revocation, and CLI regression',
  { timeout: 120_000 },
  () => runParityCase('https://example.com/docs/'),
);
