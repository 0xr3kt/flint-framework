import assert from 'node:assert/strict';
import test from 'node:test';

import modes from '../../src/flint/modes.js';

const {
  assertTechnicalStrictMode,
  FLINT_MODES,
  normalizeFlintMode,
} = modes;

test('normalizes native and strict runtime modes', () => {
  assert.equal(normalizeFlintMode('lite'), FLINT_MODES.LITE);
  assert.equal(normalizeFlintMode('ultra'), FLINT_MODES.ULTRA);
  assert.equal(
    normalizeFlintMode('technical_strict'),
    FLINT_MODES.TECHNICAL_STRICT,
  );
});

test('reserves the AST gateway for technical_strict mode', () => {
  assert.equal(
    assertTechnicalStrictMode('technical_strict'),
    FLINT_MODES.TECHNICAL_STRICT,
  );
  assert.throws(
    () => assertTechnicalStrictMode('ultra'),
    (error) => error?.code === 'FLINT_GATEWAY_MODE_REQUIRED',
  );
});
